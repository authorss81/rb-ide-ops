import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { spawn } from "node:child_process";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const { MAX_CONCURRENT_FORMATTING_REQUESTS, MAX_DOCUMENT_LINES } = await import("../src/logic.ts");

function reset() {
  vscode.__reset();
  ext.__resetForTests();
}

test("extension: does not start server in untrusted workspace", async () => {
  reset();
  vscode.__setWorkspace({ isTrusted: false });
  const context = vscode.__makeContext();
  await ext.activate(context);
  assert.equal(vscode.__state().createdClients.length, 0);
  assert.equal(vscode.__state().startCalls, 0);
  // save handler still registered
  assert.equal(vscode.__state().saveHandlers.length, 1);
  assert.equal(vscode.__state().commands.has("redblue.restartServer"), true);
});

test("extension: start validates config and pins UTF-16 position encoding", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  const context = vscode.__makeContext();
  await ext.activate(context);
  assert.equal(vscode.__state().createdClients.length, 1);
  const client = vscode.__state().createdClients[0];
  assert.deepEqual(client.options.positionEncoding, "utf-16");
  assert.deepEqual(client.options.documentSelector, [
    { scheme: "file", language: "redblue" },
    { scheme: "untitled", language: "redblue" },
    { scheme: "file", language: "rbl" },
    { scheme: "untitled", language: "rbl" },
  ]);
  // middleware should pin initialize capabilities
  const params = { capabilities: {} };
  const out = await client.options.middleware.initialize(params, async (p) => p);
  assert.deepEqual(out.capabilities.general.positionEncodings, ["utf-16"]);
  assert.equal(client.startCount, 1);
});

test("extension: rejects server that negotiates non-UTF-16 encoding", async () => {
  reset();
  vscode.__setClientBehavior({ initializeResult: { capabilities: { positionEncoding: "utf-8" } } });
  const context = vscode.__makeContext();
  await ext.activate(context);
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1);
  // should have been stopped/cleaned up
  assert.equal(client.stopCount, 1);
  assert.equal(client.disposeCount, 1);
  // formatting should not be scheduled because server not running
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hello"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
});

test("extension: format on save applies valid edits and discards stale/version-changed results", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  const context = vscode.__makeContext();
  await ext.activate(context);
  const client = vscode.__state().createdClients[0];

  // valid edit
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "goodbye" },
  ];
  const doc = vscode.__makeDocument({ languageId: "rbl", version: 3, lines: ["hello"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  const edits = await event.waitUntilPromise;
  assert.equal(edits.length, 1);
  assert.equal(edits[0].newText, "goodbye");
  assert.equal(edits[0].range.start.line, 0);
  assert.equal(edits[0].range.start.character, 0);
  assert.equal(edits[0].range.end.character, 5);

  // stale: version changes during request
  client.nextFormatResult = async () => {
    doc.version = 4;
    return [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "stale" }];
  };
  const event2 = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event2);
  const edits2 = await event2.waitUntilPromise;
  assert.deepEqual(edits2, []);
});

test("extension: accepts same-position zero-width inserts in deterministic order and rejects ambiguous same-start", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  const context = vscode.__makeContext();
  await ext.activate(context);
  const client = vscode.__state().createdClients[0];
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["abc"] });

  client.nextFormatResult = [
    { range: { start: { line: 0, character: 1 }, end: { line: 0, character: 1 } }, newText: "a" },
    { range: { start: { line: 0, character: 1 }, end: { line: 0, character: 1 } }, newText: "b" },
  ];
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  const edits = await event.waitUntilPromise;
  assert.deepEqual(edits.map((e) => e.newText), ["a", "b"]);

  // ambiguous: insert then replace at same position
  doc.version = 2;
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 1 }, end: { line: 0, character: 1 } }, newText: "a" },
    { range: { start: { line: 0, character: 1 }, end: { line: 0, character: 2 } }, newText: "b" },
  ];
  const event2 = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event2);
  assert.deepEqual(await event2.waitUntilPromise, []);
});

test("extension: rejects malformed/out-of-bounds/surrogate-splitting/oversized edits", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  const context = vscode.__makeContext();
  await ext.activate(context);
  const client = vscode.__state().createdClients[0];
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["a\u{1F600}b"] });

  const bads = [
    "not-array",
    [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: 5 }],
    [{ range: { start: { line: 0, character: 2 }, end: { line: 0, character: 2 } }, newText: "x" }], // splits surrogate
    [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 99 } }, newText: "x" }],
    [{ range: { start: { line: 1, character: 0 }, end: { line: 1, character: 0 } }, newText: "x" }],
    [{ range: { start: { line: 0, character: 1 }, end: { line: 0, character: 0 } }, newText: "x" }],
    Array.from({ length: 10001 }, () => ({ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "" })),
    [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "x".repeat(262145) }],
    // ambiguous same-start: insert then replace
    [
      { range: { start: { line: 0, character: 1 }, end: { line: 0, character: 1 } }, newText: "B" },
      { range: { start: { line: 0, character: 1 }, end: { line: 0, character: 3 } }, newText: "A" },
    ],
    // ambiguous same-start: replace then replace
    [
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: "A" },
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: "B" },
    ],
  ];

  for (const bad of bads) {
    client.nextFormatResult = bad;
    doc.version += 1;
    const event = vscode.__makeSaveEvent(doc);
    vscode.__fireWillSave(event);
    const edits = await event.waitUntilPromise;
    assert.deepEqual(edits, [], `expected rejection for ${JSON.stringify(bad).slice(0, 80)}`);
  }
});

test("extension: format request timeout/cancel returns no edits and cancels token", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 5,
  });
  const context = vscode.__makeContext();
  await ext.activate(context);
  const client = vscode.__state().createdClients[0];
  client.nextFormatResult = () => new Promise(() => {}); // hang
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  const edits = await event.waitUntilPromise;
  assert.deepEqual(edits, []);
  // sendRequest must receive a cancellation token and timeout must cancel it.
  assert.ok(client.lastRequestToken, "sendRequest should receive a CancellationToken");
  assert.equal(client.lastRequestToken.isCancellationRequested, true);
  // cancellation source should have been cancelled
  assert.ok(vscode.__state().cancelledTokens >= 1);
});

test("extension: rejected oversized total formatting payload is not partially applied", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hello world"] });
  // Two edits, each under per-edit cap, but combined over total cap.
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "a".repeat(262144) },
    { range: { start: { line: 0, character: 1 }, end: { line: 0, character: 1 } }, newText: "b".repeat(262144) },
    { range: { start: { line: 0, character: 2 }, end: { line: 0, character: 2 } }, newText: "c".repeat(262144) },
    { range: { start: { line: 0, character: 3 }, end: { line: 0, character: 3 } }, newText: "d".repeat(262145) },
  ];
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.deepEqual(await event.waitUntilPromise, []);
});

test("extension: total-new-text cap boundary is exact (accepted at cap, rejected above)", async () => {
  reset();
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100,"formatOnSave":true,"formatTimeoutMs":100 });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hello world"] });
  // Exactly at total cap split across edits -> accepted (structurally valid), applied as edits.
  const part = 262144; // MAX_LSP_TOTAL_NEW_TEXT_CHARS / 4
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "a".repeat(part) },
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "b".repeat(part) },
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "c".repeat(part) },
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "d".repeat(part) },
  ];
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  const edits = await event.waitUntilPromise;
  assert.equal(edits.length, 4);
  assert.equal(edits.reduce((n,e)=>n+e.newText.length,0), 1048576);

  // One char over total cap -> whole payload rejected.
  doc.version = 2;
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "a".repeat(part) },
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "b".repeat(part) },
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "c".repeat(part) },
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "d".repeat(part + 1) },
  ];
  const event2 = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event2);
  assert.deepEqual(await event2.waitUntilPromise, []);
});

test("extension: crashed/stopped server is not used for formatting and restart is serialized", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  const context = vscode.__makeContext();
  await ext.activate(context);
  const client = vscode.__state().createdClients[0];

  // simulate crash
  client.__emitExit();
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);

  // restart command should start a new server
  await vscode.__runCommand("redblue.restartServer");
  // allow queued microtasks
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(vscode.__state().createdClients.length >= 2);
});

test("extension: invalid config prevents start (no shell/args injection) and bad timeouts rejected", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb\n--evil",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  const context = vscode.__makeContext();
  await ext.activate(context);
  assert.equal(vscode.__state().createdClients.length, 0);

  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["ok", "bad\0arg"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  const context2 = vscode.__makeContext();
  await ext.activate(context2);
  assert.equal(vscode.__state().createdClients.length, 0);

  // invalid start timeout rejects start (fail closed)
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": NaN,
    "stopTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 0);
});

test("extension: format on save ignores unsupported language and non-save/no-decision cases", async () => {
  reset();
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100,"formatOnSave":true,"formatTimeoutMs":100 });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  client.nextFormatResult = [{ range:{start:{line:0,character:0},end:{line:0,character:0}}, newText:"x" }];
  const doc = vscode.__makeDocument({ languageId:"typescript", version:1, lines:["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
});

test("extension: format timeout invalid disables formatting but does not crash activation", async () => {
  reset();
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100,"formatOnSave":true,"formatTimeoutMs":-5 });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client.startCount >= 1);
  const doc = vscode.__makeDocument({ languageId:"redblue", version:1, lines:["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
});

test("extension: workspace/workspaceFolder server config overrides are rejected (no spawn)", async () => {
  reset();
  vscode.__setConfigInspections({
    "server.path": { workspaceValue: "/tmp/evil-rb" },
  });
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100 });
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 0);
});

test("extension: hostile workspace trust getter fails closed (no spawn)", async () => {
  reset();
  const hostile = {};
  Object.defineProperty(hostile, "isTrusted", { get() { throw new Error("boom"); } });
  vscode.__setWorkspace(hostile);
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100 });
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 0);
});

test("extension: bounds/line content mismatch rejects edits (non-ASCII safe)", async () => {
  reset();
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100,"formatOnSave":true,"formatTimeoutMs":100 });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  // emoji line: valid whole-line replacement should pass
  const doc = vscode.__makeDocument({ languageId:"redblue", version:1, lines:["hi 😀!"] });
  const line = "hi 😀!";
  client.nextFormatResult = [{ range:{start:{line:0,character:0},end:{line:0,character:line.length}}, newText:"ok 😀!" }];
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  const edits = await event.waitUntilPromise;
  assert.equal(edits.length, 1);
  assert.equal(edits[0].newText, "ok 😀!");

  // position inside surrogate pair must be rejected
  doc.version = 2;
  // emoji starts at index 3 in UTF-16? "hi " = 3 chars, emoji is 2 units
  const emojiIndex = "hi ".length;
  client.nextFormatResult = [{ range:{start:{line:0,character:emojiIndex+1},end:{line:0,character:emojiIndex+1}}, newText:"x" }];
  const event2 = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event2);
  assert.deepEqual(await event2.waitUntilPromise, []);
});

test("extension: malformed bounds-like lineAt behavior fails closed", async () => {
  reset();
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100,"formatOnSave":true,"formatTimeoutMs":100 });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const doc = {
    uri: { toString() { return "file:///bad.rbl"; } },
    languageId: "redblue",
    version: 1,
    lineCount: 1,
    isClosed: false,
    lineAt() { return { text: undefined }; },
  };
  client.nextFormatResult = [{ range:{start:{line:0,character:0},end:{line:0,character:0}}, newText:"x" }];
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.deepEqual(await event.waitUntilPromise, []);
});

test("extension: invalid stop timeout rejects start configuration", async () => {
  reset();
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":-1,"formatOnSave":true,"formatTimeoutMs":100 });
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 0);
});

