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
  MAX_DOCUMENT_LINE_LENGTH,
  MAX_DOCUMENT_TOTAL_CHARS,
  MAX_LSP_MESSAGE_HEADER_BYTES,
  MAX_LSP_RESPONSE_BYTES,
  MAX_SERVER_ARGS,
  harvestDocumentLines,
  validateDocumentBounds,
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

async function activateWith(behavior = {}, config = BASE_CONFIG, inspections) {
  reset();
  vscode.__setConfig({ ...BASE_CONFIG, ...config });
  vscode.__setClientBehavior(behavior);
  if (inspections) vscode.__setConfigInspections(inspections);
  const context = vscode.__makeContext();
  await ext.activate(context);
  return context;
}

function saveWithEdits(client, edits, docOverrides = {}) {
  const doc = vscode.__makeDocument({
    languageId: "redblue",
    version: 1,
    lines: ["hello"],
    ...docOverrides,
  });
  client.nextFormatResult = edits;
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  return event.waitUntilPromise;
}

// 1. Fail-open machine-scope config must never spawn a server.
test("review-slice: machine-scope inspect failures and workspace overrides fail closed for every spawn key", async () => {
  const keys = [
    "server.path",
    "server.args",
    "server.startTimeoutMs",
    "server.stopTimeoutMs",
    "startTimeoutMs",
    "stopTimeoutMs",
  ];
  const hostileInspections = [
    undefined,
    { then() {} },
    // Inspection record that hides a workspace override behind a clean get().
    { workspaceValue: "/tmp/evil", globalValue: "rb" },
    // Accessor-based workspace scope fails closed even if currently undefined.
    Object.defineProperty({ globalValue: "rb" }, "workspaceValue", { get() { return undefined; } }),
  ];
  for (const key of keys) {
    for (const inspection of hostileInspections) {
      await activateWith({}, {}, { [key]: inspection });
      assert.equal(
        vscode.__state().createdClients.length,
        0,
        `must not spawn when inspect(${key}) is hostile: ${String(inspection)}`,
      );
      assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");
    }
  }
  // A defined legacy value without an inspection record cannot be proven machine scoped.
  await activateWith({}, { startTimeoutMs: 5000 }, { startTimeoutMs: undefined });
  assert.equal(vscode.__state().createdClients.length, 0);
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");
});

// 2. Custom args iterators must not bypass MAX_SERVER_ARGS or replace indexed entries.
test("review-slice: hostile args Symbol.iterator cannot bypass indexed args snapshot or cap", async () => {
  const args = ["lsp", "--safe"];
  let iteratorCalls = 0;
  args[Symbol.iterator] = function* () {
    iteratorCalls += 1;
    for (let i = 0; i < MAX_SERVER_ARGS + 500; i += 1) yield "--injected";
  };
  const validated = validateServerConfig("rb", args);
  assert.deepEqual(validated.args, ["lsp", "--safe"]);
  assert.equal(iteratorCalls, 0, "must not consume a hostile iterator");

  await activateWith({}, { "server.args": args });
  const client = vscode.__state().createdClients[0];
  assert.ok(client, "indexed machine-scoped args must still start the server");
  assert.deepEqual(client.serverOptions.args, ["lsp", "--safe"]);
  assert.equal(iteratorCalls, 0, "spawn config must not consume the hostile iterator");

  // Oversized declared length is rejected before any element read.
  const huge = { length: MAX_SERVER_ARGS + 1, 0: "lsp" };
  assert.throws(() => validateServerConfig("rb", huge), /server\.args/);
});

// 3. Hanging stop on a running server must escalate SIGTERM -> SIGKILL and clear formatting.
test("review-slice: running server with hung stop and ignored SIGTERM is SIGKILL-escalated on deactivate", async () => {
  await activateWith({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1, "server must be running before stop fallback is tested");
  assert.equal(client.stopCount, 0);

  const edits = await saveWithEdits(client, [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "world" },
  ]);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].newText, "world");

  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 1000, "deactivate must not wait for a hung stop");
  assert.equal(client.stopCount, 1, "client.stop() must be attempted exactly once");
  assert.equal(client.disposeCount, 1);
  assert.ok(client._serverProcess.signals.includes("SIGTERM"), "SIGTERM must be sent");
  assert.ok(client._serverProcess.signals.includes("SIGKILL"), "SIGKILL escalation is required");
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");

  const after = await saveWithEdits(client, [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "stale" },
  ]);
  assert.equal(after, undefined, "finalized server must not service formatting requests");
});

