import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { PassThrough } from "node:stream";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const {
  BoundedStreamMessageReader,
  MAX_DOCUMENT_LINES,
  MAX_LSP_RESPONSE_BYTES,
  MAX_SERVER_ARGS,
  assertMachineScopedConfig,
  isWithinFormattingResponseLimit,
  validateDocumentBounds,
  validateLspTextEdits,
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

async function activateWith(behavior = {}, config = BASE_CONFIG) {
  reset();
  vscode.__setConfig(config);
  vscode.__setClientBehavior(behavior);
  await ext.activate(vscode.__makeContext());
  return vscode.__state().createdClients[0];
}

function makeSave(document) {
  const event = vscode.__makeSaveEvent(document);
  vscode.__fireWillSave(event);
  return event;
}

test("ide-004 review slice: real running server ignoring SIGTERM escalates to SIGKILL on deactivate", async () => {
  const client = await activateWith({
    withServerProcess: true,
    ignoreSigterm: true,
    hangStop: true,
  });
  assert.ok(client, "server must be created");
  assert.equal(client.startCount, 1, "server must be running before stop fallback");
  assert.equal(client.stopCount, 0);
  assert.deepEqual(ext.__lifecycleSnapshotForTests(), {
    state: "running",
    generation: 1,
    exits: 0,
  });

  // Assert exact formatting output so a no-op regression cannot pass.
  client.nextFormatResult = [
    {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
      newText: "ok",
    },
  ];
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const edits = await makeSave(doc).waitUntilPromise;
  assert.equal(edits.length, 1, "running server must return exactly one edit");
  assert.equal(edits[0].newText, "ok");
  assert.deepEqual(
    [edits[0].range.start.line, edits[0].range.start.character, edits[0].range.end.line, edits[0].range.end.character],
    [0, 0, 0, 2],
  );

  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 2000, "hanging stop must be bounded");
  assert.equal(client.stopCount, 1, "stop must be attempted on the running server");
  assert.equal(client.disposeCount, 1);
  assert.deepEqual(
    client._serverProcess.signals.filter((s) => s === "SIGTERM" || s === "SIGKILL"),
    ["SIGTERM", "SIGKILL"],
    "ignored SIGTERM must escalate to SIGKILL",
  );
  assert.equal(client._serverProcess.signalCode, "SIGKILL");
  assert.equal(vscode.__state().killedProcesses, 1);
  assert.equal(ext.__lifecycleSnapshotForTests().state, "stopped");

  const after = makeSave(vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hi"] }));
  assert.equal(after.waitUntilPromise, undefined, "dead server must not be marked running");
});

test("ide-004 review slice: startup exit TOCTOU is caught after listener attachment", async () => {
  for (const behavior of [
    { exitOnListenerAttach: true, startExitCode: 9 },
    { syncExitOnListenerAttach: true, startExitCode: 7 },
    { mutateStateOnEventAttach: "close", mutateKind: "signalCode", mutateSignalValue: "SIGKILL" },
  ]) {
    const client = await activateWith({ withServerProcess: true, ...behavior });
    assert.ok(client, "client must have been created before exit raced startup");
    assert.equal(client.disposeCount, 1, "exited child must be disposed");
    assert.equal(ext.__lifecycleSnapshotForTests().state, "stopped");
    const event = makeSave(vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }));
    assert.equal(event.waitUntilPromise, undefined, "dead child must not accept formatting");
  }
});

test("ide-004 review slice: hostile lineCount is capped before document iteration", async () => {
  for (const lineCount of [Number.MAX_SAFE_INTEGER, Number.MAX_VALUE, -1, 1.5, MAX_DOCUMENT_LINES + 1]) {
    const client = await activateWith({ withServerProcess: true });
    assert.ok(client);
    let lineAtCalls = 0;
    const doc = {
      uri: { toString() { return "file:///hostile.rbl"; } },
      languageId: "redblue",
      version: 1,
      lineCount,
      isClosed: false,
      lineAt() { lineAtCalls += 1; return { text: "x" }; },
    };
    client.nextFormatResult = [
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "y" },
    ];
    const edits = await makeSave(doc).waitUntilPromise;
    assert.deepEqual(edits, [], `lineCount ${lineCount} must be rejected`);
    assert.equal(lineAtCalls, 0, `lineAt must never be called for lineCount ${lineCount}`);
    await ext.deactivate();
  }
  assert.equal(validateDocumentBounds({ lineCount: MAX_DOCUMENT_LINES + 1, lineLengths: [], lineTexts: [] }), false);
  assert.deepEqual(
    validateLspTextEdits([], { lineCount: MAX_DOCUMENT_LINES + 1, lineLengths: [], lineTexts: [] }),
    { edits: [], rejected: true },
  );
  assert.equal(isWithinFormattingResponseLimit({ length: 10001 }), false);
});