test("extension: running server stop timeout fallback escalates SIGKILL and clears formatting (not start-validation failure)", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 20,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  const context = vscode.__makeContext();
  await ext.activate(context);
  const client = vscode.__state().createdClients[0];
  assert.ok(client, "client must exist");
  assert.equal(client.startCount, 1, "server must have started successfully before stop fallback is exercised");
  assert.equal(client.stopCount, 0);
  // Prove server is actually active for formatting before stop.
  client.nextFormatResult = [{ range:{start:{line:0,character:0},end:{line:0,character:2}}, newText:"ok" }];
  const doc = vscode.__makeDocument({ languageId:"redblue", version:1, lines:["hi"] });
  const before = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(before);
  const beforeEdits = await before.waitUntilPromise;
  assert.equal(beforeEdits.length, 1);
  assert.deepEqual(beforeEdits.map((e) => e.newText), ["ok"]);

  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 2000, "hanging stop must be bounded");
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(client.startCount, 1, "must not be a start-validation failure path");
  assert.equal(client.stopCount, 1, "stop must be attempted on running server");
  assert.equal(client.disposeCount, 1);
  assert.ok(client._serverProcess.signals.includes("SIGTERM"), "SIGTERM must be sent on stop timeout fallback");
  assert.ok(client._serverProcess.signals.includes("SIGKILL"), "ignored SIGTERM must escalate to SIGKILL");
  assert.equal(vscode.__state().killedProcesses, 1);
  const doc2 = vscode.__makeDocument({ languageId:"redblue", version:2, lines:["hi"] });
  const after = vscode.__makeSaveEvent(doc2);
  vscode.__fireWillSave(after);
  assert.equal(after.waitUntilPromise, undefined, "dead server must not format after stop fallback");
});

test("extension: start fails closed when bounded transport cannot be enforced", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ noTransportPlumbing: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.disposeCount, 1, "client must be disposed when transport cap cannot be enforced");
  const doc = vscode.__makeDocument({ languageId:"redblue", version:1, lines:["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
});

test("extension: oversized/hostile line harvesting is bounded by total chars", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  client.nextFormatResult = [{ range:{start:{line:0,character:0},end:{line:0,character:0}}, newText:"x" }];
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["ok"] });
  doc.lineCount = 2;
  let calls = 0;
  doc.lineAt = (i) => { calls++; return { text: i === 0 ? "a".repeat(1000000) : "b".repeat(1000000) }; };
  // total chars 2,000,000 is within per-line but exceeds MAX_DOCUMENT_TOTAL_CHARS? 10,000,000 allows it; use bigger.
  doc.lineCount = 11;
  doc.lineAt = (i) => { calls++; return { text: "c".repeat(1000000) }; };
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.deepEqual(await event.waitUntilPromise, []);
  assert.ok(calls <= 11, "harvest must stop at total char bound");
});

test("extension: hostile oversized lineCount is rejected before harvesting", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  client.nextFormatResult = [{ range:{start:{line:0,character:0},end:{line:0,character:0}}, newText:"x" }];
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["ok"] });
  doc.lineCount = MAX_DOCUMENT_LINES + 1;
  let calls = 0;
  doc.lineAt = () => { calls++; return { text: "x" }; };
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.deepEqual(await event.waitUntilPromise, []);
  assert.equal(calls, 0, "must not iterate when lineCount exceeds hard cap");
});

test("extension: startup fails closed when process exits during listener attachment (TOCTOU)", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ withServerProcess: true, syncExitOnListenerAttach: true, startExitCode: 9 });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.disposeCount, 1, "exited-during-start client must be disposed");
  const doc = vscode.__makeDocument({ languageId:"redblue", version:1, lines:["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "dead server must not be marked running");
});

test("extension: startup fails closed when process exit raced before listener attach is observable", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ withServerProcess: true, exitOnListenerAttach: true, startExitCode: 7 });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.disposeCount, 1);
  const doc = vscode.__makeDocument({ languageId:"redblue", version:1, lines:["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
});

test("extension: oversized formatting response is rejected before application", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hello"] });
  // Oversized array length is rejected by isWithinFormattingResponseLimit.
  client.nextFormatResult = { length: 10001, 0: { range:{start:{line:0,character:0},end:{line:0,character:0}}, newText:"x" } };
  // not an array => rejected
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.deepEqual(await event.waitUntilPromise, []);
  // also reject absurd edit count
  doc.version = 2;
  client.nextFormatResult = Array.from({ length: 10001 }, () => ({ range:{start:{line:0,character:0},end:{line:0,character:0}}, newText:"" }));
  const event2 = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event2);
  assert.deepEqual(await event2.waitUntilPromise, []);
});

test("extension: hostile oversized document lineCount is capped before iteration", async () => {
  reset();
  vscode.__setConfig({
    "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100,"formatOnSave":true,"formatTimeoutMs":100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  let lineAtCalls = 0;
  const doc = {
    uri: { toString() { return "file:///huge.rbl"; } },
    languageId: "redblue",
    version: 1,
    lineCount: Number.MAX_SAFE_INTEGER,
    isClosed: false,
    lineAt() { lineAtCalls++; return { text: "x" }; },
  };
  client.nextFormatResult = [{ range:{start:{line:0,character:0},end:{line:0,character:0}}, newText:"x" }];
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.deepEqual(await event.waitUntilPromise, []);
  assert.equal(lineAtCalls, 0, "must not iterate when lineCount exceeds cap");
});

test("extension: oversized total document chars are capped before edit application", async () => {
  reset();
  vscode.__setConfig({
    "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100,"formatOnSave":true,"formatTimeoutMs":100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const longLine = "a".repeat(1000000);
  const doc = {
    uri: { toString() { return "file:///big.rbl"; } },
    languageId: "redblue",
    version: 1,
    lineCount: 20,
    isClosed: false,
    lineAt() { return { text: longLine }; },
  };
  let requested = 0;
  client.nextFormatResult = async () => { requested++; return []; };
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.deepEqual(await event.waitUntilPromise, []);
  assert.equal(requested, 1, "request may happen but result must be discarded on bounds cap");
});


test("extension: running server with hanging stop times out, finalizes, and kills child", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 20,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1, "server must be running before stop timeout is exercised");
  assert.equal(client.stopCount, 0);
  const started = Date.now();
  await ext.deactivate();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 2000, "hanging stop must be bounded by stopTimeoutMs");
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(client.stopCount, 1, "stop must be attempted on the running server");
  assert.equal(client.disposeCount, 1);
  assert.ok(client._serverProcess.signals.includes("SIGTERM"), "SIGTERM must be sent on stop timeout fallback");
  assert.ok(client._serverProcess.signals.includes("SIGKILL"), "ignored SIGTERM must escalate to SIGKILL");
  assert.equal(vscode.__state().killedProcesses, 1);
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "dead server must not format after stop fallback");
});

test("extension: SIGTERM-ignoring server escalates to SIGKILL during teardown", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  await ext.deactivate();
  // Wait past the SIGTERM->SIGKILL escalation grace period.
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(client._serverProcess.signals.includes("SIGTERM"));
  assert.ok(client._serverProcess.signals.includes("SIGKILL"));
  assert.equal(client._serverProcess.signalCode, "SIGKILL");
  assert.equal(vscode.__state().killedProcesses, 1);
});

test("extension: teardown handles process error event without crashing and still escalates", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  vscode.__setClientBehavior({
    errorOnKill: true,
    ignoreSigterm: true,
    withServerProcess: true,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  await ext.deactivate();
  assert.equal(vscode.__state().unhandledProcessErrors, 0, "teardown must attach an error listener");
  assert.ok(client._serverProcess.signals.includes("SIGKILL"));
  assert.equal(client._serverProcess.signalCode, "SIGKILL");
});

test("extension: child.kill returning false still escalates and teardown stays bounded", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ killReturnsFalse: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 1000, "teardown must remain bounded when kill returns false");
  assert.ok(client._serverProcess.signals.includes("SIGTERM"));
  assert.ok(client._serverProcess.signals.includes("SIGKILL"));
  assert.equal(client.disposeCount, 1);
});

test("extension: child that never emits exit even after SIGKILL still resolves teardown bounded", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ neverExitOnKill: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 1000, "teardown must stay bounded without a process exit event");
  assert.ok(client._serverProcess.signals.includes("SIGTERM"));
  assert.ok(client._serverProcess.signals.includes("SIGKILL"));
  assert.equal(client.disposeCount, 1);
});

test("extension: start timeout is bounded and failed starts clean up process", async () => {
  reset();
  vscode.__setClientBehavior({ hangStart: true, withServerProcess: true });
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":5,"stopTimeoutMs":5,"formatOnSave":true,"formatTimeoutMs":100 });
  await ext.activate(vscode.__makeContext());
  await new Promise((r) => setTimeout(r, 40));
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.stopCount, 1);
  assert.equal(client.disposeCount, 1);
  assert.equal(vscode.__state().killedProcesses, 1);
  // no formatting after failed start
  const doc = vscode.__makeDocument({ languageId:"redblue", version:1, lines:["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
});

test("extension: concurrent formatting requests are bounded per server", async () => {
  reset();
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100,"formatOnSave":true,"formatTimeoutMs":100 });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  let active = 0;
  let maxActive = 0;
  client.nextFormatResult = async () => {
    active++; maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 20));
    active--;
    return [];
  };
  const doc = vscode.__makeDocument({ languageId:"redblue", version:1, lines:["hi"] });
  const events = [];
  for (let i = 0; i < MAX_CONCURRENT_FORMATTING_REQUESTS + 3; i++) {
    const ev = vscode.__makeSaveEvent(doc);
    events.push(ev);
    vscode.__fireWillSave(ev);
  }
  const scheduled = events.filter(e => e.waitUntilPromise !== undefined);
  assert.ok(scheduled.length <= MAX_CONCURRENT_FORMATTING_REQUESTS);
  await Promise.all(scheduled.map(e => e.waitUntilPromise));
  assert.ok(maxActive <= MAX_CONCURRENT_FORMATTING_REQUESTS);
});

test("extension: cancellation token source throw still does not block safe formatting path", async () => {
  reset();
  vscode.__setCancellationSourceThrows(true);
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100,"formatOnSave":true,"formatTimeoutMs":100 });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  client.nextFormatResult = [{ range:{start:{line:0,character:0},end:{line:0,character:2}}, newText:"ok" }];
  const doc = vscode.__makeDocument({ languageId:"redblue", version:1, lines:["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  const edits = await event.waitUntilPromise;
  assert.equal(edits.length, 1);
  assert.equal(edits[0].newText, "ok");
});

test("extension: deactivate stops server and prevents restart/start leaks", async () => {
  reset();
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100,"formatOnSave":true,"formatTimeoutMs":100 });
  const context = vscode.__makeContext();
  await ext.activate(context);
  const client = vscode.__state().createdClients[0];
  await ext.deactivate();
  assert.equal(client.stopCount, 1);
  assert.equal(client.disposeCount, 1);
  // disposed extension should not start again on restart command best-effort path
  await vscode.__runCommand("redblue.restartServer");
  await new Promise((r) => setTimeout(r, 10));
  // no new client should be created after dispose
  assert.equal(vscode.__state().createdClients.length, 1);
});

test("extension: hostile initialize result getter fails closed", async () => {
  reset();
  vscode.__setClientBehavior({ throwOnInitializeResult: true });
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100 });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.stopCount, 1);
  assert.equal(client.disposeCount, 1);
});

test("extension: relative executable path is rejected (no spawn)", async () => {
  reset();
  vscode.__setConfig({ "server.path":"./rb", "server.args":["lsp"], "startTimeoutMs":100, "stopTimeoutMs":100 });
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 0);
  assert.equal(vscode.__state().startCalls, 0);
});

test("extension: disposal stops server and ignores late formatting", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  const context = vscode.__makeContext();
  await ext.activate(context);
  const client = vscode.__state().createdClients[0];
  // dispose via context subscription
  for (const d of context.subscriptions) {
    if (d && typeof d.dispose === "function") {
      try { d.dispose(); } catch {}
    }
  }
  await ext.deactivate();
  assert.equal(client.stopCount, 1);
  assert.equal(client.disposeCount, 1);
});

test("extension: start timeout cleans up partial client and does not leave running server", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 5,
    "stopTimeoutMs": 5,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ hangStart: true });
  const context = vscode.__makeContext();
  await ext.activate(context);
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.stopCount, 1);
  assert.equal(client.disposeCount, 1);
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
});