// 4. Restart over a SIGTERM-ignoring child must kill the old tree and start a fresh server.
test("review-slice: second activation tears down hung old server and starts a clean replacement", async () => {
  const context = await activateWith({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  const first = vscode.__state().createdClients[0];
  assert.equal(first.startCount, 1);

  await ext.activate(context);
  assert.equal(vscode.__state().createdClients.length, 2);
  const second = vscode.__state().createdClients[1];
  assert.equal(first.disposeCount, 1);
  assert.ok(first._serverProcess.signals.includes("SIGTERM"));
  assert.ok(first._serverProcess.signals.includes("SIGKILL"));
  assert.equal(second.startCount, 1);
  assert.equal(second.stopCount, 0);
  assert.equal(second.disposeCount, 0);

  const edits = await saveWithEdits(second, [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "fresh" },
  ]);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].newText, "fresh");
  await ext.deactivate();
});

// 5. Startup exit-detection TOCTOU: attach listeners before re-reading process/client state.
test("review-slice: startup exit races across listener attachment fail closed", async () => {
  const races = [
    { withServerProcess: true, exitOnListenerAttach: true, startExitCode: 9 },
    { withServerProcess: true, syncExitOnListenerAttach: true, startExitCode: 8 },
    { withServerProcess: true, alternatingExitStateOnAttach: true, startExitCode: 7 },
    { withServerProcess: true, throwOnProcessStateAfterAttach: true },
    { withServerProcess: true, exitClientStateOnListenerAttach: true, exitClientStateValue: 4 },
    {
      withServerProcess: true,
      mutateStateOnEventAttach: "error",
      mutateKind: "clientState",
      mutateClientStateValue: 1,
    },
  ];
  for (const behavior of races) {
    await activateWith(behavior);
    const client = vscode.__state().createdClients[0];
    assert.ok(client, `client must be created for race ${JSON.stringify(behavior)}`);
    assert.equal(client.disposeCount, 1, `raced client must be disposed: ${JSON.stringify(behavior)}`);
    assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");
    const edits = await saveWithEdits(client, [
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "x" },
    ]);
    assert.equal(edits, undefined, "dead server must not be marked running");
  }
});

// 6. Hostile document bounds must be capped before any iteration/allocation.
test("review-slice: lineCount and total-character caps bound harvesting and validation", async () => {
  await activateWith();
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  const edit = [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "x" }];

  for (const lineCount of [Number.MAX_SAFE_INTEGER, MAX_DOCUMENT_LINES + 1, -1, 1.5, "10"]) {
    let lineAtCalls = 0;
    const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["ok"] });
    doc.lineCount = lineCount;
    doc.lineAt = () => { lineAtCalls += 1; return { text: "x" }; };
    client.nextFormatResult = edit;
    const event = vscode.__makeSaveEvent(doc);
    vscode.__fireWillSave(event);
    assert.deepEqual(await event.waitUntilPromise, [], `lineCount ${String(lineCount)} must yield strict []`);
    assert.equal(lineAtCalls, 0, `must not iterate hostile lineCount ${String(lineCount)}`);
  }

  // Within the line-count cap, total characters must still terminate the walk.
  let calls = 0;
  const longLine = "a".repeat(MAX_DOCUMENT_LINE_LENGTH);
  const totalLines = Math.ceil(MAX_DOCUMENT_TOTAL_CHARS / MAX_DOCUMENT_LINE_LENGTH) + 2;
  const doc = {
    uri: { toString() { return "file:///bounded.rbl"; } },
    languageId: "redblue",
    version: 1,
    lineCount: totalLines,
    isClosed: false,
    lineAt() { calls += 1; return { text: longLine }; },
  };
  const bounds = harvestDocumentLines(doc, doc.lineCount);
  assert.equal(bounds, undefined, "harvest must fail closed above total character cap");
  assert.ok(calls <= MAX_DOCUMENT_TOTAL_CHARS / MAX_DOCUMENT_LINE_LENGTH + 1, "harvest must stop at cap");
  assert.equal(
    validateDocumentBounds({ lineCount: MAX_DOCUMENT_LINES + 1, lineLengths: [], lineTexts: [] }),
    false,
  );
  await ext.deactivate();
});

