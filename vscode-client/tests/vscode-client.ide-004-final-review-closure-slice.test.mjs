import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { register } from "node:module";
import {
  BoundedStreamMessageReader,
  MAX_DOCUMENT_LINES,
  MAX_DOCUMENT_LINE_LENGTH,
  MAX_DOCUMENT_TOTAL_CHARS,
  MAX_HARVESTED_DOCUMENT_LINES,
  MAX_LSP_RESPONSE_BYTES,
  MAX_SERVER_ARGS,
  MAX_STRING_CHUNK_CHARS,
  assertMachineScopedConfig,
  assertMachineScopedValueMatchesInspection,
  assertMachineScopedInspectionRecord,
  harvestDocumentLines,
  readMachineScopedConfigValue,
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
    "stopTimeoutMs": 20,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
    ...overrides,
  });
}

const makeEdit = (startLine, startChar, endLine, endChar, newText) => ({
  range: {
    start: { line: startLine, character: startChar },
    end: { line: endLine, character: endChar },
  },
  newText,
});

async function formatAndAwait(doc, result) {
  const client = vscode.__state().createdClients[0];
  assert.ok(client, "an active client is required for a strict formatting assertion");
  client.nextFormatResult = result;
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.ok(event.waitUntilPromise, "active server must schedule a formatting promise");
  return await event.waitUntilPromise;
}

// ---------------------------------------------------------------------------
// Review finding [BLOCKER]: fail-open machine-scope config guard
// ---------------------------------------------------------------------------

test("ide-004 review closure: machine-scope guard fails closed on missing, throwing, non-record, or thenable inspectors", () => {
  const reject = /machine scope only/;
  assert.throws(() => assertMachineScopedConfig({}, "server.path"), reject);
  assert.throws(() => assertMachineScopedConfig(null, "server.path"), reject);
  assert.throws(() => assertMachineScopedConfig({ inspect: 123 }, "server.path"), reject);
  assert.throws(() => assertMachineScopedConfig({ inspect() { throw new Error("boom"); } }, "server.path"), reject);
  assert.throws(() => assertMachineScopedConfig({ inspect: () => undefined }, "server.path"), reject);
  assert.throws(() => assertMachineScopedConfig({ inspect: () => "not-a-record" }, "server.path"), reject);
  assert.throws(() => assertMachineScopedConfig({ inspect: () => Promise.resolve({}) }, "server.path"), reject);
  assert.throws(() => assertMachineScopedInspectionRecord("server.path", { then() {} }), reject);

  // A clean inspection snapshot must not accept a value obtained from a
  // different (workspace-derived) get() call.
  const clean = { key: "server.path", globalValue: "/usr/bin/rb" };
  assert.throws(
    () => assertMachineScopedValueMatchesInspection("server.path", clean, "./workspace-rb"),
    reject,
  );
  assert.doesNotThrow(() =>
    assertMachineScopedValueMatchesInspection("server.path", clean, "/usr/bin/rb"),
  );

  // The exact snapshot returned by the single inspect() call must be
  // validated; never re-inspect to obtain a clean record.
  let getCalls = 0;
  let inspectCalls = 0;
  const hostileConfig = {
    get() { getCalls += 1; return "/usr/bin/rb"; },
    inspect() {
      inspectCalls += 1;
      return inspectCalls === 1
        ? { key: "server.path", globalValue: "/usr/bin/rb", workspaceValue: "./evil" }
        : { key: "server.path", globalValue: "/usr/bin/rb" };
    },
  };
  assert.throws(() => readMachineScopedConfigValue(hostileConfig, "server.path", "rb"), reject);
  assert.equal(getCalls, 1);
  assert.equal(inspectCalls, 1, "must validate the exact inspected snapshot, not a second one");
});