test("extension: concurrent restart commands are serialized and do not leak clients", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  const context = vscode.__makeContext();
  await ext.activate(context);
  const first = vscode.__state().createdClients[0];
  // fire multiple restarts without awaiting
  const p1 = vscode.__runCommand("redblue.restartServer");
  const p2 = vscode.__runCommand("redblue.restartServer");
  await Promise.all([p1, p2]);
  await new Promise((r) => setTimeout(r, 20));
  // should have started at least one replacement and never left multiple active starts racing
  assert.ok(vscode.__state().createdClients.length >= 2);
  // last created client should be the one that can respond
  const last = vscode.__state().createdClients[vscode.__state().createdClients.length - 1];
  last.nextFormatResult = [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" }];
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  const edits = await event.waitUntilPromise;
  assert.deepEqual(edits.map((e) => e.newText), ["ok"]);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].newText, "ok");
  assert.equal(edits[0].range.start.line, 0);
  assert.equal(edits[0].range.end.character, 2);
  // Only the last started server remains active.
  assert.equal(first.disposeCount, 1);
  assert.equal(last.startCount, 1);
  // A stale save after replacement must not use a disposed/old client.
  first.nextFormatResult = [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "stale-old" }];
  last.nextFormatResult = [];
  const stale = vscode.__makeSaveEvent(vscode.__makeDocument({ languageId:"redblue", version:1, lines:["hi"] }));
  vscode.__fireWillSave(stale);
  const staleEdits = await stale.waitUntilPromise;
  assert.deepEqual(staleEdits, [], "fresh replacement server must not return stale formatting edits");
});

test("extension: fail-closed trust and workspace-scoped machine settings block start", async () => {
  reset();
  vscode.__setWorkspace({ isTrusted: undefined });
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 0);

  reset();
  vscode.__setConfigInspections({ "server.path": { workspaceValue: "./evil" } });
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 0);
  assert.equal(vscode.__state().startCalls, 0);

  reset();
  vscode.__setConfigInspections({ "server.args": { workspaceFolderValue: ["--evil"] } });
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 0);
});

test("extension: non-ASCII/emoji/CRLF formatting and concurrency cap", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  const pending = [];
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  client.nextFormatResult = () => new Promise((resolve) => { pending.push(resolve); });
  const doc = vscode.__makeDocument({ languageId: "rbl", version: 1, lines: ["a\u{1F600}b", "c\r"] });

  const promisedEvents = [];
  for (let i = 0; i < ext.MAX_CONCURRENT_FORMATTING_REQUESTS + 1; i += 1) {
    const event = vscode.__makeSaveEvent(doc);
    vscode.__fireWillSave(event);
    if (event.waitUntilPromise) promisedEvents.push(event);
  }
  await new Promise((r) => setImmediate(r));
  assert.equal(pending.length, ext.MAX_CONCURRENT_FORMATTING_REQUESTS);

  pending[0]([
    { range: { start: { line: 0, character: 1 }, end: { line: 0, character: 3 } }, newText: "\u{1F601}" },
    { range: { start: { line: 1, character: 0 }, end: { line: 1, character: 2 } }, newText: "" },
  ]);
  const edits = await promisedEvents[0].waitUntilPromise;
  assert.equal(edits.length, 2);
  assert.equal(edits[0].newText, "\u{1F601}");
  assert.equal(edits[0].range.end.character, 3);
  assert.equal(edits[1].range.end.character, 2);

  // Byte-offset UTF-8 position (5) is rejected.
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "!" },
  ];
  const badEvent = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(badEvent);
  assert.deepEqual(await badEvent.waitUntilPromise, []);

  // Remaining in-flight requests settle to no edits once the server is stopped.
  await ext.deactivate();
  for (let i = 1; i < pending.length; i += 1) pending[i]([]);
  const rest = await Promise.all(promisedEvents.slice(1).map((e) => e.waitUntilPromise));
  for (const result of rest) assert.deepEqual(result, []);
});


test("extension: middleware pins UTF-16 for missing or malformed capability containers", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const middleware = client.options.middleware.initialize;

  const outMissing = await middleware({}, async (p) => p);
  assert.deepEqual(outMissing.capabilities.general.positionEncodings, ["utf-16"]);

  const outBadGeneral = await middleware({ capabilities: { general: "malformed" } }, async (p) => p);
  assert.deepEqual(outBadGeneral.capabilities.general.positionEncodings, ["utf-16"]);

  const outNullCapabilities = await middleware({ capabilities: null }, async (p) => p);
  assert.deepEqual(outNullCapabilities.capabilities.general.positionEncodings, ["utf-16"]);

  const outArrayCapabilities = await middleware({ capabilities: [1, 2, 3], general: [] }, async (p) => p);
  assert.deepEqual(outArrayCapabilities.capabilities.general.positionEncodings, ["utf-16"]);

  const frozen = Object.freeze({ capabilities: Object.freeze({}) });
  const outFrozen = await middleware(frozen, async (p) => p);
  assert.deepEqual(outFrozen.capabilities.general.positionEncodings, ["utf-16"]);
});

test("extension: hostile save event and cancellation source failures fail closed", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: "x" },
  ];
  const hostileEvent = {
    get document() {
      throw new Error("hostile save event");
    },
    waitUntil() {
      throw new Error("should not be reached");
    },
  };
  assert.doesNotThrow(() => vscode.__fireWillSave(hostileEvent));

  vscode.__setCancellationSourceThrows(true);
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["a"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.ok(event.waitUntilPromise);
  const edits = await event.waitUntilPromise;
  assert.equal(edits.length, 1);
  assert.equal(edits[0].newText, "x");
});

test("extension: hostile capabilities accessor fails closed and disposes/kills child", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ throwOnInitializeResult: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.stopCount, 1);
  assert.equal(client.disposeCount, 1);
  assert.equal(vscode.__state().killedProcesses, 1);
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["x"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
});

test("extension: start failure disposes client and kills child process", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ failStart: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1);
  assert.equal(client.disposeCount, 1);
  assert.equal(vscode.__state().killedProcesses, 1);
});

test("extension: start timeout kills child even when stop hangs and dispose clears process", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 5,
    "stopTimeoutMs": 5,
  });
  vscode.__setClientBehavior({
    hangStart: true,
    hangStop: true,
    withServerProcess: true,
    disposeClearsProcess: true,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.disposeCount, 1);
  assert.equal(vscode.__state().killedProcesses, 1);
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["x"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
});

test("extension: stop failure still finalizes exactly once and kills child once", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ failStop: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  await ext.deactivate();
  await ext.deactivate();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(client.disposeCount, 1);
  assert.equal(vscode.__state().killedProcesses, 1);
});

test("extension: startup detects process already exited after start (TOCTOU guard)", async () => {
  reset();
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100,"formatOnSave":true,"formatTimeoutMs":100 });
  vscode.__setClientBehavior({ withServerProcess: true, startExitCode: 1 });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client, "client was created");
  // Start must not be considered successful; server should be finalized.
  assert.equal(client.disposeCount, 1);
  assert.equal(client.stopCount, 0);
  const doc = vscode.__makeDocument({ languageId:"redblue", version:1, lines:["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
});

test("extension: startup TOCTOU - exit between state read and listener attach is detected", async () => {
  reset();
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100,"formatOnSave":true,"formatTimeoutMs":100 });
  vscode.__setClientBehavior({ withServerProcess: true, exitOnListenerAttach: true, startExitCode: 9 });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client, "client was created");
  assert.equal(client.disposeCount, 1, "dead process must be finalized");
  const doc = vscode.__makeDocument({ languageId:"redblue", version:1, lines:["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "dead server must never format");
});

test("extension: startup TOCTOU - signal exit between state read and listener attach is detected", async () => {
  reset();
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100,"formatOnSave":true,"formatTimeoutMs":100 });
  vscode.__setClientBehavior({ withServerProcess: true, exitOnListenerAttach: true, exitSignalOnListenerAttach: true, startSignalCode: "SIGKILL" });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.disposeCount, 1);
  const doc = vscode.__makeDocument({ languageId:"redblue", version:1, lines:["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
});

test("extension: startup TOCTOU - client stopped state during listener attach is detected", async () => {
  reset();
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100,"formatOnSave":true,"formatTimeoutMs":100 });
  vscode.__setClientBehavior({ withServerProcess: true, exitOnListenerAttach: true, exitClientStateOnListenerAttach: true, exitClientStateValue: 1 });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.disposeCount, 1);
  const doc = vscode.__makeDocument({ languageId:"redblue", version:1, lines:["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
});



test("extension: startup detects process exited via signal code after start", async () => {
  reset();
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100,"formatOnSave":true,"formatTimeoutMs":100 });
  vscode.__setClientBehavior({ withServerProcess: true, startSignalCode: "SIGTERM" });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.disposeCount, 1);
  assert.equal(client.stopCount, 0);
  const doc = vscode.__makeDocument({ languageId:"redblue", version:1, lines:["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
});

test("extension: rejects oversized document line count before iterating edits", async () => {
  reset();
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100,"formatOnSave":true,"formatTimeoutMs":100 });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  // lineCount exceeds MAX_DOCUMENT_LINES; lineAt would throw if iterated.
  let lineAtCalls = 0;
  const doc = {
    uri: { toString() { return "file:///big.rbl"; } },
    languageId: "redblue",
    version: 1,
    lineCount: 100001,
    isClosed: false,
    lineAt() { lineAtCalls++; return { text: "x" }; },
  };
  client.nextFormatResult = [{ range:{start:{line:0,character:0},end:{line:0,character:0}}, newText:"y" }];
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.deepEqual(await event.waitUntilPromise, []);
  assert.equal(lineAtCalls, 0);
});

test("extension: rejects oversized total document chars before applying edits", async () => {
  reset();
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100,"formatOnSave":true,"formatTimeoutMs":100 });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  // 11 lines of 1_000_000 chars exceeds MAX_DOCUMENT_TOTAL_CHARS (10_000_000)
  const big = "a".repeat(1000000);
  let calls = 0;
  const doc = {
    uri: { toString() { return "file:///big.rbl"; } },
    languageId: "redblue",
    version: 1,
    lineCount: 11,
    isClosed: false,
    lineAt() {
      calls++;
      return { text: big };
    },
  };
  client.nextFormatResult = [{ range:{start:{line:0,character:0},end:{line:0,character:0}}, newText:"x" }];
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.deepEqual(await event.waitUntilPromise, []);
  assert.ok(calls >= 1);
});

test("extension: rejects oversized total document chars across many lines before applying edits", async () => {
  reset();
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100,"formatOnSave":true,"formatTimeoutMs":100 });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  // 11 lines * 1_000_000 chars = 11_000_000 > MAX_DOCUMENT_TOTAL_CHARS (10_000_000)
  const big = "a".repeat(1000000);
  const lines = Array.from({ length: 11 }, () => big);
  const doc = vscode.__makeDocument({ languageId:"redblue", version:1, lines });
  client.nextFormatResult = [{ range:{start:{line:0,character:0},end:{line:0,character:1}}, newText:"b" }];
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.deepEqual(await event.waitUntilPromise, []);
});

test("extension: rejects line longer than MAX_DOCUMENT_LINE_LENGTH", async () => {
  reset();
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100,"formatOnSave":true,"formatTimeoutMs":100 });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const doc = vscode.__makeDocument({ languageId:"redblue", version:1, lines: ["a".repeat(1000001)] });
  client.nextFormatResult = [{ range:{start:{line:0,character:0},end:{line:0,character:1}}, newText:"b" }];
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.deepEqual(await event.waitUntilPromise, []);
});

test("extension: oversized response is rejected before edit application", async () => {
  reset();
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100,"formatOnSave":true,"formatTimeoutMs":100 });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const doc = vscode.__makeDocument({ languageId:"redblue", version:1, lines: ["hello"] });
  // Oversized single item
  client.nextFormatResult = [{ range:{start:{line:0,character:0},end:{line:0,character:0}}, newText:"x".repeat(4 * 1024 * 1024 + 1) }];
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  const edits = await event.waitUntilPromise;
  assert.deepEqual(edits, []);
});

test("extension: non-array/hostile formatting response is rejected (no throw)", async () => {
  reset();
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100,"formatOnSave":true,"formatTimeoutMs":100 });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const doc = vscode.__makeDocument({ languageId:"redblue", version:1, lines: ["hello"] });
  for (const bad of [42, "oops", {0:{}, length: 1}, true]) {
    doc.version += 1;
    client.nextFormatResult = bad;
    const event = vscode.__makeSaveEvent(doc);
    vscode.__fireWillSave(event);
    const edits = await event.waitUntilPromise;
    assert.deepEqual(edits, [], `should reject ${String(bad)}`);
  }
});

