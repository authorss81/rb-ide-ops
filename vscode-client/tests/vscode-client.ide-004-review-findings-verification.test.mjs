import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import {
  BoundedStreamMessageReader,
  MAX_DOCUMENT_LINES,
  MAX_LSP_RESPONSE_BYTES,
  MAX_SERVER_ARGS,
  MAX_STOP_TIMEOUT_MS,
  harvestDocumentLines,
  validateDocumentBounds,
  validateLspTextEdits,
  validateServerConfig,
} from "../src/logic.ts";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");

function reset() {
  vscode.__reset();
  ext.__resetForTests();
}

function baseConfig(overrides = {}) {
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
    ...overrides,
  });
}

function makeDoc(lines = ["hi"], overrides = {}) {
  return {
    uri: { toString() { return "file:///review-verification.rbl"; } },
    languageId: "redblue",
    version: 1,
    isClosed: false,
    lineCount: lines.length,
    lineAt(i) { return { text: lines[i] }; },
    ...overrides,
  };
}

const exactEdit = [
  {
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
    newText: "formatted!",
  },
];

function fireFormat(doc, result = exactEdit) {
  const client = vscode.__state().createdClients[0];
  assert.ok(client, "an active client must exist to exercise formatting");
  client.nextFormatResult = result;
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  return event.waitUntilPromise;
}

async function activateQuietly(context = vscode.__makeContext()) {
  const original = console.error;
  console.error = () => {};
  try {
    await ext.activate(context);
  } finally {
    console.error = original;
  }
}

// ---------------------------------------------------------------------------
// 1. Disposal racing activation must never leave a running child behind.
// ---------------------------------------------------------------------------

test("review verification: deactivate during activate keeps the extension disposed and spawns no post-disposal server", async () => {
  reset();
  baseConfig();
  const context = vscode.__makeContext();
  await activateQuietly(context);
  assert.equal(vscode.__state().createdClients.length, 1);
  assert.equal(vscode.__state().createdClients[0].startCount, 1);

  const activation = activateQuietly(context);
  await Promise.resolve();
  await ext.deactivate();
  await activation;

  const clients = vscode.__state().createdClients;
  assert.equal(clients.length, 1, "activation must not spawn a replacement after deactivate");
  assert.equal(clients[0].startCount, 1);
  assert.equal(clients[0].stopCount, 1);
  assert.equal(clients[0].disposeCount, 1);
  assert.ok(clients[0]._serverProcess.signals.includes("SIGTERM"));
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");
  const after = vscode.__makeSaveEvent(makeDoc(["hi"], { version: 2 }));
  vscode.__fireWillSave(after);
  assert.equal(after.waitUntilPromise, undefined, "post-disposal save must not format");
});

test("review verification: subscription dispose during activate cancels pending start and prevents a new child", async () => {
  reset();
  baseConfig();
  const context = vscode.__makeContext();
  await activateQuietly(context);
  assert.equal(vscode.__state().createdClients.length, 1);

  const activation = activateQuietly(context);
  await Promise.resolve();
  for (const subscription of [...context.subscriptions]) {
    subscription.dispose();
  }
  await activation;
  await ext.deactivate();

  const clients = vscode.__state().createdClients;
  assert.equal(clients.length, 1, "subscription disposal must prevent any new server spawn");
  assert.equal(clients[0].stopCount, 1);
  assert.equal(clients[0].disposeCount, 1);
});

// ---------------------------------------------------------------------------
// 2. Fail-closed machine-scope config and args iterator cap.
// ---------------------------------------------------------------------------

test("review verification: missing, throwing, and non-record inspectors fail closed for machine-scoped keys", async () => {
  const hostileInspections = [
    { "server.path": undefined },
    { "server.path": 42 },
    { "server.path": Promise.resolve({ globalValue: "rb" }) },
    { "server.path": null },
    { "server.path": { get workspaceValue() { throw new Error("hostile scope"); } } },
    { "server.path": { globalValue: "rb", workspaceValue: "/tmp/evil" } },
    { "server.args": { globalValue: ["lsp"], workspaceFolderLanguageValue: ["--evil"] } },
    { "server.startTimeoutMs": { globalValue: 100, workspaceValue: 1 } },
    { "server.stopTimeoutMs": { globalValue: 100, workspaceFolderValue: 1 } },
    { startTimeoutMs: { globalValue: 100, workspaceValue: 1 } },
    { stopTimeoutMs: { globalValue: 100, workspaceFolderValue: 1 } },
  ];
  for (const inspections of hostileInspections) {
    reset();
    baseConfig();
    vscode.__setConfigInspections(inspections);
    await activateQuietly();
    assert.equal(vscode.__state().createdClients.length, 0, `must not spawn for ${JSON.stringify(Object.keys(inspections))}`);
    assert.equal(vscode.__state().startCalls, 0);
    assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");
    await ext.deactivate();
  }
});

