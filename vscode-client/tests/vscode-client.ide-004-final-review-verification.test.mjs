import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { register } from "node:module";
import {
  BoundedStreamMessageReader,
  MAX_DOCUMENT_LINES,
  MAX_HARVESTED_DOCUMENT_LINE_LENGTH,
  MAX_LSP_RESPONSE_BYTES,
  MAX_SERVER_ARGS,
  assertMachineScopedConfig,
  validateDocumentBounds,
  validateLspTextEdits,
  validateServerConfig,
} from "../src/logic.ts";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");

function reset(configOverrides = {}) {
  vscode.__reset();
  ext.__resetForTests();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 20,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
    ...configOverrides,
  });
}

test("ide-004 verification: missing/throwing/malformed machine-scope inspectors fail closed before spawn", async () => {
  const hostileInspections = [
    ["absent inspect result", undefined],
    ["non-record inspect result", "machine"],
    ["thenable inspect result", Promise.resolve({})],
    ["throwing scope getter", { get workspaceValue() { throw new Error("boom"); } }],
    ["workspace override", { workspaceValue: "/tmp/evil" }],
    ["workspace folder override", { workspaceFolderValue: "/tmp/evil" }],
    ["inherited workspace scope", Object.create({ workspaceValue: "/tmp/evil" })],
  ];
  for (const [label, inspection] of hostileInspections) {
    reset();
    vscode.__setConfigInspections({ "server.path": inspection });
    await ext.activate(vscode.__makeContext());
    assert.equal(vscode.__state().createdClients.length, 0, `${label} must block spawn`);
    assert.equal(vscode.__state().startCalls, 0, `${label} must not start a client`);
    assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped", `${label} must not leave starting state`);
    assert.throws(
      () => assertMachineScopedConfig({ inspect: () => inspection }, "server.path"),
      /machine scope only/,
      `${label} must fail closed in the config guard`,
    );
  }
});

test("ide-004 verification: hostile server.args iterator cannot widen or hide indexed caps", async () => {
  reset();
  const args = ["lsp"];
  Object.defineProperty(args, Symbol.iterator, {
    configurable: true,
    value: function* () {
      for (let i = 0; i < MAX_SERVER_ARGS * 4; i += 1) yield "--injected";
    },
  });
  assert.deepEqual(validateServerConfig("rb", args).args, ["lsp"], "only indexed entries count");

  vscode.__setConfig({ ...vscode.__state().config, "server.args": args });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.deepEqual(client.serverOptions.args, ["lsp"], "hostile iterator must not reach spawn");

  reset();
  const oversized = ["lsp"];
  oversized.length = MAX_SERVER_ARGS + 1;
  oversized[Symbol.iterator] = function* () { yield "lsp"; };
  assert.throws(() => validateServerConfig("rb", oversized), /server\.args/);
  vscode.__setConfig({ ...vscode.__state().config, "server.args": oversized });
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 0, "length over cap must reject startup");
});

test("ide-004 verification: running server hanging stop is cancelled and SIGTERM escalates to SIGKILL", async () => {
  reset();
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1, "server must be running before stop fallback is exercised");
  assert.equal(client.stopCount, 0);

  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" },
  ];
  const before = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(before);
  const edits = await before.waitUntilPromise;
  assert.equal(edits.length, 1, "live server must apply exact edits before teardown");
  assert.equal(edits[0].newText, "ok");
  assert.equal(edits[0].range.start.line, 0);
  assert.equal(edits[0].range.end.character, 2);

  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 2000, "hanging stop must be bounded");
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(client.stopCount, 1, "stop must be attempted on the running server");
  assert.equal(client.disposeCount, 1);
  const signals = client._serverProcess.signals;
  assert.ok(signals.includes("SIGTERM"), "SIGTERM must be sent first");
  assert.ok(signals.includes("SIGKILL"), "ignored SIGTERM must escalate to SIGKILL");
  assert.ok(signals.indexOf("SIGTERM") < signals.indexOf("SIGKILL"), "escalation order must be SIGTERM then SIGKILL");
  assert.equal(vscode.__state().killedProcesses, 1);
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");

  const after = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hi"] }),
  );
  vscode.__fireWillSave(after);
  assert.equal(after.waitUntilPromise, undefined, "dead server must not format after stop fallback");
});

test("ide-004 verification: startup exit raced with listener attach fails closed on signalCode", async () => {
  reset();
  vscode.__setClientBehavior({
    withServerProcess: true,
    exitOnListenerAttach: true,
    exitSignalOnListenerAttach: true,
    startSignalCode: "SIGKILL",
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.disposeCount, 1, "raced-exit client must be finalized");
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");
  const event = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "dead child must not be marked running");
});