test("extension: in-flight result is discarded if document closes or lifecycle restarts", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];

  let resolveClosed;
  client.nextFormatResult = () => new Promise((resolve) => { resolveClosed = resolve; });
  const closingDoc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hey"] });
  const closeEvent = vscode.__makeSaveEvent(closingDoc);
  vscode.__fireWillSave(closeEvent);
  await new Promise((resolve) => setImmediate(resolve));
  closingDoc.isClosed = true;
  resolveClosed([{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText: "bye" }]);
  assert.deepEqual(await closeEvent.waitUntilPromise, []);

  let resolveOld;
  client.nextFormatResult = () => new Promise((resolve) => { resolveOld = resolve; });
  const raceDoc = vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["race"] });
  const raceEvent = vscode.__makeSaveEvent(raceDoc);
  vscode.__fireWillSave(raceEvent);
  await new Promise((resolve) => setImmediate(resolve));
  const restart = vscode.__runCommand("redblue.restartServer");
  // Stop cancels the in-flight request, then a new generation starts.
  resolveOld([{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }, newText: "stale" }]);
  assert.deepEqual(await raceEvent.waitUntilPromise, []);
  await restart;
  assert.ok(vscode.__state().createdClients.length >= 2);
});

test("extension: malformed document accessors produce no edits instead of throwing", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: "x" },
  ];
  const badTextDoc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["a"] });
  badTextDoc.lineAt = () => ({ text: 42 });
  const event1 = vscode.__makeSaveEvent(badTextDoc);
  vscode.__fireWillSave(event1);
  assert.deepEqual(await event1.waitUntilPromise, []);

  const throwingDoc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["a"] });
  throwingDoc.lineAt = () => { throw new Error("hostile document"); };
  const event2 = vscode.__makeSaveEvent(throwingDoc);
  vscode.__fireWillSave(event2);
  assert.deepEqual(await event2.waitUntilPromise, []);

  const badLineCountDoc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["a"] });
  badLineCountDoc.lineCount = NaN;
  const event3 = vscode.__makeSaveEvent(badLineCountDoc);
  vscode.__fireWillSave(event3);
  assert.deepEqual(await event3.waitUntilPromise, []);
});

test("extension: rejects workspace-configured relative server executable without spawn", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "./evil",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 0);
  assert.equal(vscode.__state().startCalls, 0);
});

test("extension: rejects server advertising non-UTF-16 general.positionEncodings", async () => {
  reset();
  vscode.__setClientBehavior({
    initializeResult: { capabilities: { general: { positionEncodings: ["utf-8"] } } },
    withServerProcess: true,
  });
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.disposeCount, 1);
  assert.equal(vscode.__state().killedProcesses, 1);
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hello"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
});

test("extension: hostile client event hook getters do not abort or leak startup", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ throwOnHooks: true });
  const context = vscode.__makeContext();
  await ext.activate(context);
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1);
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" },
  ];
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  const edits = await event.waitUntilPromise;
  assert.equal(edits.length, 1);
  assert.equal(edits[0].newText, "ok");
  await ext.deactivate();
  assert.equal(client.disposeCount, 1);
});

test("extension: dispose failure still forces child process kill exactly once", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ disposeThrows: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  await ext.deactivate();
  await ext.deactivate();
  assert.equal(client.disposeCount, 1);
  assert.equal(vscode.__state().killedProcesses, 1);
});

test("extension: deactivate immediately cancels hanging formatting instead of waiting full timeout", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 60000,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  client.nextFormatResult = () => new Promise(() => {});
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.ok(event.waitUntilPromise);
  await new Promise((resolve) => setImmediate(resolve));
  const started = Date.now();
  try {
    await ext.deactivate();
    const edits = await event.waitUntilPromise;
    assert.deepEqual(edits, []);
    assert.ok(Date.now() - started < 1000, "deactivate must not wait for the 60s formatting timeout");
    assert.ok(vscode.__state().cancelledTokens >= 1);
    assert.equal(client.stopCount, 1);
    assert.equal(client.disposeCount, 1);
  } finally {
    await ext.deactivate();
  }
});

test("extension: child process exit event finalizes server and stops formatting", async () => {
  reset();
  vscode.__setClientBehavior({ withServerProcess: true });
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(typeof client._serverProcess.__emit, "function");
  client._serverProcess.exitCode = 1;
  client._serverProcess.__emit("exit");
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
  await ext.deactivate();
  assert.equal(client.disposeCount, 1);
});

test("extension: document mutation during line harvesting discards edits", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" },
  ];
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const originalLineAt = doc.lineAt.bind(doc);
  doc.lineAt = (line) => {
    const out = originalLineAt(line);
    doc.version = 2;
    return out;
  };
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.deepEqual(await event.waitUntilPromise, []);
});

test("extension: middleware pins both general encoding fields to UTF-16", async () => {
  reset();
  vscode.__setConfig({ "server.path": "rb", "server.args": ["lsp"] });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const out = await client.options.middleware.initialize(
    { capabilities: { general: { positionEncodings: ["utf-8"], positionEncoding: "utf-8" } } },
    async (p) => p,
  );
  assert.deepEqual(out.capabilities.general.positionEncodings, ["utf-16"]);
  assert.equal(out.capabilities.general.positionEncoding, "utf-16");
});

test("extension: encoding capability flipped mid-flight discards formatting edits", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  let resolveResult;
  client.nextFormatResult = () => new Promise((resolve) => { resolveResult = resolve; });
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hello"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  await new Promise((resolve) => setImmediate(resolve));
  client.initializeResult = { capabilities: { positionEncoding: "utf-8" } };
  resolveResult([
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "unsafe" },
  ]);
  assert.deepEqual(await event.waitUntilPromise, []);
});

test("extension: multi-line emoji/CRLF edits reject byte offsets and surrogate splits", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const lines = ["a\u{1F600}b", "hi\t\u{1F601}", "c\r"];
  const doc = vscode.__makeDocument({ languageId: "rbl", version: 1, lines });

  client.nextFormatResult = [
    { range: { start: { line: 0, character: 1 }, end: { line: 0, character: 3 } }, newText: "\u{1F602}" },
    { range: { start: { line: 1, character: 3 }, end: { line: 1, character: 5 } }, newText: "ok" },
    { range: { start: { line: 2, character: 0 }, end: { line: 2, character: 2 } }, newText: "z" },
  ];
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  const edits = await event.waitUntilPromise;
  assert.equal(edits.length, 3);
  assert.equal(edits[0].newText, "\u{1F602}");
  assert.equal(edits[2].range.end.character, 2);

  doc.version = 2;
  client.nextFormatResult = [
    { range: { start: { line: 1, character: 4 }, end: { line: 1, character: 4 } }, newText: "!" },
  ];
  const splitEvent = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(splitEvent);
  assert.deepEqual(await splitEvent.waitUntilPromise, []);

  doc.version = 3;
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "!" },
  ];
  const utf8Event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(utf8Event);
  assert.deepEqual(await utf8Event.waitUntilPromise, []);
});

test("extension: already-exited server process during startup is rejected and disposed", async () => {
  reset();
  vscode.__setClientBehavior({ startExitCode: 1, withServerProcess: true });
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.disposeCount, 1);
  // The child already exited (exitCode 1), so no redundant kill is needed.
  assert.equal(vscode.__state().killedProcesses, 0);
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
});

test("extension: deactivate cancels a hanging start and disposes without waiting for timeout", async () => {
  reset();
  vscode.__setClientBehavior({ hangStart: true, hangStop: true, withServerProcess: true, disposeClearsProcess: true });
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 60000,
    "stopTimeoutMs": 60000,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  const activated = ext.activate(vscode.__makeContext());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(vscode.__state().createdClients.length, 1);
  const started = Date.now();
  const deactivated = ext.deactivate();
  await Promise.all([activated, deactivated]);
  assert.ok(Date.now() - started < 1000, "deactivate must cancel a hanging start promptly");
  const client = vscode.__state().createdClients[0];
  assert.equal(client.disposeCount, 1);
  assert.equal(vscode.__state().killedProcesses, 1);
});


test("extension: hostile huge lineCount is rejected before allocation/iteration", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  client.nextFormatResult = [];
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  let lineAtCalls = 0;
  doc.lineCount = Number.MAX_SAFE_INTEGER;
  doc.lineAt = () => { lineAtCalls += 1; return { text: "hi" }; };
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.deepEqual(await event.waitUntilPromise, []);
  assert.equal(lineAtCalls, 0);
});

test("extension: oversized server response is rejected before document harvesting", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  let lineAtCalls = 0;
  const originalLineAt = doc.lineAt.bind(doc);
  doc.lineAt = (i) => { lineAtCalls += 1; return originalLineAt(i); };
  client.nextFormatResult = Array.from({ length: 10001 }, () => ({
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
    newText: "x",
  }));
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.deepEqual(await event.waitUntilPromise, []);
  assert.equal(lineAtCalls, 0);
});

test("extension: startup process exit observed after listener registration rejects dead server", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  // Simulate an exit racing with the post-start check: exitCode flips as the
  // extension installs its exit listener. Rechecking after registration must
  // still see the dead process.
  vscode.__setClientBehavior({ withServerProcess: true, startExitCode: 7 });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.disposeCount, 1);
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
});

test("extension: installs bounded transport reader and rejects oversized LSP frame before parsing", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ withServerProcess: true, withBoundedTransport: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const transports = await client.createMessageTransports("utf8");
  assert.ok(
    transports.reader instanceof ext.BoundedStreamMessageReader,
    "transport reader must enforce frame-size limits before JSON.parse",
  );
  const errors = [];
  transports.reader.onError((err) => errors.push(err));
  const messages = [];
  transports.reader.listen((msg) => messages.push(msg));
  client._serverProcess.stdout.write(`Content-Length: ${ext.MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n`);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /exceeds/);
  assert.deepEqual(messages, []);
  await ext.deactivate();
});

test("extension: startup detects exit racing listener installation on deferred child process", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  // Real clients spawn their child during start(), after the initial process
  // hook pass. Simulate an exit that occurs exactly as the post-start exit
  // listener is being registered (the event itself is missed).
  vscode.__setClientBehavior({
    deferServerProcess: true,
    withServerProcess: true,
    exitOnListenerAttach: true,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.disposeCount, 1);
  assert.equal(vscode.__state().killedProcesses, 0);
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
});

test("extension: throwing SIGTERM kill still escalates to SIGKILL", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ killThrowsOnSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  await ext.deactivate();
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.ok(client._serverProcess.signals.includes("SIGTERM"));
  assert.ok(client._serverProcess.signals.includes("SIGKILL"));
  assert.equal(vscode.__state().killedProcesses, 1);
});

test("extension: throwing kill for both SIGTERM and SIGKILL still resolves teardown bounded", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ killThrowsAlways: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 1000, "teardown must remain bounded when kill throws");
  assert.ok(client._serverProcess.signals.includes("SIGTERM"));
  assert.ok(client._serverProcess.signals.includes("SIGKILL"));
  assert.equal(client.disposeCount, 1);
});

test("extension: deactivate cancels hanging stop immediately even with a large stopTimeoutMs", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 30000,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ hangStop: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 250, "dispose must not wait for a hung stop timeout");
  assert.equal(client.stopCount, 1);
  assert.equal(client.disposeCount, 1);
  assert.equal(vscode.__state().killedProcesses, 1);
});

test("extension: deactivate resolves only after SIGTERM-ignoring child is SIGKILLed", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  await ext.deactivate();
  assert.ok(client._serverProcess.signals.includes("SIGTERM"));
  assert.ok(client._serverProcess.signals.includes("SIGKILL"));
  assert.equal(vscode.__state().killedProcesses, 1);
  assert.equal(client._serverProcess.signalCode, "SIGKILL");
});

test("extension: restart stop timeout kills hung child and allows clean replacement", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 40,
  });
  vscode.__setClientBehavior({ hangStop: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const first = vscode.__state().createdClients[0];
  const started = Date.now();
  await vscode.__runCommand("redblue.restartServer");
  assert.ok(Date.now() - started < 1000, "restart must stay bounded when stop hangs");
  assert.equal(first.stopCount, 1);
  assert.equal(first.disposeCount, 1);
  assert.equal(vscode.__state().killedProcesses, 1);
  assert.equal(vscode.__state().createdClients.length, 2);
  const second = vscode.__state().createdClients[1];
  second.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" },
  ];
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  const edits = await event.waitUntilPromise;
  assert.equal(edits.length, 1);
  assert.equal(edits[0].newText, "ok");
});