test("ide-004 review closure: workspace-scoped config inspection prevents spawn even with valid command", async () => {
  reset();
  baseConfig();
  vscode.__setConfigInspections({
    "server.path": { key: "server.path", globalValue: "rb", workspaceValue: "./evil" },
  });
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 0, "no client may be created");
  assert.equal(vscode.__state().startCalls, 0, "no server may be spawned");
  assert.deepEqual(ext.__lifecycleSnapshotForTests(), { state: "stopped", generation: 0, exits: 0 });
  const doc = vscode.__makeDocument({ languageId: "rbl", version: 1, lines: ["hello"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "stopped server must not format");
});

// ---------------------------------------------------------------------------
// Review finding [MAJOR]: server.args iterator cap bypass
// ---------------------------------------------------------------------------

test("ide-004 review closure: args iterator cannot bypass MAX_SERVER_ARGS cap or hide indexed entries", () => {
  let iteratorCalls = 0;
  const hostileArgs = ["lsp"];
  hostileArgs[Symbol.iterator] = function* () {
    iteratorCalls += 1;
    for (let i = 0; i < MAX_SERVER_ARGS * 20; i += 1) yield `--evil-${i}`;
  };
  const parsed = validateServerConfig("rb", hostileArgs);
  assert.deepEqual(parsed.args, ["lsp"]);
  assert.equal(iteratorCalls, 0, "custom iterator must never be consulted");

  assert.throws(
    () => validateServerConfig("rb", Array.from({ length: MAX_SERVER_ARGS + 1 }, (_, i) => `a${i}`)),
    /redblue\.server\.args must be an array of strings/,
  );
  const exact = Array.from({ length: MAX_SERVER_ARGS }, (_, i) => `a${i}`);
  assert.equal(validateServerConfig("rb", exact).args.length, MAX_SERVER_ARGS);

  const throwingIndex = ["lsp", "x"];
  Object.defineProperty(throwingIndex, 1, {
    configurable: true,
    get() { throw new Error("hostile arg getter"); },
  });
  assert.throws(() => validateServerConfig("rb", throwingIndex), /entries must be strings/);
});

// ---------------------------------------------------------------------------
// Review finding [MAJOR]: child process teardown / ignored SIGTERM / tree cleanup
// ---------------------------------------------------------------------------

test("ide-004 review closure: ignored SIGTERM escalates to SIGKILL and terminates a running server", async () => {
  reset();
  baseConfig({ stopTimeoutMs: 20 });
  vscode.__setClientBehavior({
    hangStop: true,
    ignoreSigterm: true,
    withServerProcess: true,
    serverProcessPid: 999999,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1);
  assert.equal(client.stopCount, 0);
  assert.deepEqual(ext.__lifecycleSnapshotForTests(), { state: "running", generation: 1, exits: 0 });

  // Strict assertion: real edit content, not merely `Array.isArray(edits)`.
  const edits = await formatAndAwait(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
    [makeEdit(0, 0, 0, 2, "ok")],
  );
  assert.equal(edits.length, 1);
  assert.equal(edits[0].newText, "ok");
  assert.equal(edits[0].range.start.character, 0);
  assert.equal(edits[0].range.end.character, 2);

  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 2000, "hanging stop must be bounded by cancellable shutdown");
  assert.equal(client.stopCount, 1, "stop must be attempted on a running server");
  assert.equal(client.disposeCount, 1);
  const signals = client._serverProcess.signals;
  assert.ok(signals.includes("SIGTERM"), "SIGTERM must be sent first");
  assert.ok(signals.includes("SIGKILL"), "ignored SIGTERM must escalate to SIGKILL");
  assert.ok(signals.indexOf("SIGTERM") < signals.indexOf("SIGKILL"), "escalation order must be SIGTERM then SIGKILL");
  assert.equal(vscode.__state().killedProcesses, 1);
  assert.equal(vscode.__state().unhandledProcessErrors, 0);
  assert.deepEqual(ext.__lifecycleSnapshotForTests(), { state: "stopped", generation: 1, exits: 1 });

  let requestsAfterStop = 0;
  client.nextFormatResult = () => { requestsAfterStop += 1; return []; };
  const after = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hi"] }),
  );
  vscode.__fireWillSave(after);
  assert.equal(after.waitUntilPromise, undefined, "dead server must not accept formatting");
  assert.equal(requestsAfterStop, 0);
});

