import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const {
  MAX_DOCUMENT_LINES,
  MAX_SERVER_ARGS,
  assertMachineScopedConfig,
  validateServerConfig,
} = await import("../src/logic.ts");

function reset() {
  vscode.__reset();
  ext.__resetForTests();
}

function baseConfig(overrides = {}) {
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 20,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
    ...overrides,
  });
}

function silenceErrors(fn) {
  const original = console.error;
  const originalWarn = console.warn;
  console.error = () => {};
  console.warn = () => {};
  return Promise.resolve().then(fn).finally(() => {
    console.error = original;
    console.warn = originalWarn;
  });
}

test("ide-004: child spawned by a start that settles after timeout is terminated", async () => {
  reset();
  baseConfig({ startTimeoutMs: 30, stopTimeoutMs: 20 });
  // No process exists during startup wiring; the client spawns it only when a
  // delayed start finally resolves, well after the start timeout and teardown.
  vscode.__setClientBehavior({
    deferServerProcess: true,
    noAutoProcess: true,
    withBoundedTransport: true,
    transportStreamSource: "child",
    startDelayMs: 140,
    ignoreSigterm: true,
  });
  await silenceErrors(() => ext.activate(vscode.__makeContext()));
  assert.equal(vscode.__state().startCalls, 1, "start must be attempted");
  await new Promise((resolve) => setTimeout(resolve, 240));

  const client = vscode.__state().createdClients[0];
  assert.ok(client, "client must be constructed");
  assert.equal(client.disposeCount, 1, "timed-out start must finalize the client");
  const proc = client._serverProcess;
  assert.ok(proc, "late start must have produced a child to clean up");
  assert.ok(proc.signals.includes("SIGTERM"), "late child must receive SIGTERM");
  assert.ok(proc.signals.includes("SIGKILL"), "SIGTERM-ignoring late child must escalate to SIGKILL");
  assert.ok(vscode.__state().killedProcesses >= 1, "late child must be killed");
  const event = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "timed-out start must never format");
  await ext.deactivate();
});

test("ide-004: deactivate cancels a hanging stop immediately and SIGKILLs a running server", async () => {
  reset();
  // A large stop timeout must not delay disposal when the client.stop() hangs.
  baseConfig({ stopTimeoutMs: 20000 });
  vscode.__setClientBehavior({
    withServerProcess: true,
    hangStop: true,
    ignoreSigterm: true,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1, "server must actually be running before stop");
  assert.equal(client.stopCount, 0);

  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 1000, "cancellable shutdown must not wait for stopTimeoutMs");
  assert.equal(client.stopCount, 1, "client.stop() must be attempted");
  assert.equal(client.disposeCount, 1);
  assert.ok(client._serverProcess.signals.includes("SIGTERM"));
  assert.ok(client._serverProcess.signals.includes("SIGKILL"), "ignored SIGTERM must escalate");
  assert.equal(vscode.__state().killedProcesses, 1);
  const save = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(save);
  assert.equal(save.waitUntilPromise, undefined, "stopped server must not format");
});

test("ide-004: startup exit TOCTOU with exit and client-state race fails closed", async () => {
  for (const startExitCode of [0, null]) {
    reset();
    baseConfig();
    vscode.__setClientBehavior({
      deferServerProcess: true,
      withServerProcess: true,
      exitOnListenerAttach: true,
      exitClientStateOnListenerAttach: true,
      ...(startExitCode === null ? {} : { startExitCode }),
    });
    await silenceErrors(() => ext.activate(vscode.__makeContext()));
    const client = vscode.__state().createdClients[0];
    assert.ok(client, "client must be constructed");
    assert.equal(client.startCount, 1, "start resolved before the exit race");
    assert.equal(client.disposeCount, 1, "raced exit must finalize the client");
    const event = vscode.__makeSaveEvent(
      vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
    );
    vscode.__fireWillSave(event);
    assert.equal(event.waitUntilPromise, undefined, "dead child must never be marked running");
  }
});

test("ide-004: hostile document lineCount is rejected before lineAt traversal or bounds allocation", async () => {
  reset();
  baseConfig();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  let lineAtCalls = 0;
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  doc.lineCount = MAX_DOCUMENT_LINES + 1;
  doc.lineAt = () => {
    lineAtCalls += 1;
    return { text: "hi" };
  };
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" },
  ];
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.deepEqual(await event.waitUntilPromise, []);
  assert.equal(lineAtCalls, 0, "oversized lineCount must be rejected before any harvest");

  // A valid edit on the same document still applies: guards against no-op regressions.
  doc.lineCount = 1;
  doc.lineAt = (line) => ({ text: ["hi"][line] });
  doc.version += 1;
  const valid = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(valid);
  const edits = await valid.waitUntilPromise;
  assert.equal(edits.length, 1);
  assert.equal(edits[0].newText, "ok");
  await ext.deactivate();
});

test("ide-004: machine-scope config and args iterator caps fail closed", async () => {
  for (const inspect of [undefined, null, 42, () => { throw new Error("hostile inspect"); }, () => Promise.resolve({})]) {
    assert.throws(() => assertMachineScopedConfig({ get() {}, inspect }, "server.path"));
  }
  assert.throws(() => assertMachineScopedConfig({ get() {}, inspect() { throw new Error("boom"); } }, "server.path"));

  const hostileArgs = [];
  Object.defineProperty(hostileArgs, "length", { value: 1 });
  hostileArgs[0] = "lsp";
  hostileArgs[Symbol.iterator] = function* () {
    for (let i = 0; i < MAX_SERVER_ARGS + 100; i += 1) yield "arg";
  };
  const validated = validateServerConfig("rb", hostileArgs);
  assert.deepEqual(validated.args, ["lsp"], "custom iterator must not bypass the args cap");

  const hugeArgs = Object.defineProperty([], "length", { value: MAX_SERVER_ARGS + 1 });
  assert.throws(() => validateServerConfig("rb", hugeArgs));

  reset();
  baseConfig();
  vscode.__setConfigInspections({ "server.path": undefined });
  await silenceErrors(() => ext.activate(vscode.__makeContext()));
  assert.equal(vscode.__state().createdClients.length, 0, "missing inspect must prevent spawn");
  assert.equal(vscode.__state().startCalls, 0);
});