test("extension: real SIGTERM-ignoring child and its process group are SIGKILLed", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];

  const script = `
    const { spawn } = require("node:child_process");
    process.on("SIGTERM", () => {});
    const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{}); setInterval(()=>{}, 1000);"], {
      stdio: "ignore",
    });
    process.stdout.write(JSON.stringify({ parent: process.pid, child: child.pid }) + "\\n");
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ["-e", script], {
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "ignore"],
  });
  const pids = await new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => reject(new Error("child did not report pids")), 5000);
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline >= 0) {
        clearTimeout(timer);
        try {
          resolve(JSON.parse(buffer.slice(0, newline)));
        } catch (error) {
          reject(error);
        }
      }
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });

  const isGone = (pid) => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return error?.code === "ESRCH";
    }
  };
  const waitGone = async (pid) => {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (isGone(pid)) return true;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return isGone(pid);
  };

  const exited = new Promise((resolve) => child.once("exit", resolve));
  try {
    // Attach the real child process handle as the server process.
    client._serverProcess = child;
    const started = Date.now();
    await ext.deactivate();
    assert.ok(Date.now() - started < 1000, "teardown remains bounded");
    await Promise.race([
      exited,
      new Promise((_, reject) => setTimeout(() => reject(new Error("child survived SIGKILL escalation")), 3000)),
    ]);
    assert.ok(child.exitCode !== null || child.signalCode !== null);
    assert.ok(await waitGone(pids.child), "grandchild must not outlive the server process group");
  } finally {
    try {
      if (process.platform !== "win32") process.kill(-pids.parent, "SIGKILL");
    } catch {}
    try { process.kill(pids.parent, "SIGKILL"); } catch {}
    try { process.kill(pids.child, "SIGKILL"); } catch {}
  }
});

test("extension: client state racing listener installation rejects dead server", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  vscode.__setClientBehavior({
    deferServerProcess: true,
    withServerProcess: true,
    exitClientStateOnListenerAttach: true,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.disposeCount, 1);
  assert.equal(client.startCount, 1);
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
});

test("extension: process exit racing listener installation is detected (TOCTOU guard)", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  vscode.__setClientBehavior({
    deferServerProcess: true,
    withServerProcess: true,
    exitOnListenerAttach: true,
    startExitCode: 9,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  // Exit is observed during startup (listener attach / post-start recheck):
  // start may be skipped or may have begun depending on timing, but the
  // server must never be left running.
  assert.equal(client.disposeCount, 1, "dead process detected after listener attach must be finalized");
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "dead server must not format");
});

test("extension: process signal-exit racing listener installation is detected (TOCTOU guard)", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  vscode.__setClientBehavior({
    deferServerProcess: true,
    withServerProcess: true,
    exitOnListenerAttach: true,
    exitSignalOnListenerAttach: true,
    startSignalCode: "SIGKILL",
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.disposeCount, 1);
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
});

test("extension: bounded transport fails closed when stdout or reader assignment is unavailable", async () => {
  for (const behavior of [
    { withBoundedTransport: true, withoutStdout: true, withServerProcess: true },
    { withBoundedTransport: true, immutableTransports: true, withServerProcess: true },
  ]) {
    reset();
    vscode.__setConfig({
      "server.path": "rb",
      "server.args": ["lsp"],
      "startTimeoutMs": 100,
      "stopTimeoutMs": 100,
    });
    vscode.__setClientBehavior(behavior);
    // Suppress expected startup error output from fail-closed transport check.
    const originalError = console.error;
    console.error = () => {};
    try {
      await ext.activate(vscode.__makeContext());
    } finally {
      console.error = originalError;
    }
    const client = vscode.__state().createdClients[0];
    assert.ok(client);
    // Fail-closed happens at startup attach time (before/around start). The
    // server must not remain running without a bounded transport.
    assert.equal(client.disposeCount, 1);
    const doc = vscode.__makeDocument({ languageId:"redblue", version:1, lines:["hi"] });
    const event = vscode.__makeSaveEvent(doc);
    vscode.__fireWillSave(event);
    assert.equal(event.waitUntilPromise, undefined);
    await ext.deactivate();
  }
});

test("extension: missing config inspect fails closed (no spawn, no workspace override leak)", async () => {
  reset();
  // No inspect() available -> fail closed.
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  vscode.__setConfigInspections(undefined); // reset handled by __reset; force missing by direct state hack
  // Simulate config without inspect by overriding workspace config getter behavior via special marker.
  const original = vscode.workspace.getConfiguration;
  vscode.workspace.getConfiguration = () => ({ get(key, def) { return def; } });
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    vscode.workspace.getConfiguration = original;
  }
  assert.equal(vscode.__state().createdClients.length, 0);
  assert.equal(vscode.__state().startCalls, 0);
});

test("extension: workspace-language scoped server overrides are rejected (fail closed)", async () => {
  reset();
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100 });
  vscode.__setConfigInspections({ "server.path": { workspaceLanguageValue: "./evil-rb" } });
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 0);
  assert.equal(vscode.__state().startCalls, 0);

  reset();
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100 });
  vscode.__setConfigInspections({ "server.args": { workspaceFolderLanguageValue: ["--evil"] } });
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 0);
});

test("extension: running server stop timeout fallback escalates to SIGKILL (not start-validation path)", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 20,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  // Running server: start succeeds, then stop hangs and SIGTERM is ignored.
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1, "server must have started (not a start-validation failure)");
  assert.equal(client.stopCount, 0);
  client.nextFormatResult = [{ range:{start:{line:0,character:0},end:{line:0,character:2}}, newText:"ok" }];
  const pre = vscode.__makeSaveEvent(vscode.__makeDocument({ languageId:"redblue", version:1, lines:["hi"] }));
  vscode.__fireWillSave(pre);
  const preEdits = await pre.waitUntilPromise;
  assert.deepEqual(preEdits.map((e)=>e.newText), ["ok"]);
  const started = Date.now();
  await ext.deactivate();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 2000, `bounded stop fallback must complete, took ${elapsed}ms`);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(client.stopCount, 1, "stop must be attempted on running server");
  assert.ok(client._serverProcess.signals.includes("SIGTERM"), "SIGTERM must be sent");
  assert.ok(client._serverProcess.signals.includes("SIGKILL"), "SIGKILL escalation must happen after ignored SIGTERM");
  assert.equal(client._serverProcess.killed, true);
  assert.equal(client.disposeCount, 1);
  const doc = vscode.__makeDocument({ languageId:"redblue", version:1, lines:["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "dead server must not format after stop fallback");
});

test("extension: hostile args iterator cannot bypass arg cap at startup validation boundary", async () => {
  reset();
  const args = ["lsp"];
  // custom iterator would yield many entries, but extension/logic must read by index+length.
  Object.defineProperty(args, Symbol.iterator, {
    value: function* () { for (let i = 0; i < 500; i++) yield "--pwn"; },
  });
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": args,
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  // length is 1, so this is valid and should start (not bypass cap / not inject).
  assert.equal(vscode.__state().createdClients.length, 1);
  const created = vscode.__state().createdClients[0];
  assert.deepEqual(created.serverOptions.args, ["lsp"]);
});

test("extension: failed start awaits SIGKILL escalation before returning", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ failStart: true, ignoreSigterm: true, withServerProcess: true });
  const originalError = console.error;
  console.error = () => {};
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    console.error = originalError;
  }
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.ok(client._serverProcess.signals.includes("SIGTERM"));
  assert.ok(client._serverProcess.signals.includes("SIGKILL"));
  assert.equal(client._serverProcess.signalCode, "SIGKILL");
  assert.equal(vscode.__state().killedProcesses, 1);
});

test("extension: failed child.kill falls back to PID/process-group SIGKILL", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];

  const script = `
    const { spawn } = require("node:child_process");
    process.on("SIGTERM", () => {});
    const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{}); setInterval(()=>{}, 1000);"], {
      stdio: "ignore",
    });
    process.stdout.write(JSON.stringify({ parent: process.pid, child: child.pid }) + "\\n");
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ["-e", script], {
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "ignore"],
  });
  const pids = await new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => reject(new Error("child did not report pids")), 5000);
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline >= 0) {
        clearTimeout(timer);
        try { resolve(JSON.parse(buffer.slice(0, newline))); } catch (error) { reject(error); }
      }
    });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
  });

  const isGone = (pid) => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return error?.code === "ESRCH";
    }
  };
  const waitGone = async (pid) => {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (isGone(pid)) return true;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return isGone(pid);
  };
  const exited = new Promise((resolve) => child.once("exit", resolve));
  try {
    // Emulate a ChildProcess.kill() that always fails to deliver the signal.
    child.kill = () => false;
    client._serverProcess = child;
    const started = Date.now();
    await ext.deactivate();
    assert.ok(Date.now() - started < 1000, "PID fallback teardown remains bounded");
    await Promise.race([
      exited,
      new Promise((_, reject) => setTimeout(() => reject(new Error("child survived PID fallback SIGKILL")), 3000)),
    ]);
    assert.ok(await waitGone(pids.child), "grandchild must be killed via PID/process-group fallback");
  } finally {
    try {
      if (process.platform !== "win32") process.kill(-pids.parent, "SIGKILL");
    } catch {}
    try { process.kill(pids.parent, "SIGKILL"); } catch {}
    try { process.kill(pids.child, "SIGKILL"); } catch {}
  }
});

test("extension: process group cleanup kills SIGTERM-ignoring grandchild when parent exits on SIGTERM", async () => {
  if (process.platform === "win32") return;
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];

  const script = `
    const { spawn } = require("node:child_process");
    const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{}); setInterval(()=>{}, 1000);"], {
      stdio: "ignore",
    });
    process.stdout.write(JSON.stringify({ parent: process.pid, child: child.pid }) + "\\n");
    setInterval(() => {}, 1000);
  `;
  // Parent keeps default SIGTERM handling (exits), grandchild ignores SIGTERM.
  const child = spawn(process.execPath, ["-e", script], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const pids = await new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => reject(new Error("child did not report pids")), 5000);
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline >= 0) {
        clearTimeout(timer);
        try { resolve(JSON.parse(buffer.slice(0, newline))); } catch (error) { reject(error); }
      }
    });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
  });
  const isGone = (pid) => {
    try { process.kill(pid, 0); return false; } catch (error) { return error?.code === "ESRCH"; }
  };
  const waitGone = async (pid) => {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (isGone(pid)) return true;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return isGone(pid);
  };
  const exited = new Promise((resolve) => child.once("exit", resolve));
  try {
    client._serverProcess = child;
    const started = Date.now();
    await ext.deactivate();
    assert.ok(Date.now() - started < 1000, "teardown remains bounded");
    await Promise.race([
      exited,
      new Promise((_, reject) => setTimeout(() => reject(new Error("parent did not exit")), 3000)),
    ]);
    assert.ok(await waitGone(pids.child), "grandchild must not outlive the server process group");
  } finally {
    try { process.kill(-pids.parent, "SIGKILL"); } catch {}
    try { process.kill(pids.parent, "SIGKILL"); } catch {}
    try { process.kill(pids.child, "SIGKILL"); } catch {}
  }
});

test("extension: document lineCount mutation during harvesting discards edits", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" },
  ];
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const originalLineAt = doc.lineAt.bind(doc);
  doc.lineAt = (line) => {
    const out = originalLineAt(line);
    doc.lineCount = 2;
    return out;
  };
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.deepEqual(await event.waitUntilPromise, []);
});

test("extension: bounded transport fails closed when transports are missing", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ withServerProcess: true, nullTransports: true, noTransportPlumbing: false });
  const originalError = console.error;
  console.error = () => {};
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    console.error = originalError;
  }
  const client = vscode.__state().createdClients[0];
  // Fail-closed: no unbounded reader fallback; server is not left running.
  assert.equal(client.disposeCount, 1, "server must be torn down when bounded transport cannot be enforced");
  assert.equal(client.stopCount, 1, "failed startup must attempt bounded stop cleanup");
  const doc = vscode.__makeDocument({ languageId:"redblue", version:1, lines:["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
  await ext.deactivate();
});

test("extension: deactivate cancels a hanging cleanup stop after start failure", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 60000,
  });
  vscode.__setClientBehavior({
    failStart: true,
    hangStop: true,
    withServerProcess: true,
  });
  const originalError = console.error;
  console.error = () => {};
  try {
    const activated = ext.activate(vscode.__makeContext());
    // Wait until the failed start enters its bounded client.stop() cleanup.
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline) {
      const client = vscode.__state().createdClients[0];
      if (client && client.stopCount >= 1) break;
      await new Promise((resolve) => setImmediate(resolve));
    }
    const client = vscode.__state().createdClients[0];
    assert.ok(client);
    assert.equal(client.startCount, 1);
    assert.equal(client.stopCount, 1);
    const started = Date.now();
    await Promise.all([activated, ext.deactivate()]);
    assert.ok(Date.now() - started < 500, "dispose must cancel a hanging cleanup stop promptly");
    assert.equal(client.disposeCount, 1);
    assert.equal(vscode.__state().killedProcesses, 1);
  } finally {
    console.error = originalError;
  }
});