// 7. Oversized responses must be bounded pre-deserialization at the transport frame layer.
test("review-slice: BoundedStreamMessageReader rejects oversized frames before JSON.parse", async () => {
  let parsedCalls = 0;
  const readable = new PassThrough();
  const reader = new BoundedStreamMessageReader(readable, MAX_LSP_RESPONSE_BYTES, "utf8");
  const errors = [];
  const messages = [];
  reader.onError((error) => errors.push(error));
  reader.listen((message) => { parsedCalls += 1; messages.push(message); });

  const oversized = MAX_LSP_RESPONSE_BYTES + 1;
  readable.write(Buffer.from(`Content-Length: ${oversized}\r\n\r\n`, "utf8"));
  readable.write(Buffer.alloc(1024, 0x20));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(parsedCalls, 0);
  assert.deepEqual(messages, []);
  assert.ok(errors.length >= 1, "oversized declared frame must fail the reader");
  assert.match(String(errors[0]), /exceeds/);
  reader.dispose();
  readable.destroy();

  // Header cap must also reject before parsing body bytes.
  const stream = new PassThrough();
  const strict = new BoundedStreamMessageReader(stream, MAX_LSP_RESPONSE_BYTES, "utf8");
  const strictErrors = [];
  strict.onError((error) => strictErrors.push(error));
  strict.listen(() => assert.fail("no message may be emitted for oversized header"));
  stream.write(Buffer.from("X-Pad: " + "a".repeat(MAX_LSP_MESSAGE_HEADER_BYTES + 64) + "\r\n\r\n", "utf8"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(strictErrors.length >= 1, "oversized header must fail closed");
  strict.dispose();
  stream.destroy();
});

// 8. Transport cap enforcement is fail-closed when stdout cannot be observed.
test("review-slice: missing stdout or immutable transport fails closed and disposes client", async () => {
  for (const behavior of [
    { withoutStdout: true },
    { immutableTransports: true },
    { transportStreamSource: "none" },
    { nullTransports: true },
  ]) {
    await activateWith(behavior);
    const client = vscode.__state().createdClients[0];
    assert.ok(client, `client created for ${JSON.stringify(behavior)}`);
    assert.equal(client.disposeCount, 1, `must dispose client when cap cannot be enforced: ${JSON.stringify(behavior)}`);
    assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");
    const edits = await saveWithEdits(client, [
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "x" },
    ]);
    assert.equal(edits, undefined);
  }
});

// 9. Strong formatting assertions: exact edits on valid payload, strict [] on rejection.
test("review-slice: formatting assertions verify concrete edit content and strict rejection", async () => {
  await activateWith();
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hello"] });
  const valid = [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "world" }];
  client.nextFormatResult = valid;
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  const edits = await event.waitUntilPromise;
  assert.ok(Array.isArray(edits));
  assert.equal(edits.length, 1);
  assert.equal(edits[0].newText, "world");
  assert.equal(edits[0].range.start.line, 0);
  assert.equal(edits[0].range.start.character, 0);
  assert.equal(edits[0].range.end.character, 5);

  // Malformed responses must yield a strict empty array (never undefined/no-op pass).
  doc.version = 2;
  client.nextFormatResult = {
    length: 10001,
    0: { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "bad" },
  };
  const malformed = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(malformed);
  assert.deepEqual(await malformed.waitUntilPromise, []);
  await ext.deactivate();
});
