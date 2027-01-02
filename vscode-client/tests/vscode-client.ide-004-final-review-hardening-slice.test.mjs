import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { PassThrough } from "node:stream";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const logic = await import("../src/logic.ts");

function reset() {
  vscode.__reset();
  ext.__resetForTests();
}

const BASE_CONFIG = {
  "server.path": "rb",
  "server.args": ["lsp"],
  "startTimeoutMs": 100,
  "stopTimeoutMs": 100,
  "formatOnSave": true,
  "formatTimeoutMs": 100,
};

function formattingEvent(doc, result) {
  const client = vscode.__state().createdClients[0];
  assert.ok(client, "a running client is required for this assertion");
  client.nextFormatResult = result;
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  return event;
}

test("ide-004 slice: missing/throwing/malformed inspect fails closed without spawning", async () => {
  const originalGetConfiguration = vscode.workspace.getConfiguration;
  try {
    for (const mode of ["missing", "non_function", "throwing", "non_record", "thenable", "workspace_override"]) {
      reset();
      vscode.__setConfig(BASE_CONFIG);
      const config = {
        get(key, fallback) {
          return Object.prototype.hasOwnProperty.call(vscode.__state().config, key)
            ? vscode.__state().config[key]
            : fallback;
        },
      };
      if (mode === "missing") {
        // no inspect() at all
      } else if (mode === "non_function") {
        config.inspect = 42;
      } else if (mode === "throwing") {
        config.inspect = () => { throw new Error("hostile inspect"); };
      } else if (mode === "non_record") {
        config.inspect = () => "clean";
      } else if (mode === "thenable") {
        config.inspect = () => ({ then(resolve) { resolve({ key: "server.path" }); } });
      } else if (mode === "workspace_override") {
        config.inspect = (key) => ({ key, workspaceValue: "/tmp/evil" });
      }
      vscode.workspace.getConfiguration = () => config;
      await ext.activate(vscode.__makeContext());
      assert.equal(vscode.__state().createdClients.length, 0, `${mode}: must not spawn`);
      assert.equal(vscode.__state().startCalls, 0, `${mode}: start() must never be called`);
      assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped", `${mode}: lifecycle must stay stopped`);
    }
  } finally {
    vscode.workspace.getConfiguration = originalGetConfiguration;
  }
});

test("ide-004 slice: hostile args iterator cannot bypass MAX_SERVER_ARGS or inject argv entries", () => {
  reset();
  let iteratorReads = 0;
  const args = ["lsp"];
  Object.defineProperty(args, Symbol.iterator, {
    configurable: true,
    get() {
      iteratorReads += 1;
      return function* () {
        for (let i = 0; i < logic.MAX_SERVER_ARGS + 500; i += 1) yield "--evil";
      };
    },
  });
  const ok = logic.validateServerConfig("rb", args, 100, 100);
  assert.deepEqual(ok.args, ["lsp"], "indexed entries must be snapshotted");
  assert.equal(iteratorReads, 0, "custom iterator must never be invoked");

  const exact = Array.from({ length: logic.MAX_SERVER_ARGS }, (_, i) => `--arg-${i}`);
  assert.equal(logic.validateServerConfig("rb", exact, 100, 100).args.length, logic.MAX_SERVER_ARGS);

  const inflated = new Proxy(["lsp"], {
    get(target, prop, receiver) {
      if (prop === "length") return logic.MAX_SERVER_ARGS + 1;
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.throws(() => logic.validateServerConfig("rb", inflated, 100, 100), /server\.args must be an array of strings/);
});

test("ide-004 slice: running-server hanging stop escalates SIGTERM to SIGKILL and cancels immediately on deactivate", async () => {
  reset();
  vscode.__setConfig({ ...BASE_CONFIG, stopTimeoutMs: 500 });
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1, "server must be running before stop fallback is exercised");

  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const beforeEdits = await formattingEvent(doc, [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" },
  ]).waitUntilPromise;
  assert.equal(beforeEdits.length, 1, "running server must apply valid edits");
  assert.equal(beforeEdits[0].newText, "ok");
  assert.equal(beforeEdits[0].range.start.line, 0);
  assert.equal(beforeEdits[0].range.end.character, 2);

  const started = Date.now();
  await ext.deactivate();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, `hanging stop must be cancelled immediately, took ${elapsed}ms`);
  assert.equal(client.stopCount, 1, "client.stop() must have been attempted");
  assert.equal(client.disposeCount, 1, "client must be disposed");
  assert.ok(client._serverProcess.signals.includes("SIGTERM"), "SIGTERM must be sent");
  assert.ok(client._serverProcess.signals.includes("SIGKILL"), "ignored SIGTERM must escalate to SIGKILL");
  assert.equal(vscode.__state().killedProcesses, 1);

  const afterDoc = vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hi"] });
  const afterEvent = formattingEvent(afterDoc, [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "stale" },
  ]);
  assert.equal(afterEvent.waitUntilPromise, undefined, "dead server must not register save edits");
});