test("ide-004 review slice: LSP frame cap rejects oversized body before parsing", () => {
  const errors = [];
  const messages = [];
  const stream = new PassThrough();
  const reader = new BoundedStreamMessageReader(stream, MAX_LSP_RESPONSE_BYTES);
  reader.onError((error) => errors.push(error));
  reader.listen((message) => messages.push(message));
  // Header declares a frame larger than the cap; no body bytes are sent at all,
  // so rejection proves the cap fires on the header before any body buffering.
  stream.write(`Content-Length: ${MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n`);
  assert.equal(messages.length, 0);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /exceeds/);
  reader.dispose();
  stream.destroy();
});

test("ide-004 review slice: startup fails closed when frame cap cannot be enforced", async () => {
  for (const behavior of [{ noTransportPlumbing: true }, { withBoundedTransport: true, withoutStdout: true }]) {
    const client = await activateWith(behavior);
    assert.ok(client);
    assert.equal(client.disposeCount, 1, "client must be disposed when frame cap is unenforceable");
    const event = makeSave(vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }));
    assert.equal(event.waitUntilPromise, undefined);
  }
});

test("ide-004 review slice: machine-scope config fails closed on workspace overrides", async () => {
  const inspector = {
    key: "redblue.server.path",
    defaultValue: "rb",
    globalValue: "rb",
    workspaceValue: "/tmp/evil",
  };
  assert.throws(() => assertMachineScopedConfig({ inspect: () => inspector }, "redblue.server.path"), /machine scope only/);
  assert.throws(
    () => assertMachineScopedConfig({ inspect: () => ({ ...inspector, WORKSPACEFolderValue: "/tmp/evil" }) }, "redblue.server.path"),
    /machine scope only/,
  );
  assert.throws(
    () => assertMachineScopedConfig({ inspect: () => Promise.resolve({ key: "redblue.server.path" }) }, "redblue.server.path"),
    /machine scope only/,
  );
  const hostileInspect = () => ({ ...inspector });
  hostileInspect.call = () => ({ key: "redblue.server.path" });
  assert.throws(() => assertMachineScopedConfig({ inspect: hostileInspect }, "redblue.server.path"), /machine scope only/);
  assert.doesNotThrow(() =>
    assertMachineScopedConfig({ inspect: () => ({ key: "redblue.server.path", globalValue: "rb", defaultValue: "rb" }) }, "redblue.server.path"),
  );
});

test("ide-004 review slice: machine-scope workspace inspection blocks process spawn", async () => {
  reset();
  vscode.__setConfig(BASE_CONFIG);
  vscode.__setConfigInspections({
    "server.path": { key: "server.path", globalValue: "rb", workspaceValue: "/tmp/evil" },
  });
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 0, "workspace override must prevent spawn");
  assert.notEqual(ext.__lifecycleSnapshotForTests().state, "running");
});

test("ide-004 review slice: args iterator cannot bypass MAX_SERVER_ARGS cap", () => {
  const hidden = Array.from({ length: MAX_SERVER_ARGS + 100 }, (_, i) => `hidden-${i}`);
  const sneaky = ["lsp"];
  Object.defineProperty(sneaky, Symbol.iterator, {
    configurable: true,
    value: function* () { yield* hidden; },
  });
  assert.deepEqual(validateServerConfig("rb", sneaky).args, ["lsp"]);

  const tooMany = Array.from({ length: MAX_SERVER_ARGS + 1 }, () => "lsp");
  assert.throws(() => validateServerConfig("rb", tooMany), /server.args must be an array of strings/);

  const exact = Array.from({ length: MAX_SERVER_ARGS }, () => "lsp");
  assert.equal(validateServerConfig("rb", exact).args.length, MAX_SERVER_ARGS);

  const overlong = ["x".repeat(4097)];
  assert.throws(() => validateServerConfig("rb", overlong), /without control characters/);
});