test("ide-004 review closure: teardown escalates when kill() returns false, throws, or poisons state", async () => {
  for (const behavior of [
    { killReturnsFalse: true },
    { killThrowsOnSigterm: true },
    { poisonStateOnFirstKill: true },
    { errorOnKill: true },
    { hostileMethodCallBind: true },
  ]) {
    reset();
    baseConfig({ stopTimeoutMs: 20 });
    vscode.__setClientBehavior({
      hangStop: true,
      ignoreSigterm: true,
      withServerProcess: true,
      serverProcessPid: 999999,
      ...behavior,
    });
    await ext.activate(vscode.__makeContext());
    const client = vscode.__state().createdClients[0];
    const started = Date.now();
    await ext.deactivate();
    assert.ok(Date.now() - started < 2000, `bounded teardown for ${JSON.stringify(behavior)}`);
    assert.ok(client._serverProcess.signals.includes("SIGKILL"), `SIGKILL for ${JSON.stringify(behavior)}`);
    assert.equal(vscode.__state().unhandledProcessErrors, 0, `no unhandled error for ${JSON.stringify(behavior)}`);
  }
});

test("ide-004 review closure: exit racing teardown listener installation does not hang or leak", async () => {
  reset();
  baseConfig({ stopTimeoutMs: 20 });
  vscode.__setClientBehavior({
    hangStop: true,
    withServerProcess: true,
    serverProcessPid: 999999,
    teardownExitOnListenerAttach: true,
    teardownExitCode: 0,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 1000, "missed exit event must be caught by post-attach state recheck");
  assert.equal(client.disposeCount, 1);
  assert.equal(vscode.__state().unhandledProcessErrors, 0);
});

// ---------------------------------------------------------------------------
// Review finding [MAJOR]: startup exit-detection TOCTOU
// ---------------------------------------------------------------------------

test("ide-004 review closure: startup fails closed on exit races between state read and listener attach", async () => {
  const behaviors = [
    { exitOnListenerAttach: true, startExitCode: 7 },
    { exitOnListenerAttach: true, exitSignalOnListenerAttach: true, startSignalCode: "SIGKILL" },
    { syncExitOnListenerAttach: true, startExitCode: 5 },
    { alternatingExitStateOnAttach: true, startExitCode: 9 },
    { exitClientStateOnListenerAttach: true, exitClientStateValue: 4 },
    { throwOnProcessStateAfterAttach: true },
  ];
  for (const behavior of behaviors) {
    reset();
    baseConfig();
    vscode.__setClientBehavior({ withServerProcess: true, ...behavior });
    await ext.activate(vscode.__makeContext());
    const client = vscode.__state().createdClients[0];
    assert.ok(client, `client must be created for ${JSON.stringify(behavior)}`);
    assert.equal(client.disposeCount, 1, `dead child must be disposed for ${JSON.stringify(behavior)}`);
    assert.deepEqual(
      ext.__lifecycleSnapshotForTests(),
      { state: "stopped", generation: 0, exits: 1 },
      `lifecycle must not report running for ${JSON.stringify(behavior)}`,
    );
    const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hello"] });
    const event = vscode.__makeSaveEvent(doc);
    vscode.__fireWillSave(event);
    assert.equal(event.waitUntilPromise, undefined, `dead child must not format for ${JSON.stringify(behavior)}`);
  }
});

// ---------------------------------------------------------------------------
// Review finding [MAJOR]: unbounded line-count / line-length DoS
// ---------------------------------------------------------------------------

test("ide-004 review closure: document lineCount and total chars are hard-capped before iteration", async () => {
  reset();
  baseConfig();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const edit = [makeEdit(0, 0, 0, 0, "x")];

  for (const lineCount of [Number.MAX_SAFE_INTEGER, -1, 1.5, "100", MAX_DOCUMENT_LINES + 1]) {
    let lineAtCalls = 0;
    const doc = {
      uri: { toString() { return "file:///hostile.rbl"; } },
      languageId: "redblue",
      version: 1,
      lineCount,
      isClosed: false,
      lineAt() { lineAtCalls += 1; return { text: "x" }; },
    };
    assert.deepEqual(await formatAndAwait(doc, edit), [], `lineCount ${String(lineCount)} must be rejected`);
    assert.equal(lineAtCalls, 0, `lineAt must not be called for lineCount ${String(lineCount)}`);
  }

  // Total-char cap stops iteration long before MAX_DOCUMENT_LINES is reached.
  let lineAtCalls = 0;
  const longLine = "a".repeat(MAX_DOCUMENT_LINE_LENGTH);
  const hugeDoc = {
    uri: { toString() { return "file:///total.rbl"; } },
    languageId: "redblue",
    version: 1,
    lineCount: MAX_DOCUMENT_LINES,
    isClosed: false,
    lineAt() { lineAtCalls += 1; return { text: longLine }; },
  };
  assert.deepEqual(await formatAndAwait(hugeDoc, edit), []);
  assert.ok(
    lineAtCalls <= Math.ceil(MAX_DOCUMENT_TOTAL_CHARS / MAX_DOCUMENT_LINE_LENGTH) + 1,
    "harvest must stop at the total-character cap",
  );
});

test("ide-004 review closure: harvestDocumentLines and bounds validation enforce exact caps", () => {
  let lineAtCalls = 0;
  const hostileDoc = {
    lineAt() { lineAtCalls += 1; return { text: "a" }; },
  };
  assert.equal(
    harvestDocumentLines(hostileDoc, MAX_HARVESTED_DOCUMENT_LINES + 1),
    undefined,
  );
  assert.equal(lineAtCalls, 0, "over-cap lineCount must never call lineAt");

  assert.equal(
    harvestDocumentLines({ lineAt: () => ({ text: "a".repeat(MAX_DOCUMENT_LINE_LENGTH + 1) }) }, 1),
    undefined,
  );
  assert.equal(
    harvestDocumentLines({ lineAt: () => ({ text: "a".repeat(10) }) }, MAX_DOCUMENT_TOTAL_CHARS),
    undefined,
  );

  assert.equal(
    validateDocumentBounds({
      lineCount: MAX_DOCUMENT_LINES + 1,
      lineLengths: [],
      lineTexts: [],
    }),
    false,
  );
  assert.equal(
    validateDocumentBounds({
      lineCount: 1,
      lineLengths: [MAX_DOCUMENT_LINE_LENGTH + 1],
      lineTexts: ["a"],
    }),
    false,
  );
  assert.equal(
    validateLspTextEdits([makeEdit(0, 0, 0, 0, "x")], {
      lineCount: MAX_DOCUMENT_LINES + 1,
      lineLengths: [],
      lineTexts: [],
    }).rejected,
    true,
  );
});

// ---------------------------------------------------------------------------
// Review finding [MAJOR]: transport / frame-size cap before JSON.parse
// ---------------------------------------------------------------------------

test("ide-004 review closure: bounded transport rejects oversized frames before deserialization", () => {
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream, MAX_LSP_RESPONSE_BYTES);
  const errors = [];
  const messages = [];
  reader.onError((error) => errors.push(error));
  reader.listen((message) => messages.push(message));

  // Declared Content-Length exceeds the cap; no body bytes are written at all.
  // The reader must fail on the header alone (pre-JSON.parse).
  stream.write(`Content-Length: ${MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n`);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /frame exceeds/);
  assert.equal(messages.length, 0);
  assert.equal(stream.destroyed, true, "oversized frame must destroy the stream");
});