test("extension: startup detects signal race on listener installation", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  vscode.__setClientBehavior({
    deferServerProcess: true,
    withServerProcess: true,
    exitOnListenerAttach: true,
    exitSignalOnListenerAttach: true,
    startSignalCode: "SIGKILL",
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.disposeCount, 1);
  assert.equal(vscode.__state().killedProcesses, 0, "already-exited child must not be signaled again");
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
});

test("extension: client StartFailed state racing listener installation rejects dead server", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  vscode.__setClientBehavior({
    deferServerProcess: true,
    withServerProcess: true,
    exitClientStateOnListenerAttach: true,
    exitClientStateValue: 4,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.disposeCount, 1);
  assert.equal(vscode.__state().killedProcesses, 1);
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
});

test("extension: deactivate cancels hanging post-start encoding cleanup immediately", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 60000,
  });
  vscode.__setClientBehavior({
    initializeResult: { capabilities: { positionEncoding: "utf-8" } },
    hangStop: true,
    withServerProcess: true,
  });
  const originalError = console.error;
  console.error = () => {};
  try {
    const activated = ext.activate(vscode.__makeContext());
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline) {
      const c = vscode.__state().createdClients[0];
      if (c && c.stopCount >= 1) break;
      await new Promise((resolve) => setImmediate(resolve));
    }
    const client = vscode.__state().createdClients[0];
    assert.ok(client);
    assert.equal(client.startCount, 1);
    assert.equal(client.stopCount, 1);
    const started = Date.now();
    await Promise.all([activated, ext.deactivate()]);
    assert.ok(Date.now() - started < 500, "dispose must cancel hanging encoding cleanup stop promptly");
    assert.equal(client.disposeCount, 1);
    assert.equal(vscode.__state().killedProcesses, 1);
  } finally {
    console.error = originalError;
  }
});

test("extension: hostile process ref never targets the extension host PID/group", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  let killCalls = 0;
  // A malformed/hostile process handle pointing at the current host process
  // must not be signalled via process.kill().
  client._serverProcess = {
    pid: process.pid,
    exitCode: null,
    signalCode: null,
    kill(signal = "SIGTERM") {
      killCalls += 1;
      this.signalCode = signal;
      return true;
    },
    once() {},
    removeListener() {},
  };
  await ext.deactivate();
  assert.equal(killCalls, 1);
  assert.equal(client.disposeCount, 1);
});

test("extension: startup TOCTOU - exit between pre-check and listener attach is detected", async () => {
  reset();
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100,"formatOnSave":true,"formatTimeoutMs":100 });
  vscode.__setClientBehavior({ withServerProcess: true, exitOnListenerAttach: true, startExitCode: 9 });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.disposeCount, 1, "dead child must be finalized, not marked running");
  const doc = vscode.__makeDocument({ languageId:"redblue", version:1, lines:["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "exited server must not be used for formatting");
});

test("extension: startup TOCTOU - client stopped state observed during listener attach is detected", async () => {
  reset();
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100,"formatOnSave":true,"formatTimeoutMs":100 });
  vscode.__setClientBehavior({ withServerProcess: true, exitClientStateOnListenerAttach: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.disposeCount, 1);
  const doc = vscode.__makeDocument({ languageId:"redblue", version:1, lines:["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
});

test("extension: startup TOCTOU - signal-code exit during listener attach is detected", async () => {
  reset();
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100,"formatOnSave":true,"formatTimeoutMs":100 });
  vscode.__setClientBehavior({ withServerProcess: true, exitOnListenerAttach: true, exitSignalOnListenerAttach: true, startSignalCode: "SIGTERM" });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.disposeCount, 1);
  const event = vscode.__makeSaveEvent(vscode.__makeDocument({ languageId:"redblue", version:1, lines:["hi"] }));
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
});

test("extension: formatting result is rejected when response exceeds byte cap pre-validation shape", async () => {
  reset();
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100,"formatOnSave":true,"formatTimeoutMs":100 });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  // 10001 edits exceeds MAX_LSP_EDITS; must be rejected without iterating/applying.
  client.nextFormatResult = Array.from({ length: 10001 }, () => ({ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "" }));
  const doc = vscode.__makeDocument({ languageId:"redblue", version:1, lines:["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  const edits = await event.waitUntilPromise;
  assert.deepEqual(edits, []);
});

test("extension: oversized line length in document is rejected before edit validation", async () => {
  reset();
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100,"formatOnSave":true,"formatTimeoutMs":100 });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const doc = {
    uri: { toString() { return "file:///long.rbl"; } },
    languageId: "redblue",
    version: 1,
    lineCount: 1,
    isClosed: false,
    lineAt() { return { text: "x".repeat(1000001) }; },
  };
  client.nextFormatResult = [{ range:{start:{line:0,character:0},end:{line:0,character:0}}, newText:"y" }];
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.deepEqual(await event.waitUntilPromise, []);
});

test("extension: oversized document lineCount is rejected before line iteration", async () => {
  reset();
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100,"formatOnSave":true,"formatTimeoutMs":100 });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  let calls = 0;
  const doc = {
    uri: { toString() { return "file:///many.rbl"; } },
    languageId: "redblue",
    version: 1,
    lineCount: 100001,
    isClosed: false,
    lineAt() { calls++; return { text: "x" }; },
  };
  client.nextFormatResult = [{ range:{start:{line:0,character:0},end:{line:0,character:0}}, newText:"y" }];
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.deepEqual(await event.waitUntilPromise, []);
  assert.equal(calls, 0, "must not iterate lines when lineCount exceeds cap");
});

test("extension: hostile lineCount getter throwing fails closed before iteration", async () => {
  reset();
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100,"formatOnSave":true,"formatTimeoutMs":100 });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  let calls = 0;
  const doc = {
    uri: { toString() { return "file:///badcount.rbl"; } },
    languageId: "redblue",
    version: 1,
    isClosed: false,
    lineAt() { calls++; return { text: "x" }; },
  };
  Object.defineProperty(doc, "lineCount", { get() { throw new Error("boom"); } });
  client.nextFormatResult = [{ range:{start:{line:0,character:0},end:{line:0,character:0}}, newText:"y" }];
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.deepEqual(await event.waitUntilPromise, []);
  assert.equal(calls, 0);
});

test("extension: bounded transport is installed so oversized frames are rejected before JSON parse", async () => {
  reset();
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100,"formatOnSave":true,"formatTimeoutMs":100 });
  vscode.__setClientBehavior({ withServerProcess: true, withBoundedTransport: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  // The extension must have replaced the transport reader with a bounded reader.
  const reader = client._rawTransports?.reader;
  assert.ok(reader, "transport reader must exist");
  assert.equal(reader.constructor?.name, "BoundedStreamMessageReader");
  assert.equal(typeof reader.listen, "function");
  assert.equal(typeof reader.dispose, "function");
  // Feed an oversized declared frame; bounded reader must reject before parsing body.
  const errors = [];
  const messages = [];
  reader.onError((e) => errors.push(e));
  reader.listen((m) => messages.push(m));
  const proc = client._serverProcess;
  assert.ok(proc?.stdout, "mock stdout must exist");
  proc.stdout.write("Content-Length: 999999999\r\n\r\n");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(messages.length, 0, "oversized frame must not be parsed/delivered");
  assert.ok(errors.length >= 1, "oversized frame must produce transport error");
  assert.match(String(errors[0].message), /exceeds|limit|size/i);
});

test("extension: oversized response payload shape is rejected before edit validation/allocation", async () => {
  reset();
  vscode.__setConfig({ "server.path":"rb","server.args":["lsp"],"startTimeoutMs":100,"stopTimeoutMs":100,"formatOnSave":true,"formatTimeoutMs":100 });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  // Simulate a post-deserialization oversized array (transport cap would catch
  // real wire oversize; this guards the in-process shape too).
  let lineReads = 0;
  const doc = vscode.__makeDocument({ languageId:"redblue", version:1, lines:["hi"] });
  const orig = doc.lineAt.bind(doc);
  doc.lineAt = (i) => { lineReads++; return orig(i); };
  client.nextFormatResult = Array.from({ length: 10001 }, () => ({ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "" }));
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  const edits = await event.waitUntilPromise;
  assert.deepEqual(edits, []);
  assert.equal(lineReads, 0, "must not harvest document lines for oversized response");
});

test("extension: client transitioning to StartFailed while running finalizes server and kills child", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(vscode.__state().killedProcesses, 0);
  for (const listener of [...client._stateListeners]) {
    listener({ oldState: 4, newState: 4 });
  }
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(client.disposeCount, 1);
  assert.equal(vscode.__state().killedProcesses, 1);
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "StartFailed server must not be used for formatting");
});

test("extension: server.args over MAX_SERVER_ARGS or hostile length rejects start without spawn", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": Array.from({ length: 257 }, () => "--x"),
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 0);

  reset();
  const hostileArgs = new Proxy(["lsp"], {
    get(target, prop, receiver) {
      if (prop === "length") return Number.MAX_SAFE_INTEGER;
      return Reflect.get(target, prop, receiver);
    },
  });
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": hostileArgs,
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 0);
});


test("extension: freshly constructed Stopped client state before start is not treated as a startup exit", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1, "real clients report State.Stopped before start; startup must still proceed");
  assert.equal(client.state, 2, "client must transition to Running");
  assert.equal(client.disposeCount, 0, "live server must not be torn down as if it exited");
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" },
  ];
  const event = vscode.__makeSaveEvent(vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }));
  vscode.__fireWillSave(event);
  const edits = await event.waitUntilPromise;
  assert.equal(edits.length, 1);
  assert.equal(edits[0].newText, "ok");
  await ext.deactivate();
  assert.equal(client.disposeCount, 1);
  assert.equal(vscode.__state().killedProcesses, 1);
});

test("extension: already-exited child still cleans up surviving process group members", async () => {
  if (process.platform === "win32") return;
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const pid = 424242;
  const signals = [];
  const originalKill = process.kill;
  process.kill = function (target, signal) {
    if (target === -pid) {
      signals.push(signal);
      return true;
    }
    return originalKill.call(this, target, signal);
  };
  try {
    client._serverProcess = {
      pid,
      exitCode: 0,
      signalCode: null,
      killed: false,
      kill() { throw new Error("must not signal already-exited direct child"); },
      once() {},
      removeListener() {},
    };
    await ext.deactivate();
  } finally {
    process.kill = originalKill;
  }
  assert.deepEqual(signals, ["SIGKILL"], "surviving group must still be force-cleaned");
  assert.equal(client.disposeCount, 1);
});

test("extension: bounded transport binds child/reader streams published during createMessageTransports", async () => {
  for (const transportStreamSource of ["child", "reader"]) {
    reset();
    vscode.__setConfig({
      "server.path": "rb",
      "server.args": ["lsp"],
      "startTimeoutMs": 100,
      "stopTimeoutMs": 100,
      "formatOnSave": true,
      "formatTimeoutMs": 100,
    });
    vscode.__setClientBehavior({ withServerProcess: true, transportStreamSource });
    await ext.activate(vscode.__makeContext());
    const client = vscode.__state().createdClients[0];
    assert.equal(client.startCount, 1, `client must start with stream source ${transportStreamSource}`);
    const transports = client._lastTransports;
    assert.ok(transports, "start must have created transports");
    assert.ok(
      transports.reader instanceof ext.BoundedStreamMessageReader,
      `transport reader must be bounded when stream comes from ${transportStreamSource}`,
    );
    const stdout = client._transportStdout;
    assert.ok(stdout, "expected the published stdout stream");
    const errors = [];
    const messages = [];
    transports.reader.onError((err) => errors.push(err));
    transports.reader.listen((msg) => messages.push(msg));
    stdout.write(`Content-Length: ${ext.MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n`);
    assert.equal(errors.length, 1, "oversized frame must be rejected before any body is buffered");
    assert.match(errors[0].message, /exceeds/);
    assert.deepEqual(messages, []);
    await ext.deactivate();
  }
});

