import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { spawn } from "node:child_process";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const {
  BoundedStreamMessageReader,
  MAX_DOCUMENT_LINE_LENGTH,
  MAX_DOCUMENT_LINES,
  MAX_DOCUMENT_TOTAL_CHARS,
  MAX_LSP_RESPONSE_BYTES,
  MAX_SERVER_ARGS,
  assertMachineScopedConfig,
  readMachineScopedConfigValue,
  validateServerConfig,
} = await import("../src/logic.ts");

function reset() {
  vscode.__reset();
  ext.__resetForTests();
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const baseConfig = {
  "server.path": "rb",
  "server.args": ["lsp"],
  "startTimeoutMs": 100,
  "stopTimeoutMs": 30,
  "formatOnSave": true,
  "formatTimeoutMs": 100,
};

const edit = (start, end, newText) => ({ range: { start, end }, newText });

test("ide-004 final findings: unconfirmed kill() escalates SIGKILL to a non-detached SIGTERM-ignoring real child", async () => {
  reset();
  vscode.__setConfig(baseConfig);
  vscode.__setClientBehavior({ hangStop: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1, "server must actually be running before teardown");

  // Prove exact formatting works while the server is alive (no no-op assertion).
  client.nextFormatResult = [edit({ line: 0, character: 0 }, { line: 0, character: 2 }, "ok!")];
  const before = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(before);
  const beforeEdits = await before.waitUntilPromise;
  assert.equal(beforeEdits.length, 1);
  assert.equal(beforeEdits[0].newText, "ok!");
  assert.equal(beforeEdits[0].range.start.line, 0);
  assert.equal(beforeEdits[0].range.start.character, 0);
  assert.equal(beforeEdits[0].range.end.line, 0);
  assert.equal(beforeEdits[0].range.end.character, 2);

  // Non-detached child shares the host process group, so -pid group signalling
  // cannot reach it; kill() returning undefined must not suppress direct-PID
  // SIGKILL escalation even though the child ignores SIGTERM.
  const child = spawn(
    process.execPath,
    ["-e", "process.on('SIGTERM', () => {}); process.stdout.write('READY\\n'); setInterval(() => {}, 1000);"],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("child did not become ready")), 5000);
    child.stdout.once("data", () => { clearTimeout(timer); resolve(); });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
  });
  assert.ok(typeof child.pid === "number" && child.pid > 1);
  let killCalls = 0;
  child.kill = () => {
    killCalls += 1;
    return undefined;
  };
  client._serverProcess = child;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  try {
    const started = Date.now();
    await ext.deactivate();
    assert.ok(Date.now() - started < 2000, "teardown must remain bounded");
    await Promise.race([exited, wait(1000)]);
    assert.ok(killCalls >= 2, "SIGTERM must escalate to SIGKILL");
    assert.equal(child.signalCode, "SIGKILL", "child must die from direct-PID SIGKILL fallback");
    assert.equal(child.exitCode, null, "child killed by SIGKILL must not report a normal numeric exit code");
    const after = vscode.__makeSaveEvent(
      vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hi"] }),
    );
    vscode.__fireWillSave(after);
    assert.equal(after.waitUntilPromise, undefined, "terminated server must not format");
  } finally {
    try { process.kill(child.pid, "SIGKILL"); } catch {}
  }
});

test("ide-004 final findings: running-server hanging stop sends SIGTERM then SIGKILL and clears formatting", async () => {
  reset();
  vscode.__setConfig(baseConfig);
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1, "running server required for stop fallback");
  assert.equal(client.stopCount, 0);

  client.nextFormatResult = [edit({ line: 0, character: 0 }, { line: 0, character: 2 }, "exact")];
  const before = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(before);
  assert.deepEqual(
    (await before.waitUntilPromise).map((e) => [e.range.start.character, e.range.end.character, e.newText]),
    [[0, 2, "exact"]],
    "running server must apply the exact edit before stop",
  );

  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 2000, "hanging stop must be bounded");
  assert.equal(client.startCount, 1, "must not be a start-validation failure path");
  assert.equal(client.stopCount, 1);
  assert.equal(client.disposeCount, 1);
  assert.deepEqual(client._serverProcess.signals.slice(0, 2), ["SIGTERM", "SIGKILL"]);
  assert.equal(vscode.__state().killedProcesses, 1);
  assert.equal(ext.__lifecycleSnapshotForTests().state, "stopped");

  const after = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hi"] }),
  );
  vscode.__fireWillSave(after);
  assert.equal(after.waitUntilPromise, undefined, "dead server must not handle save");
});