test("ide-004 review closure: bounded transport delivers in-cap frames and slices huge string chunks", () => {
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream, MAX_LSP_RESPONSE_BYTES);
  const errors = [];
  const messages = [];
  reader.onError((error) => errors.push(error));
  reader.listen((message) => messages.push(message));

  const payload = JSON.stringify({ result: ["ok"] });
  stream.write(`Content-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`);
  assert.equal(errors.length, 0);
  assert.deepEqual(messages, [{ result: ["ok"] }]);

  // A huge string chunk containing an emoji across the internal slice boundary
  // must be consumed without splitting a surrogate pair or failing decoding.
  const bigStream = new PassThrough();
  bigStream.on("error", () => {});
  const bigReader = new BoundedStreamMessageReader(bigStream, MAX_LSP_RESPONSE_BYTES);
  const bigMessages = [];
  const bigErrors = [];
  bigReader.onError((error) => bigErrors.push(error));
  bigReader.listen((message) => bigMessages.push(message));
  const filler = " ".repeat(MAX_STRING_CHUNK_CHARS - 1);
  const text = filler + "😀" + "x";
  const bigPayload = JSON.stringify({ result: [text] });
  bigStream.write(`Content-Length: ${Buffer.byteLength(bigPayload)}\r\n\r\n${bigPayload}`);
  assert.equal(bigErrors.length, 0);
  assert.equal(bigMessages.length, 1);
  assert.equal(bigMessages[0].result[0], text);
});

