import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const {
  MAX_DOCUMENT_LINES,
  MAX_LSP_RESPONSE_BYTES,
  MAX_SERVER_ARGS,
  assertMachineScopedConfig,
  validateServerConfig,
} = await import("../src/logic.ts");

const BASE_CONFIG = {
  "server.path": "rb",
  "server.args": ["lsp"],
  "startTimeoutMs": 100,
  "stopTimeoutMs": 20,
  "formatOnSave": true,
  "formatTimeoutMs": 100,
};

function reset() {
  vscode.__reset();
  ext.__resetForTests();
}

async function activateWith(behavior, config = BASE_CONFIG) {
  reset();
  vscode.__setConfig(config);
  vscode.__setClientBehavior(behavior);
  await ext.activate(vscode.__makeContext());
  return vscode.__state().createdClients[0];
}

test("ide-004 final: hostile kill.call / once.bind / removeListener.bind cannot bypass SIGKILL teardown", async () => {
  const client = await activateWith({
    withServerProcess: true,
    ignoreSigterm: true,
    hangStop: true,
    hostileMethodCallBind: true,
    hostileClientEventCall: true,
  });
  assert.ok(client, "server must exist");
  assert.equal(client.startCount, 1, "server must be running before stop fallback");
  assert.equal(client.stopCount, 0);

  // Prove the running server actually formats before teardown.
  client.nextFormatResult = [
    {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
      newText: "ok",
    },
  ];
  const before = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(before);
  const beforeEdits = await before.waitUntilPromise;
  assert.equal(beforeEdits.length, 1, "running server must return the exact edit");
  assert.equal(beforeEdits[0].newText, "ok");
  assert.equal(beforeEdits[0].range.start.line, 0);
  assert.equal(beforeEdits[0].range.end.character, 2);

  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 2000, "hanging stop must remain bounded");

  const proc = client._serverProcess;
  assert.equal(client.stopCount, 1, "bounded stop must be attempted on running server");
  assert.equal(client.disposeCount, 1);
  assert.deepEqual(
    proc.signals.filter((s) => s === "SIGTERM" || s === "SIGKILL"),
    ["SIGTERM", "SIGKILL"],
    "spoofed kill.call must not bypass SIGTERM -> SIGKILL escalation",
  );
  assert.equal(proc.signalCode, "SIGKILL");
  assert.equal(vscode.__state().killedProcesses, 1);

  const after = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hi"] }),
  );
  vscode.__fireWillSave(after);
  assert.equal(after.waitUntilPromise, undefined, "dead server must not format after teardown");
});

test("ide-004 final: hostile once.bind cannot hide startup exit TOCTOU", async () => {
  reset();
  vscode.__setConfig(BASE_CONFIG);
  vscode.__setClientBehavior({
    withServerProcess: true,
    hostileMethodCallBind: true,
    hostileClientEventCall: true,
    exitOnListenerAttach: true,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  // The process exited between the pre-attach state read and listener install.
  // A silent `once.bind` spoof must not let startup mark a dead child running.
  assert.equal(client.disposeCount, 1, "failed startup must dispose client");
  assert.equal(client._serverProcess.exitCode, 9, "raced exit code must be observed exactly");
  assert.equal(client.startCount, 0, "startup must fail before running a child that exited on attach");
  assert.equal(vscode.__state().killedProcesses, 0, "already-exited child must not be signalled as live");
  const event = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "dead server must not format");
});

test("ide-004 final: hostile onDidChangeState.call cannot hide a crashed server", async () => {
  const client = await activateWith({
    withServerProcess: true,
    hostileMethodCallBind: true,
    hostileClientEventCall: true,
  });
  assert.ok(client);
  assert.equal(client.startCount, 1);
  assert.equal(client._stateListeners.length, 1, "state hook must be registered via Reflect.apply");
  assert.equal(client._exitListeners.length, 1, "exit hook must be registered via Reflect.apply");
  client.__emitExit();
  const event = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "client exit must clear formatting");
  await ext.deactivate();
});

test("ide-004 final: oversized LSP frame is rejected before JSON.parse and exact bounded frame succeeds", async () => {
  const client = await activateWith({ withServerProcess: true, withBoundedTransport: true });
  assert.ok(client);
  const transports = await client.createMessageTransports("utf8");
  assert.ok(transports.reader instanceof ext.BoundedStreamMessageReader);

  const errors = [];
  const messages = [];
  transports.reader.onError((error) => errors.push(error));
  transports.reader.listen((message) => messages.push(message));

  const originalParse = JSON.parse;
  let parseCalls = 0;
  JSON.parse = (...args) => {
    parseCalls += 1;
    return Reflect.apply(originalParse, JSON, args);
  };
  try {
    client._serverProcess.stdout.write(
      `Content-Length: ${MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n` + "{}",
    );
  } finally {
    JSON.parse = originalParse;
  }
  assert.equal(parseCalls, 0, "oversized frame must never reach JSON.parse");
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /exceeds/);
  assert.deepEqual(messages, []);
  await ext.deactivate();

  // A bounded valid frame still delivers exact edits (no regression to no-op).
  const client2 = await activateWith({ withServerProcess: true, withBoundedTransport: true });
  const transports2 = await client2.createMessageTransports("utf8");
  const received = [];
  transports2.reader.onError((error) => assert.fail(`unexpected bounded reader error: ${error.message}`));
  transports2.reader.listen((message) => received.push(message));
  const payload = JSON.stringify([
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" },
  ]);
  const stdout = client2._serverProcess.stdout;
  stdout.write(`Content-Length: ${Buffer.byteLength(payload, "utf8")}\r\n\r\n${payload}`);
  assert.deepEqual(received, [
    [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" }],
  ]);
  await ext.deactivate();
});

test("ide-004 final: hostile document lineCount and lineAt cannot force iteration", async () => {
  const client = await activateWith({ withServerProcess: true });
  assert.ok(client);
  let lineAtCalls = 0;
  let reads = 0;
  const doc = {
    uri: { toString() { return "file:///hostile-lines.rbl"; } },
    languageId: "redblue",
    version: 1,
    isClosed: false,
    get lineCount() {
      reads += 1;
      // Alternate between hostile huge and non-integer values.
      return reads % 2 === 0 ? MAX_DOCUMENT_LINES + 1 : Number.MAX_SAFE_INTEGER;
    },
    lineAt() {
      lineAtCalls += 1;
      throw new Error("must not be called");
    },
  };
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "x" },
  ];
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.deepEqual(await event.waitUntilPromise, []);
  assert.equal(lineAtCalls, 0, "must cap lineCount before touching lineAt");
  await ext.deactivate();
});

test("ide-004 final: machine-scope config fail-closed and args iterator cap cannot be bypassed", () => {
  assert.throws(
    () => assertMachineScopedConfig({ get: () => "rb" }, "server.path"),
    /machine scope only/,
    "config without inspect must fail closed",
  );
  assert.throws(
    () => assertMachineScopedConfig({ inspect: () => ({ workspaceValue: "./evil" }) }, "server.path"),
    /machine scope only/,
  );
  assert.doesNotThrow(() => validateServerConfig("rb", ["lsp"]));

  const hostileArgs = [];
  Object.defineProperty(hostileArgs, "length", { value: 1 });
  hostileArgs[0] = "lsp";
  hostileArgs[Symbol.iterator] = function* () {
    for (let i = 0; i < MAX_SERVER_ARGS + 10; i += 1) yield "--hidden";
  };
  const validated = validateServerConfig("rb", hostileArgs);
  assert.deepEqual(validated.args, ["lsp"], "indexed entries only; iterator ignored");
});