test("ide-004 final findings: startup TOCTOU closes alternating exit state and client-stop races", async () => {
  const cases = [
    { alternatingExitStateOnAttach: true, startExitCode: 9 },
    { withServerProcess: true, exitClientStateOnListenerAttach: true, exitClientStateValue: 4 },
    { withServerProcess: true, mutateStateOnEventAttach: "close", mutateKind: "signalCode", mutateSignalValue: "SIGKILL" },
  ];
  for (const behavior of cases) {
    reset();
    vscode.__setConfig(baseConfig);
    vscode.__setClientBehavior(behavior);
    await ext.activate(vscode.__makeContext());
    const client = vscode.__state().createdClients[0];
    assert.ok(client, `client must be constructed for ${JSON.stringify(behavior)}`);
    assert.equal(client.disposeCount, 1, `dead child must be finalized: ${JSON.stringify(behavior)}`);
    assert.equal(ext.__lifecycleSnapshotForTests().state, "stopped");
    const event = vscode.__makeSaveEvent(
      vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
    );
    vscode.__fireWillSave(event);
    assert.equal(event.waitUntilPromise, undefined, "dead server must not format");
  }
});

test("ide-004 final findings: hard document bounds stop hostile lineCount and total-char growth before iteration", async () => {
  reset();
  vscode.__setConfig(baseConfig);
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];

  for (const lineCount of [MAX_DOCUMENT_LINES + 1, Number.MAX_SAFE_INTEGER, -1, 1.5, NaN]) {
    let calls = 0;
    const doc = {
      uri: { toString() { return "file:///hostile.rbl"; } },
      languageId: "redblue",
      version: 1,
      lineCount,
      isClosed: false,
      lineAt() { calls += 1; return { text: "x" }; },
    };
    client.nextFormatResult = [edit({ line: 0, character: 0 }, { line: 0, character: 0 }, "x")];
    const event = vscode.__makeSaveEvent(doc);
    vscode.__fireWillSave(event);
    assert.deepEqual(await event.waitUntilPromise, []);
    assert.equal(calls, 0, `lineAt must never be called for lineCount=${lineCount}`);
  }

  // Per-line length cap stops harvest on the first oversized line.
  let calls = 0;
  const overlong = {
    uri: { toString() { return "file:///overlong.rbl"; } },
    languageId: "redblue",
    version: 2,
    lineCount: MAX_DOCUMENT_LINES,
    isClosed: false,
    lineAt() { calls += 1; return { text: "a".repeat(MAX_DOCUMENT_LINE_LENGTH + 1) }; },
  };
  client.nextFormatResult = [edit({ line: 0, character: 0 }, { line: 0, character: 0 }, "x")];
  const event2 = vscode.__makeSaveEvent(overlong);
  vscode.__fireWillSave(event2);
  assert.deepEqual(await event2.waitUntilPromise, []);
  assert.equal(calls, 1, "harvest must stop immediately on an oversized line");

  // Total-char cap stops harvest at 11 lines of 1,000,000 chars.
  calls = 0;
  const huge = {
    uri: { toString() { return "file:///huge.rbl"; } },
    languageId: "redblue",
    version: 3,
    lineCount: 100000,
    isClosed: false,
    lineAt() { calls += 1; return { text: "b".repeat(MAX_DOCUMENT_LINE_LENGTH) }; },
  };
  assert.ok(11 * MAX_DOCUMENT_LINE_LENGTH > MAX_DOCUMENT_TOTAL_CHARS);
  client.nextFormatResult = [edit({ line: 0, character: 0 }, { line: 0, character: 0 }, "x")];
  const event3 = vscode.__makeSaveEvent(huge);
  vscode.__fireWillSave(event3);
  assert.deepEqual(await event3.waitUntilPromise, []);
  assert.equal(calls, 11, "harvest must stop at the total character cap");
});