test("review verification: server.args custom iterator and oversized indexed length cannot bypass the hard cap", () => {
  const iteratorArgs = ["lsp"];
  iteratorArgs[Symbol.iterator] = function* () {
    for (let i = 0; i < MAX_SERVER_ARGS + 50; i += 1) yield `--injected-${i}`;
  };
  assert.deepEqual(validateServerConfig("rb", iteratorArgs).args, ["lsp"]);
  assert.throws(
    () => validateServerConfig("rb", Array.from({ length: MAX_SERVER_ARGS + 1 }, () => "lsp")),
    /server\.args/,
  );
  assert.equal(validateServerConfig("rb", Array.from({ length: MAX_SERVER_ARGS }, (_, i) => `arg-${i}`)).args.length, MAX_SERVER_ARGS);
});

// ---------------------------------------------------------------------------
// 3. Cancellable bounded shutdown with SIGKILL escalation and process-tree cleanup.
// ---------------------------------------------------------------------------

test("review verification: running server with 30s hanging stop and ignored SIGTERM is cancelled and SIGKILLed immediately", async () => {
  reset();
  baseConfig({ "server.stopTimeoutMs": MAX_STOP_TIMEOUT_MS });
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  await activateQuietly();
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1, "server must be running before stop fallback is exercised");
  assert.equal(client.stopCount, 0);

  // Strict assertion: exact edits from the live server, not a weak isArray/no-op check.
  const beforeEdits = await fireFormat(makeDoc(["hi"]));
  assert.equal(beforeEdits.length, 1);
  assert.equal(beforeEdits[0].newText, "formatted!");
  assert.deepEqual(
    { start: [beforeEdits[0].range.start.line, beforeEdits[0].range.start.character], end: [beforeEdits[0].range.end.line, beforeEdits[0].range.end.character] },
    { start: [0, 0], end: [0, 2] },
  );

  const started = Date.now();
  await ext.deactivate();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 2000, `30s hanging stop must be cancelled promptly (took ${elapsed}ms)`);
  assert.equal(client.stopCount, 1, "stop() must be attempted on the live server");
  assert.equal(client.disposeCount, 1);
  const signals = client._serverProcess.signals;
  assert.ok(signals.includes("SIGTERM"), "SIGTERM must be attempted first");
  assert.ok(signals.includes("SIGKILL"), "ignored SIGTERM must escalate to SIGKILL");
  assert.ok(signals.indexOf("SIGTERM") < signals.indexOf("SIGKILL"));
  assert.equal(vscode.__state().killedProcesses, 1);
  assert.equal(vscode.__state().unhandledProcessErrors, 0);
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");

  const after = vscode.__makeSaveEvent(makeDoc(["hi"], { version: 2 }));
  vscode.__fireWillSave(after);
  assert.equal(after.waitUntilPromise, undefined, "dead server must never format");
});

// ---------------------------------------------------------------------------
// 4. Startup exit-detection TOCTOU.
// ---------------------------------------------------------------------------

for (const [label, behavior, expectedStarts] of [
  ["exit raced during once('exit') registration", { withServerProcess: true, exitOnListenerAttach: true, startExitCode: 9 }, 0],
  ["exit emitted synchronously while attaching hooks", { withServerProcess: true, syncExitOnListenerAttach: true, startExitCode: 5 }, 0],
  ["process state alternates hostile values during post-start attach", { withServerProcess: true, alternatingExitStateOnAttach: true, startExitCode: 11 }, 1],
  ["process state becomes unreadable during attach", { withServerProcess: true, throwOnProcessStateAfterAttach: true }, 0],
]) {
  test(`review verification: startup fails closed when ${label}`, async () => {
    reset();
    baseConfig();
    vscode.__setClientBehavior(behavior);
    await activateQuietly();
    const client = vscode.__state().createdClients[0];
    assert.ok(client);
    assert.equal(client.startCount, expectedStarts, "post-attach state recheck must fail closed before marking the server running");
    assert.equal(client.disposeCount, 1, "exited/unobservable child must be torn down");
    assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");
    const event = vscode.__makeSaveEvent(makeDoc(["hi"]));
    vscode.__fireWillSave(event);
    assert.equal(event.waitUntilPromise, undefined, "dead child must not be marked running");
    await ext.deactivate();
  });
}