test("ide-004 slice: child ignoring both SIGTERM and SIGKILL still gets bounded teardown", async () => {
  reset();
  vscode.__setConfig({ ...BASE_CONFIG, stopTimeoutMs: 20 });
  vscode.__setClientBehavior({
    hangStop: true,
    neverExitOnKill: true,
    withServerProcess: true,
    // A safe, non-existent high PID stands in for a real detached child whose
    // process-group cleanup must remain bounded even if kill() lies.
    serverProcessPid: 2_000_000_000,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1);

  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 1500, "teardown must remain bounded even when kill() lies");
  assert.deepEqual(
    client._serverProcess.signals.filter((s) => s === "SIGTERM" || s === "SIGKILL"),
    ["SIGTERM", "SIGKILL"],
    "SIGTERM must escalate to SIGKILL without leaking signals",
  );
  assert.equal(client.disposeCount, 1);
  assert.equal(vscode.__state().killedProcesses, 0, "child ignored all signals; teardown still resolved");
});

test("ide-004 slice: startup exit TOCTOU is caught after listener installation across all race modes", async () => {
  const modes = [
    { exitOnListenerAttach: true, startExitCode: 9 },
    { syncExitOnListenerAttach: true, startExitCode: 11 },
    { mutateStateOnEventAttach: "close", mutateKind: "exitCode", mutateExitCodeValue: 23 },
    { mutateStateOnEventAttach: "close", mutateKind: "signalCode", mutateSignalValue: "SIGKILL" },
    { exitClientStateOnListenerAttach: true, exitClientStateValue: 4 },
  ];
  for (const behavior of modes) {
    reset();
    vscode.__setConfig(BASE_CONFIG);
    vscode.__setClientBehavior({ withServerProcess: true, ...behavior });
    await ext.activate(vscode.__makeContext());
    const client = vscode.__state().createdClients[0];
    assert.ok(client, "client must have been constructed");
    assert.equal(client.disposeCount, 1, `${JSON.stringify(behavior)}: dead child must be disposed`);
    const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
    const event = formattingEvent(doc, [
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "bad" },
    ]);
    assert.equal(event.waitUntilPromise, undefined, `${JSON.stringify(behavior)}: must not format`);
  }
});

test("ide-004 slice: hostile document lineCount and line text caps reject before unbounded iteration", async () => {
  reset();
  vscode.__setConfig(BASE_CONFIG);
  await ext.activate(vscode.__makeContext());
  const validEdit = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" },
  ];
  for (const lineCount of [Number.MAX_SAFE_INTEGER, -1, 1.5, ext.MAX_DOCUMENT_LINES + 1, "10"]) {
    const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
    doc.lineCount = lineCount;
    let lineAtCalls = 0;
    doc.lineAt = () => { lineAtCalls += 1; return { text: "x" }; };
    const edits = await formattingEvent(doc, validEdit).waitUntilPromise;
    assert.deepEqual(edits, [], `lineCount=${String(lineCount)} must be rejected`);
    assert.equal(lineAtCalls, 0, `lineCount=${String(lineCount)} must not iterate`);
  }

  // Even a safe lineCount must stop harvesting at the per-line/total-char caps.
  const hugeDoc = vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hi"] });
  hugeDoc.lineCount = 11;
  let calls = 0;
  hugeDoc.lineAt = () => { calls += 1; return { text: "c".repeat(1_000_000) }; };
  const edits = await formattingEvent(hugeDoc, validEdit).waitUntilPromise;
  assert.deepEqual(edits, []);
  assert.ok(calls <= 11, "harvest must stop at the total-char cap");
});

test("ide-004 slice: bounded transport rejects oversized Content-Length before JSON.parse", async () => {
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new logic.BoundedStreamMessageReader(stream, logic.MAX_LSP_RESPONSE_BYTES, "utf8");
  const messages = [];
  const errors = [];
  reader.listen((msg) => messages.push(msg));
  reader.onError((err) => errors.push(err));

  const oversized = `Content-Length: ${logic.MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n{}`;
  stream.write(oversized);
  assert.equal(messages.length, 0, "no payload may be parsed for an oversized frame");
  assert.equal(errors.length, 1, "oversized header must fail closed");
  assert.match(errors[0].message, /exceeds/);
  reader.dispose();

  const okStream = new PassThrough();
  okStream.on("error", () => {});
  const okReader = new logic.BoundedStreamMessageReader(okStream, logic.MAX_LSP_RESPONSE_BYTES, "utf8");
  const okMessages = [];
  const okErrors = [];
  okReader.listen((msg) => okMessages.push(msg));
  okReader.onError((err) => okErrors.push(err));
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, result: [{ newText: "ok" }] });
  const frame = Buffer.from(`Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`, "utf8");
  for (const byte of frame) okStream.write(Buffer.from([byte]));
  assert.equal(okErrors.length, 0);
  assert.deepEqual(okMessages, [{ jsonrpc: "2.0", id: 1, result: [{ newText: "ok" }] }]);
  okReader.dispose();
});

test("ide-004 slice: extension installs frame-bounded reader and rejects oversized formatting responses", async () => {
  reset();
  vscode.__setConfig(BASE_CONFIG);
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client._lastTransports?.reader instanceof ext.BoundedStreamMessageReader,
    "extension must replace the default reader with a frame-size-limited reader");

  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hello"] });
  const oversized = Array.from(
    { length: logic.MAX_LSP_EDITS + 1 },
    () => ({ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "" }),
  );
  const rejected = await formattingEvent(doc, oversized).waitUntilPromise;
  assert.deepEqual(rejected, [], "oversized response must produce zero edits, not an omitted result");

  doc.version = 2;
  const valid = await formattingEvent(doc, [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "world" },
  ]).waitUntilPromise;
  assert.equal(valid.length, 1, "valid response after rejection must still apply exactly one edit");
  assert.equal(valid[0].newText, "world");
});