test("ide-004 final findings: response frames are bounded before JSON.parse", async () => {
  const stream = {
    on(event, listener) { (this.listeners ??= {})[event] ??= []; this.listeners[event].push(listener); },
    removeListener(event, listener) {
      this.listeners?.[event]?.splice?.(this.listeners[event].indexOf(listener), 1);
    },
    destroy() { this.destroyed = true; },
    emit(event, value) { for (const l of [...(this.listeners?.[event] ?? [])]) l(value); },
  };
  const reader = new BoundedStreamMessageReader(stream, MAX_LSP_RESPONSE_BYTES, "utf8");
  const delivered = [];
  const errors = [];
  reader.listen((message) => delivered.push(message));
  reader.onError((error) => errors.push(error));

  // Oversized body is syntactically invalid JSON: if it reached JSON.parse the
  // failure would be a SyntaxError, not the frame-size cap error.
  const overCap = MAX_LSP_RESPONSE_BYTES + 1;
  stream.emit("data", Buffer.from(`Content-Length: ${overCap}\r\n\r\n{not json`));
  assert.equal(delivered.length, 0, "oversized frame must never be delivered");
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /frame exceeds/);
  assert.equal(stream.destroyed, true);
  assert.equal(stream.listeners.data.length, 0, "failed reader must detach stream listeners");

  // Exact at-cap frame with valid JSON is delivered intact.
  const stream2 = {
    on(event, listener) { (this.listeners ??= {})[event] ??= []; this.listeners[event].push(listener); },
    removeListener() {},
    destroy() {},
    emit(event, value) { for (const l of [...(this.listeners?.[event] ?? [])]) l(value); },
  };
  const reader2 = new BoundedStreamMessageReader(stream2, MAX_LSP_RESPONSE_BYTES, "utf8");
  const delivered2 = [];
  reader2.listen((message) => delivered2.push(message));
  const body = JSON.stringify([edit({ line: 0, character: 0 }, { line: 0, character: 2 }, "cap")]);
  const frame = Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  stream2.emit("data", frame);
  assert.deepEqual(delivered2, [[edit({ line: 0, character: 0 }, { line: 0, character: 2 }, "cap")]]);
});

test("ide-004 final findings: strict edit assertions reject malformed responses instead of passing no-op checks", async () => {
  reset();
  vscode.__setConfig(baseConfig);
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];

  client.nextFormatResult = [
    edit({ line: 0, character: 0 }, { line: 0, character: 5 }, "formatted"),
  ];
  const good = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "rbl", version: 1, lines: ["hello"] }),
  );
  vscode.__fireWillSave(good);
  const edits = await good.waitUntilPromise;
  assert.equal(edits.length, 1, "valid response must produce exactly one edit");
  assert.equal(edits[0].newText, "formatted");
  assert.equal(edits[0].range.start.line, 0);
  assert.equal(edits[0].range.start.character, 0);
  assert.equal(edits[0].range.end.line, 0);
  assert.equal(edits[0].range.end.character, 5);

  const badResponses = [
    [{ range: { start: { line: 0, character: 3 }, end: { line: 0, character: 1 } }, newText: "back" }],
    [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: "a" },
     { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "b" }],
    [{ range: { start: { line: 99, character: 0 }, end: { line: 99, character: 0 } }, newText: "oob" }],
    { length: 10001, 0: edit({ line: 0, character: 0 }, { line: 0, character: 0 }, "x") },
  ];
  for (const [index, response] of badResponses.entries()) {
    const doc = vscode.__makeDocument({ languageId: "rbl", version: index + 2, lines: ["hello"] });
    client.nextFormatResult = response;
    const event = vscode.__makeSaveEvent(doc);
    vscode.__fireWillSave(event);
    assert.deepEqual(await event.waitUntilPromise, [], `malformed response #${index} must be rejected`);
  }
});

test("ide-004 final findings: machine-scope config and args iterator cap fail closed", () => {
  assert.throws(
    () => assertMachineScopedConfig({}, "server.path"),
    /must be configured in machine scope only/,
  );
  assert.throws(
    () => assertMachineScopedConfig({ inspect() { throw new Error("boom"); } }, "server.path"),
    /must be configured in machine scope only/,
  );
  assert.throws(
    () => readMachineScopedConfigValue(
      { get: () => "rb", inspect: () => ({ key: "server.path", workspaceValue: "/tmp/evil" }) },
      "server.path",
      "rb",
    ),
    /must be configured in machine scope only/,
  );

  let yielded = 0;
  const hostileArgs = ["lsp"];
  Object.defineProperty(hostileArgs, Symbol.iterator, {
    configurable: true,
    value: function* () {
      for (;;) {
        yielded += 1;
        yield "--evil";
      }
    },
  });
  assert.deepEqual(validateServerConfig("rb", hostileArgs).args, ["lsp"]);
  assert.equal(yielded, 0, "custom iterator must never be consulted");

  const overCap = new Array(MAX_SERVER_ARGS + 1).fill("lsp");
  assert.throws(() => validateServerConfig("rb", overCap), /server\.args must be an array of strings/);
});

test("ide-004 final findings: startup fails closed when bounded transport cannot be enforced", async () => {
  reset();
  vscode.__setConfig(baseConfig);
  vscode.__setClientBehavior({ withoutStdout: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 0, "unbounded transport must prevent server startup");
  assert.equal(client.disposeCount, 1, "client must be disposed after fail-closed transport check");
  assert.equal(ext.__lifecycleSnapshotForTests().state, "stopped");
});