// ---------------------------------------------------------------------------
// 5. Hard caps on untrusted document line counts and lengths.
// ---------------------------------------------------------------------------

test("review verification: hostile document lineCount and per-line/total char bounds are enforced before iteration", async () => {
  assert.equal(harvestDocumentLines(makeDoc(), Number.MAX_SAFE_INTEGER), undefined);
  assert.equal(harvestDocumentLines(makeDoc(), MAX_DOCUMENT_LINES + 1), undefined);
  assert.equal(harvestDocumentLines(makeDoc(), -1), undefined);
  assert.equal(validateDocumentBounds({ lineCount: Number.MAX_SAFE_INTEGER, lineLengths: [], lineTexts: [] }), false);
  assert.equal(
    validateDocumentBounds({
      lineCount: 2,
      lineLengths: [1000001, 0],
      lineTexts: ["a".repeat(1000001), ""],
    }),
    false,
  );

  reset();
  baseConfig();
  await activateQuietly();
  let lineAtCalls = 0;
  const doc = makeDoc(["hi"], {
    lineCount: Number.MAX_SAFE_INTEGER,
    lineAt() { lineAtCalls += 1; return { text: "x" }; },
  });
  const edits = await fireFormat(doc);
  assert.deepEqual(edits, [], "oversized lineCount yields no edits");
  assert.equal(lineAtCalls, 0, "must not iterate an unbounded lineCount");
  await ext.deactivate();
});

test("review verification: formatting response strict edit assertions reject malformed payloads and apply exact valid edits", async () => {
  reset();
  baseConfig();
  await activateQuietly();
  const valid = await fireFormat(makeDoc(["hello"]), exactEdit);
  assert.equal(valid.length, 1);
  assert.equal(valid[0].newText, "formatted!");
  assert.equal(valid[0].range.start.line, 0);
  assert.equal(valid[0].range.start.character, 0);
  assert.equal(valid[0].range.end.line, 0);
  assert.equal(valid[0].range.end.character, 2);

  assert.equal(validateLspTextEdits({ not: "an array" }, { lineCount: 1, lineLengths: [5], lineTexts: ["hello"] }).rejected, true);
  assert.deepEqual(
    await fireFormat(makeDoc(["hello"], { version: 2 }), { length: 10001, 0: exactEdit[0] }),
    [],
    "oversized response shape must yield exactly []",
  );
  assert.deepEqual(
    await fireFormat(makeDoc(["hello"], { version: 3 }), [
      { range: { start: { line: 0, character: 4 }, end: { line: 0, character: 1 } }, newText: "bad" },
    ]),
    [],
    "reversed range must yield exactly []",
  );
  await ext.deactivate();
});

// ---------------------------------------------------------------------------
// 6. Pre-deserialization transport frame-size limit.
// ---------------------------------------------------------------------------

test("review verification: bounded LSP reader rejects oversized Content-Length before buffering a body", () => {
  let onData;
  let fired = false;
  const readable = {
    on(event, listener) {
      if (event === "data") onData = listener;
      return this;
    },
    removeListener() { return this; },
    destroy() {},
  };
  const reader = new BoundedStreamMessageReader(readable, MAX_LSP_RESPONSE_BYTES, "utf8");
  const errors = [];
  reader.onError((error) => errors.push(error));
  reader.listen(() => { fired = true; });
  assert.ok(typeof onData === "function");
  // Announce a body one byte over the hard limit; no body bytes are ever sent.
  onData(`Content-Length: ${MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n`);
  assert.equal(fired, false);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /exceeds/);
  reader.dispose();
});

test("review verification: startup fails closed when the bounded transport cannot be enforced", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({ noTransportPlumbing: true });
  await activateQuietly();
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 0, "server must never start with an unbounded reader");
  assert.equal(client.disposeCount, 1);
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");
  const event = vscode.__makeSaveEvent(makeDoc(["hi"]));
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
  await ext.deactivate();
});