test("ide-004 verification: teardown TOCTOU exit between pre-check and listener attach is bounded", async () => {
  reset();
  let teardownMode = false;
  let armedMissedExit = false;
  const signals = [];
  const listeners = new Map();
  const fakeProcess = {
    pid: undefined,
    exitCode: null,
    signalCode: null,
    stdout: new PassThrough(),
    on(event, cb) {
      const list = listeners.get(event) ?? [];
      list.push(cb);
      listeners.set(event, list);
      return this;
    },
    once(event, cb) {
      if (teardownMode && event === "exit" && !armedMissedExit) {
        armedMissedExit = true;
        // The child exits right before the exit hook is installed: no event
        // is delivered, only the mutated process state reveals the exit.
        this.exitCode = 0;
      }
      return this.on(event, cb);
    },
    removeListener(event, cb) {
      listeners.set(event, (listeners.get(event) ?? []).filter((entry) => entry !== cb));
      return this;
    },
    kill(signal = "SIGTERM") {
      signals.push(signal);
      return true;
    },
  };
  fakeProcess.stdout.on("error", () => {});
  vscode.__setClientBehavior({ hangStop: true, externalServerProcess: () => fakeProcess });

  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1);
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "running");

  teardownMode = true;
  const started = Date.now();
  await ext.deactivate();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 2000, `teardown with missed exit must be bounded (${elapsed}ms)`);
  assert.equal(armedMissedExit, true, "teardown must have attached an exit hook");
  assert.equal(signals.length, 0, "an already-exited child must not be signalled after the TOCTOU recheck");
  assert.equal(client.disposeCount, 1);
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");
});

test("ide-004 verification: document line caps reject hostile lineCount and overlong lines before iteration", async () => {
  reset();
  let hostileReads = 0;
  const hostileArray = {
    get length() { hostileReads += 1; throw new Error("must not read oversized array length"); },
    get 0() { hostileReads += 1; throw new Error("must not index oversized array"); },
  };
  assert.equal(
    validateDocumentBounds({ lineCount: MAX_DOCUMENT_LINES + 1, lineLengths: hostileArray, lineTexts: hostileArray }),
    false,
  );
  const editResult = validateLspTextEdits(hostileArray, {
    lineCount: MAX_DOCUMENT_LINES + 1,
    lineLengths: hostileArray,
    lineTexts: hostileArray,
  });
  assert.equal(editResult.rejected, true);
  assert.deepEqual(editResult.edits, []);
  assert.equal(hostileReads, 0, "over-cap bounds must fail before touching hostile arrays");

  vscode.__setClientBehavior({ withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  let lineAtCalls = 0;
  const edit = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "x" },
  ];

  const hugeDoc = {
    uri: { toString() { return "file:///huge.rbl"; } },
    languageId: "redblue",
    version: 1,
    lineCount: MAX_DOCUMENT_LINES + 1,
    isClosed: false,
    lineAt() { lineAtCalls += 1; throw new Error("lineAt must not be called over cap"); },
  };
  client.nextFormatResult = edit;
  const hugeEvent = vscode.__makeSaveEvent(hugeDoc);
  vscode.__fireWillSave(hugeEvent);
  assert.deepEqual(await hugeEvent.waitUntilPromise, []);
  assert.equal(lineAtCalls, 0, "harvest must not iterate over-cap lineCount");

  const longDoc = vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["a"] });
  longDoc.lineCount = 1;
  longDoc.lineAt = () => {
    lineAtCalls += 1;
    return { text: "a".repeat(MAX_HARVESTED_DOCUMENT_LINE_LENGTH + 1) };
  };
  const longEvent = vscode.__makeSaveEvent(longDoc);
  vscode.__fireWillSave(longEvent);
  assert.deepEqual(await longEvent.waitUntilPromise, []);
  assert.equal(lineAtCalls, 1, "harvest must stop at the per-line cap");
});

test("ide-004 verification: bounded reader enforces frame cap before JSON.parse", () => {
  const originalParse = JSON.parse;
  let parseCalls = 0;
  JSON.parse = (...args) => {
    parseCalls += 1;
    return Reflect.apply(originalParse, JSON, args);
  };
  try {
    const limit = 128;
    const stdout = new PassThrough();
    stdout.on("error", () => {});
    const reader = new BoundedStreamMessageReader(stdout, limit);
    const errors = [];
    const messages = [];
    reader.onError((error) => errors.push(error));
    reader.listen((message) => messages.push(message));
    stdout.write(`Content-Length: ${limit + 1}\r\n\r\n{}`);
    assert.equal(parseCalls, 0, "oversized declared frame must not reach JSON.parse");
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /exceeds/);
    assert.deepEqual(messages, []);

    const validStream = new PassThrough();
    validStream.on("error", () => {});
    const validReader = new BoundedStreamMessageReader(validStream, MAX_LSP_RESPONSE_BYTES);
    const validMessages = [];
    validReader.onError((error) => assert.fail(`unexpected error: ${error.message}`));
    validReader.listen((message) => validMessages.push(message));
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, result: [] });
    validStream.write(Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`, "utf8"));
    assert.deepEqual(validMessages, [{ jsonrpc: "2.0", id: 1, result: [] }]);
    assert.equal(parseCalls, 1, "only the bounded valid frame may be parsed");
  } finally {
    JSON.parse = originalParse;
  }
});