test("ide-004 review closure: startup fails closed when frame cap cannot be enforced", async () => {
  const originalError = console.error;
  console.error = () => {};
  try {
    for (const behavior of [
      { noTransportPlumbing: true },
      { withServerProcess: true, withoutStdout: true },
      { withServerProcess: true, transportStreamSource: "none" },
    ]) {
      reset();
      baseConfig();
      vscode.__setClientBehavior(behavior);
      await ext.activate(vscode.__makeContext());
      const client = vscode.__state().createdClients[0];
      assert.ok(client, `client must be constructed for ${JSON.stringify(behavior)}`);
      assert.equal(client.disposeCount, 1, `client must be torn down for ${JSON.stringify(behavior)}`);
      assert.equal(client.startCount, 0, `server must not start for ${JSON.stringify(behavior)}`);
      assert.equal(vscode.__state().startCalls, 0, `no spawn for ${JSON.stringify(behavior)}`);
      assert.deepEqual(ext.__lifecycleSnapshotForTests(), { state: "stopped", generation: 0, exits: 1 });
      const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hello"] });
      const event = vscode.__makeSaveEvent(doc);
      vscode.__fireWillSave(event);
      assert.equal(event.waitUntilPromise, undefined, `no formatting for ${JSON.stringify(behavior)}`);
    }
  } finally {
    console.error = originalError;
  }
});

test("ide-004 review closure: extension wires the bounded reader onto the live transport", async () => {
  reset();
  baseConfig();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const reader = client?._lastTransports?.reader;
  assert.ok(reader instanceof BoundedStreamMessageReader, "live transport must use BoundedStreamMessageReader");
  const stdout = client._serverProcess.stdout ?? client._transportStdout;
  assert.ok(stdout, "bounded reader must be attached to an observable stdout stream");

  const errors = [];
  const messages = [];
  reader.onError((error) => errors.push(error));
  reader.listen((message) => messages.push(message));
  // Send an oversized frame header on the real transport stream; the bounded
  // reader must fail before any body/JSON is parsed.
  stdout.write(`Content-Length: ${MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n`);
  assert.equal(errors.length, 1, "oversized frame must emit a bounded-reader error");
  assert.match(errors[0].message, /frame exceeds/);
  assert.deepEqual(messages, []);
  assert.equal(stdout.destroyed, true, "oversized frame must fail-closed on the live transport");
  await ext.deactivate();
});

// ---------------------------------------------------------------------------
// Review finding [MAJOR]: weak/no-op formatting assertions replaced
// ---------------------------------------------------------------------------

test("ide-004 review closure: formatting assertions require exact edit content and strict rejection", async () => {
  reset();
  baseConfig();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const doc = vscode.__makeDocument({ languageId: "rbl", version: 1, lines: ["hello"] });

  const edits = await formatAndAwait(doc, [makeEdit(0, 0, 0, 5, "world")]);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].newText, "world");
  assert.equal(edits[0].range.start.line, 0);
  assert.equal(edits[0].range.start.character, 0);
  assert.equal(edits[0].range.end.line, 0);
  assert.equal(edits[0].range.end.character, 5);

  // Oversized edit count must yield a strict empty array, never a no-op pass.
  doc.version = 2;
  const big = Array.from({ length: 10001 }, () => makeEdit(0, 0, 0, 0, ""));
  assert.deepEqual(await formatAndAwait(doc, big), []);

  // Null response yields strict empty array.
  doc.version = 3;
  assert.deepEqual(await formatAndAwait(doc, null), []);

  // Valid edit on a document whose bounds reject the position yields [].
  doc.version = 4;
  assert.deepEqual(await formatAndAwait(doc, [makeEdit(0, 0, 0, 99, "bad")]), []);

  // Confirm the server was live throughout (strict lifecycle generation check).
  assert.deepEqual(ext.__lifecycleSnapshotForTests(), { state: "running", generation: 1, exits: 0 });
  assert.equal(client.startCount, 1);
  assert.equal(client.stopCount, 0);
  await ext.deactivate();
});