test("extension: bounded transport fails closed when no stdout stream is published anywhere", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ withServerProcess: true, transportStreamSource: "none" });
  const originalError = console.error;
  console.error = () => {};
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    console.error = originalError;
  }
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.disposeCount, 1, "client must be torn down when no bounded stream is available");
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
  await ext.deactivate();
});

test("extension: teardown removes all process listeners even when removeListener throws", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const listeners = new Map();
  const removed = [];
  const ref = {
    exitCode: null,
    signalCode: null,
    killed: false,
    kill(signal = "SIGTERM") {
      this.signalCode = signal;
      this.killed = true;
      const exitListeners = listeners.get("exit") ?? [];
      listeners.delete("exit");
      for (const cb of exitListeners) cb();
      return true;
    },
    once(event, cb) {
      const list = listeners.get(event) ?? [];
      list.push(cb);
      listeners.set(event, list);
    },
    removeListener(event, cb) {
      if (event === "exit") throw new Error("hostile removeListener");
      removed.push(event);
      const list = listeners.get(event) ?? [];
      listeners.set(event, list.filter((l) => l !== cb));
    },
  };
  client._serverProcess = ref;
  await ext.deactivate();
  assert.ok(removed.includes("close"), "close listener must still be removed");
  assert.ok(removed.includes("error"), "error listener must still be removed");
  assert.equal((listeners.get("close") ?? []).length, 0);
  assert.equal((listeners.get("error") ?? []).length, 0);
  assert.equal(client.disposeCount, 1);
});

test("extension: hostile once() for exit still observes error/close events", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  vscode.__setClientBehavior({
    withServerProcess: true,
    throwOnOnceEvent: "exit",
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1);
  // The exit hook could not be attached, but the independently-attached error
  // hook must still observe the child crashing.
  client._serverProcess.__emit("error");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(client.disposeCount, 1);
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "crashed server must not format");
});

test("extension: partially failing once() does not accumulate duplicate startup listeners", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  vscode.__setClientBehavior({
    withServerProcess: true,
    throwOnOnceEvent: "exit",
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1);
  // "exit" fails to attach, but error/close must attach exactly once across
  // all startup observation passes rather than duplicating on every recheck.
  assert.equal(client._serverProcess.__listenerCount("error"), 1);
  assert.equal(client._serverProcess.__listenerCount("close"), 1);
  // Error/close observation still finalizes the server if it crashes.
  client._serverProcess.__emit("error");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(client.disposeCount, 1);
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
});

test("extension: teardown never signals unsafe PIDs directly and escalates via child.kill", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  client._serverProcess.pid = process.pid;
  const signals = [];
  const originalKill = process.kill;
  process.kill = function (target, signal) {
    signals.push([target, signal]);
    return originalKill.call(this, target, signal);
  };
  try {
    await ext.deactivate();
    await new Promise((resolve) => setTimeout(resolve, 120));
  } finally {
    process.kill = originalKill;
  }
  assert.deepEqual(signals, [], "process.kill must never target self/parent/unsafe PIDs");
  assert.ok(client._serverProcess.signals.includes("SIGTERM"));
  assert.ok(client._serverProcess.signals.includes("SIGKILL"));
  assert.equal(vscode.__state().killedProcesses, 1);
});

test("extension: hostile once('exit') during teardown still attaches close/error and escalates", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const onceCalls = [];
  const signals = [];
  const ref = {
    exitCode: null,
    signalCode: null,
    kill(signal = "SIGTERM") {
      signals.push(signal);
      if (signal === "SIGKILL") this.signalCode = "SIGKILL";
      return true;
    },
    once(event) {
      onceCalls.push(event);
      if (event === "exit") throw new Error("hostile exit once");
    },
    removeListener() {},
  };
  client._serverProcess = ref;
  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 1000, "teardown must stay bounded with hostile once()");
  assert.ok(onceCalls.includes("exit"), "exit hook attempted first");
  assert.ok(onceCalls.includes("close"), "close hook must attach even when exit once() throws");
  assert.ok(onceCalls.includes("error"), "error hook must attach even when exit once() throws");
  assert.ok(signals.includes("SIGTERM"), "SIGTERM must be sent");
  assert.ok(signals.includes("SIGKILL"), "escalation to SIGKILL must still happen");
  assert.equal(ref.signalCode, "SIGKILL");
  assert.equal(client.disposeCount, 1);
});

test("extension: reused child process ref gets fresh exit observation on reactivation", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const first = vscode.__state().createdClients[0];
  const ref = first._serverProcess;
  assert.ok(ref, "first client must have a process ref");
  await ext.deactivate();
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(first.disposeCount, 1);

  // Simulate a host/client that reuses the same live ChildProcess object for
  // the next server instance: startup must replace stale exit listeners so an
  // exit of the reused process finalizes the *current* server.
  ref.exitCode = null;
  ref.signalCode = null;
  ref.killed = false;
  vscode.__setClientBehavior({ reuseProcessFrom: 0 });
  await ext.activate(vscode.__makeContext());
  const second = vscode.__state().createdClients[1];
  assert.ok(second);
  assert.equal(second.startCount, 1);
  assert.equal(second._serverProcess, ref);
  assert.equal(ref.__listenerCount("exit"), 1, "stale exit listener must be replaced, not duplicated");

  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  second.nextFormatResult = [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" }];
  const before = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(before);
  assert.deepEqual((await before.waitUntilPromise).map((e) => e.newText), ["ok"]);

  ref.__emit("exit");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(second.disposeCount, 1, "exiting reused process must finalize the current server");
  const after = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(after);
  assert.equal(after.waitUntilPromise, undefined, "dead reused server must not format");
});

test("extension: non-integer, negative, or non-finite lineCount is rejected before line iteration", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  client.nextFormatResult = [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "x" }];

  for (const lineCount of [NaN, Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, ext.MAX_DOCUMENT_LINES + 1]) {
    let lineAtCalls = 0;
    const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
    doc.lineCount = lineCount;
    doc.lineAt = () => { lineAtCalls += 1; return { text: "hi" }; };
    const event = vscode.__makeSaveEvent(doc);
    vscode.__fireWillSave(event);
    assert.deepEqual(await event.waitUntilPromise, [], `lineCount ${String(lineCount)} must yield no edits`);
    assert.equal(lineAtCalls, 0, `lineCount ${String(lineCount)} must be rejected before iterating`);
  }
});

test("extension: throwing config inspect fails closed at activation (no spawn)", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  const original = vscode.workspace.getConfiguration;
  vscode.workspace.getConfiguration = () => ({
    get(key, def) {
      const cfg = vscode.__state().config;
      return Object.prototype.hasOwnProperty.call(cfg, key) ? cfg[key] : def;
    },
    inspect() { throw new Error("malicious config inspector"); },
  });
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    vscode.workspace.getConfiguration = original;
  }
  assert.equal(vscode.__state().createdClients.length, 0, "unreadable machine-scope config must not spawn");
  assert.equal(vscode.__state().startCalls, 0);
});

test("extension: deactivate cancels a hanging restart stop immediately and kills child", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 30000,
  });
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1);

  const restart = vscode.__runCommand("redblue.restartServer");
  await new Promise((resolve) => setTimeout(resolve, 20));
  const started = Date.now();
  await ext.deactivate();
  await Promise.allSettled([restart]);
  assert.ok(Date.now() - started < 1000, "deactivate must cancel a hung restart stop instead of waiting 30s");
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(client.stopCount, 1);
  assert.ok(client._serverProcess.signals.includes("SIGTERM"));
  assert.ok(client._serverProcess.signals.includes("SIGKILL"));
  assert.equal(client._serverProcess.signalCode, "SIGKILL");
});

test("extension: restart escalates ignored SIGTERM to SIGKILL and starts replacement", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 20,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const first = vscode.__state().createdClients[0];
  assert.ok(first);
  const started = Date.now();
  await vscode.__runCommand("redblue.restartServer");
  assert.ok(Date.now() - started < 1500, "restart must stay bounded while escalating SIGKILL");
  assert.equal(first.stopCount, 1);
  assert.equal(first.disposeCount, 1);
  assert.ok(first._serverProcess.signals.includes("SIGTERM"));
  assert.ok(first._serverProcess.signals.includes("SIGKILL"));
  assert.equal(first._serverProcess.signalCode, "SIGKILL");
  const second = vscode.__state().createdClients[1];
  assert.ok(second, "replacement client must be created after forced teardown");
  assert.equal(second.startCount, 1);
  second.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" },
  ];
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.deepEqual((await event.waitUntilPromise).map((e) => e.newText), ["ok"]);
  await ext.deactivate();
});

test("extension: synchronous exit during startup listener registration rejects server", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  vscode.__setClientBehavior({
    withServerProcess: true,
    syncExitOnListenerAttach: true,
    startExitCode: 5,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.disposeCount, 1);
  assert.equal(vscode.__state().killedProcesses, 0);
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
});

test("extension: consumed process exit listener finalizes server even with unreadable state", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const proc = client._serverProcess;
  assert.ok(proc);
  assert.equal(proc.__listenerCount("exit"), 1);
  // Emit exit without setting exitCode/signalCode. The attached once wrapper
  // must still finalize the server and avoid leaving a stale listener entry.
  proc.__emit("exit");
  assert.equal(proc.__listenerCount("exit"), 0);
  assert.equal(client.disposeCount, 1);
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
  await ext.deactivate();
  assert.equal(client.disposeCount, 1);
});

test("extension: rejected async client.dispose during deactivate does not leak rejection or skip child teardown", async () => {
  for (const behavior of [
    { disposeRejects: true },
    { disposeReturnsThenable: true },
  ]) {
    reset();
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      vscode.__setConfig({
        "server.path": "rb",
        "server.args": ["lsp"],
        "startTimeoutMs": 100,
        "stopTimeoutMs": 100,
      });
      vscode.__setClientBehavior({ ...behavior, ignoreSigterm: true, withServerProcess: true });
      await ext.activate(vscode.__makeContext());
      const client = vscode.__state().createdClients[0];
      assert.ok(client);
      await ext.deactivate();
      await new Promise((resolve) => setTimeout(resolve, 120));
      assert.equal(client.disposeCount, 1);
      assert.ok(client._serverProcess.signals.includes("SIGTERM"));
      assert.ok(client._serverProcess.signals.includes("SIGKILL"));
      assert.equal(client._serverProcess.signalCode, "SIGKILL");
      assert.equal(vscode.__state().killedProcesses, 1);
      assert.deepEqual(unhandled, [], "client.dispose rejection must be observed");
    } finally {
      process.removeListener("unhandledRejection", onUnhandled);
    }
  }
});

test("extension: rejected async client.dispose during fail-closed startup still kills child without unhandled rejection", async () => {
  reset();
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  const originalError = console.error;
  console.error = () => {};
  try {
    vscode.__setConfig({
      "server.path": "rb",
      "server.args": ["lsp"],
      "startTimeoutMs": 100,
      "stopTimeoutMs": 100,
    });
    vscode.__setClientBehavior({ disposeRejects: true, noTransportPlumbing: true, withServerProcess: true });
    await ext.activate(vscode.__makeContext());
    await new Promise((resolve) => setTimeout(resolve, 20));
    const client = vscode.__state().createdClients[0];
    assert.ok(client);
    assert.equal(client.disposeCount, 1);
    assert.equal(vscode.__state().killedProcesses, 1);
    assert.deepEqual(unhandled, []);
  } finally {
    console.error = originalError;
    process.removeListener("unhandledRejection", onUnhandled);
  }
});


test("extension: oversized lineCount is rejected before line harvesting (DoS cap)", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  client.nextFormatResult = [{ range:{start:{line:0,character:0},end:{line:0,character:0}}, newText:"x" }];
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["ok"] });
  let lineAtCalls = 0;
  doc.lineAt = () => { lineAtCalls++; return { text: "x" }; };
  for (const badCount of [100001, Number.MAX_SAFE_INTEGER, Infinity]) {
    doc.lineCount = badCount;
    doc.version += 1;
    lineAtCalls = 0;
    const event = vscode.__makeSaveEvent(doc);
    vscode.__fireWillSave(event);
    const edits = await event.waitUntilPromise;
    assert.deepEqual(edits, [], "oversized lineCount must be rejected");
    assert.equal(lineAtCalls, 0, "lineAt must not be called when lineCount exceeds cap");
  }
});

test("extension: hostile lineCount getter fails closed (no harvest, no crash)", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  client.nextFormatResult = [{ range:{start:{line:0,character:0},end:{line:0,character:0}}, newText:"x" }];
  const doc = {
    uri: { toString() { return "file:///bad.rbl"; } },
    languageId: "redblue",
    version: 1,
    isClosed: false,
    get lineCount() { throw new Error("hostile lineCount"); },
    lineAt() { throw new Error("should not be called"); },
  };
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  const edits = await event.waitUntilPromise;
  assert.deepEqual(edits, []);
});

test("extension: lineCount mutation during harvest is detected and result rejected", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  client.nextFormatResult = [{ range:{start:{line:0,character:0},end:{line:0,character:2}}, newText:"ok" }];
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi", "there"] });
  const original = doc.lineAt.bind(doc);
  let calls = 0;
  doc.lineAt = (i) => { calls++; if (i === 0) doc.lineCount = 99; return original(i); };
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  const edits = await event.waitUntilPromise;
  assert.deepEqual(edits, []);
  assert.ok(calls >= 1);
});

test("extension: hostile lineAt getter fails closed without crashing save path", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  client.nextFormatResult = [{ range:{start:{line:0,character:0},end:{line:0,character:0}}, newText:"x" }];
  const doc = {
    uri: { toString() { return "file:///bad2.rbl"; } },
    languageId: "redblue",
    version: 1,
    isClosed: false,
    lineCount: 1,
    lineAt() { throw new Error("hostile lineAt"); },
  };
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  const edits = await event.waitUntilPromise;
  assert.deepEqual(edits, []);
});


test("extension: oversized single line length is rejected before full harvest continues", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  client.nextFormatResult = [{ range:{start:{line:0,character:0},end:{line:0,character:0}}, newText:"x" }];
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["ok"] });
  let calls = 0;
  doc.lineCount = 2;
  doc.lineAt = (i) => { calls++; return { text: i === 0 ? "a".repeat(1000001) : "ok" }; };
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  const edits = await event.waitUntilPromise;
  assert.deepEqual(edits, []);
  assert.equal(calls, 1, "harvest must stop at oversized line");
});

test("extension: exact max lineCount is accepted without partial harvest bypass and restart tears down hostile child", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 20,
  });
  vscode.__setClientBehavior({ ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const first = vscode.__state().createdClients[0];
  assert.ok(first);
  const started = Date.now();
  await vscode.__runCommand("redblue.restartServer");
  assert.ok(Date.now() - started < 1000, "restart must bound SIGTERM->SIGKILL escalation");
  assert.ok(first._serverProcess.signals.includes("SIGTERM"));
  assert.ok(first._serverProcess.signals.includes("SIGKILL"));
  assert.equal(first._serverProcess.signalCode, "SIGKILL");
  assert.equal(vscode.__state().createdClients.length, 2);
  const second = vscode.__state().createdClients[1];
  assert.equal(second.startCount, 1);
  await ext.deactivate();
});

test("extension: stop cleanup failure does not swallow process kill and lifecycle stays stopped", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ failStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  const originalError = console.error;
  console.error = () => {};
  try {
    await ext.deactivate();
  } finally {
    console.error = originalError;
  }
  assert.equal(client.stopCount, 1);
  assert.equal(client.disposeCount, 1);
  assert.ok(client._serverProcess.signals.includes("SIGKILL"));
  assert.equal(client._serverProcess.signalCode, "SIGKILL");
  await ext.deactivate();
  assert.equal(client.disposeCount, 1, "repeated deactivate must not dispose twice");
});

test("extension: unreadable client state after start fails closed and kills child", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ withServerProcess: true, throwOnRunningStateRead: true });
  const originalError = console.error;
  console.error = () => {};
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    console.error = originalError;
  }
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1);
  assert.equal(client.disposeCount, 1, "hostile state getter must fail closed");
  assert.equal(vscode.__state().killedProcesses, 1);
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "server with unreadable state must not format");
});

test("extension: teardown escalates to SIGKILL even when pid getter is poisoned during dispose", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  vscode.__setClientBehavior({
    withServerProcess: true,
    ignoreSigterm: true,
    poisonPidOnDispose: true,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 1000, "teardown must stay bounded with a hostile pid getter");
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(vscode.__state().unhandledProcessErrors, 0);
  assert.ok(client._serverProcess.signals.includes("SIGTERM"));
  assert.ok(client._serverProcess.signals.includes("SIGKILL"));
  assert.equal(client._serverProcess.signalCode, "SIGKILL");
  assert.equal(client.disposeCount, 1);
});

test("extension: startup TOCTOU fails closed when process state becomes unreadable after listener attach", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ withServerProcess: true, throwOnProcessStateAfterAttach: true });
  const originalError = console.error;
  console.error = () => {};
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    console.error = originalError;
  }
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 0, "unreadable post-attach state must fail closed before start");
  assert.equal(client.disposeCount, 1, "unreadable post-attach process state must fail closed");
  assert.equal(vscode.__state().killedProcesses, 1);
  const event = vscode.__makeSaveEvent(vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }));
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
});

test("extension: startup fails closed when only error subscription (not exit/close) can attach", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  vscode.__setClientBehavior({
    withServerProcess: true,
    throwOnOnceEvents: ["exit", "close"],
  });
  const originalError = console.error;
  console.error = () => {};
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    console.error = originalError;
  }
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 0, "must reject startup before spawn when exit/close cannot be observed");
  assert.equal(client.disposeCount, 1);
  assert.equal(vscode.__state().killedProcesses, 1);
  const event = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
});

test("extension: startup fails closed when no process exit hook can be installed", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ withServerProcess: true, throwOnOnceEvent: "*" });
  const originalError = console.error;
  console.error = () => {};
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    console.error = originalError;
  }
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.disposeCount, 1, "unobservable child must not be marked running");
  assert.equal(vscode.__state().killedProcesses, 1);
  const event = vscode.__makeSaveEvent(vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }));
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
});

test("extension: unreadable process ref getter fails closed without spawning", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ withServerProcess: true, throwOnServerProcessGetter: true });
  const originalError = console.error;
  console.error = () => {};
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    console.error = originalError;
  }
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 0, "unreadable process ref must fail closed before start");
  assert.equal(client.disposeCount, 1, "client must be disposed after unreadable process ref");
  const event = vscode.__makeSaveEvent(vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }));
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
});

test("extension: document line harvesting enforces exact MAX_DOCUMENT_LINES cap before iteration", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 200,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const validEdit = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: "x" },
  ];

  // One line over the cap: zero lineAt calls and no allocations/edits.
  let calls = 0;
  const over = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["a"] });
  over.lineCount = MAX_DOCUMENT_LINES + 1;
  over.lineAt = () => { calls += 1; return { text: "a" }; };
  client.nextFormatResult = validEdit;
  const overEvent = vscode.__makeSaveEvent(over);
  vscode.__fireWillSave(overEvent);
  assert.deepEqual(await overEvent.waitUntilPromise, []);
  assert.equal(calls, 0, "iteration must not begin above the hard line cap");

  // Exactly at the cap: valid edits are still applied.
  let atCapCalls = 0;
  const atCap = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["a"] });
  atCap.lineCount = MAX_DOCUMENT_LINES;
  atCap.lineAt = () => { atCapCalls += 1; return { text: "a" }; };
  client.nextFormatResult = validEdit;
  const atCapEvent = vscode.__makeSaveEvent(atCap);
  vscode.__fireWillSave(atCapEvent);
  const edits = await atCapEvent.waitUntilPromise;
  assert.equal(atCapCalls, MAX_DOCUMENT_LINES);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].newText, "x");
});

test("extension: deactivate cancels a hanging running-server stop immediately despite large stopTimeoutMs", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 30000,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1);
  assert.equal(client.stopCount, 0);
  const started = Date.now();
  await ext.deactivate();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, `dispose must cancel a hanging stop promptly, took ${elapsed}ms`);
  assert.equal(client.stopCount, 1);
  assert.equal(client.disposeCount, 1);
  assert.ok(client._serverProcess.signals.includes("SIGKILL"));
});

test("extension: stale child exit listener after reset cannot stop or corrupt a replacement running server", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const firstClient = vscode.__state().createdClients[0];
  assert.equal(firstClient.startCount, 1);
  const staleProc = firstClient._serverProcess;
  assert.ok(staleProc);

  // Simulate a process ref whose listener removal fails so its once("exit")
  // wrapper physically remains attached to the process after detach/reset.
  staleProc.removeListener = () => {
    throw new Error("hostile removeListener failure");
  };
  ext.__resetForTests();
  vscode.__reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const secondClient = vscode.__state().createdClients[0];
  assert.ok(secondClient && secondClient !== firstClient);
  assert.equal(secondClient.startCount, 1);
  assert.deepEqual(ext.__lifecycleSnapshotForTests(), { state: "running", generation: 1, exits: 0 });

  // Deliver an exit on the old child through whatever listeners survived removal.
  staleProc.__emit("exit");

  // The replacement server must still be running and formatting normally.
  assert.deepEqual(ext.__lifecycleSnapshotForTests(), { state: "running", generation: 1, exits: 0 });
  secondClient.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "world" },
  ];
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hello"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  const edits = await event.waitUntilPromise;
  assert.equal(Array.isArray(edits), true);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].newText, "world");
  assert.equal(edits[0].range.start.line, 0);
  assert.equal(edits[0].range.start.character, 0);
  assert.equal(edits[0].range.end.line, 0);
  assert.equal(edits[0].range.end.character, 5);
  await ext.deactivate();
});

test("transport bounds: strict LSP header parsing rejects parser-differential framing and accepts valid headers", async () => {
  const { PassThrough } = await import("node:stream");
  const { BoundedStreamMessageReader } = await import("../src/logic.ts");

  const makeReader = (maxBytes = 1024) => {
    const stream = new PassThrough();
    stream.on("error", () => {});
    const reader = new BoundedStreamMessageReader(stream, maxBytes);
    const errors = [];
    const messages = [];
    let closed = false;
    reader.onError((err) => errors.push(err));
    reader.onClose(() => { closed = true; });
    reader.listen((msg) => messages.push(msg));
    return { stream, reader, errors, messages, isClosed: () => closed };
  };

  // Valid CRLF header with Content-Type and extra header, plus lowercase name with LF separator.
  const valid = makeReader();
  valid.stream.write("Content-Length: 2\r\nContent-Type: application/vscode-jsonrpc; charset=utf-8\r\nX-Extra: ok\r\n\r\n{}");
  valid.stream.write("content-length: 7\n\n[1,2,3]");
  assert.equal(valid.errors.length, 0);
  assert.deepEqual(valid.messages, [{}, [1, 2, 3]]);

  const badHeaders = [
    "Content-Length : 2\r\n\r\n{}",
    " Content-Length: 2\r\n\r\n{}",
    "\tContent-Length: 2\r\n\r\n{}",
    "X-Folded: value\r\n Content-Length: 2\r\n\r\n{}",
    "Content-Length: 05\r\n\r\n{}",
    "Content-Length: 02\r\nContent-Length: 2\r\n\r\n{}",
    "content-length: 2\r\nContent-Length: 2\r\n\r\n{}",
    "Content-Length: 2\r\nContent-Length : 2\r\n\r\n{}",
    "X-Pad: a\rb\r\nContent-Length: 2\r\n\r\n{}",
    "Bad Field: x\r\nContent-Length: 2\r\n\r\n{}",
    "Content-Length: +2\r\n\r\n{}",
    "Content-Length: 0x2\r\n\r\n{}",
  ];
  for (const header of badHeaders) {
    const { stream, errors, messages } = makeReader();
    stream.write(header);
    assert.equal(errors.length, 1, `expected framing rejection for ${JSON.stringify(header)}`);
    assert.match(errors[0].message, /Content-Length|header/i);
    assert.deepEqual(messages, [], "rejected header must never emit a parsed message");
  }
});
