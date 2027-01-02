import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./mock-loader.mjs", import.meta.url);
const { createVscodeMock, makeTextDocument, loadExtensionFresh } = await import("./harness.mjs");

async function wait(ms = 20) { await new Promise((r) => setTimeout(r, ms)); }

test("extension activation fails closed in untrusted workspace and does not spawn", async () => {
  const mock = createVscodeMock({ isTrusted: false });
  const ext = await loadExtensionFresh(mock.state);
  ext.__resetForTests();
  const context = { subscriptions: [] };
  await ext.activate(context);
  assert.equal(mock.state.createdClients.length, 0);
  assert.ok(mock.state.saveHandlers.length >= 1);
  assert.ok(mock.state.registeredCommands.has("redblue.restartServer"));
  // Save must be a no-op (no formatting) when server never started.
  const doc = makeTextDocument({ lines: ["hello"] });
  let waited = false;
  mock.state.saveHandlers[0]({ document: doc, waitUntil(p) { waited = true; return p; } });
  assert.equal(waited, false);
});

test("extension start uses machine-scoped validated config and pins UTF-16 middleware", async () => {
  const mock = createVscodeMock({
    config: { "server.path": "/usr/bin/rb", "server.args": ["lsp", "--stdio"] },
  });
  const ext = await loadExtensionFresh(mock.state);
  ext.__resetForTests();
  const context = { subscriptions: [] };
  await ext.activate(context);
  assert.equal(mock.state.createdClients.length, 1);
  const client = mock.state.createdClients[0];
  assert.deepEqual(client.serverOptions.command, "/usr/bin/rb");
  assert.deepEqual(client.serverOptions.args, ["lsp", "--stdio"]);
  assert.equal(client.serverOptions.options.shell, false);
  assert.equal(client.serverOptions.options.detached, process.platform !== "win32");
  assert.equal(client.clientOptions.positionEncoding, "utf-16");
  // middleware.initialize should pin positionEncodings
  const next = async (params) => params;
  const pinned = await client.clientOptions.middleware.initialize({ capabilities: { general: { positionEncodings: ["utf-8"] } } }, next);
  assert.deepEqual(pinned.capabilities.general.positionEncodings, ["utf-16"]);
  assert.equal(pinned.capabilities.general.positionEncoding, "utf-16");
  await ext.deactivate();
});

test("extension rejects workspace-overridden machine config (spawn boundary)", async () => {
  const mock = createVscodeMock({
    config: { "server.path": "./evil-rb" },
    inspect: { "server.path": { workspaceValue: "./evil-rb" } },
  });
  const ext = await loadExtensionFresh(mock.state);
  ext.__resetForTests();
  await ext.activate({ subscriptions: [] });
  assert.equal(mock.state.createdClients.length, 0);
  await ext.deactivate();
});

test("extension rejects non-UTF16 negotiated encoding and tears down", async () => {
  const mock = createVscodeMock({ clientInitializeResult: { capabilities: { positionEncoding: "utf-8" } } });
  const ext = await loadExtensionFresh(mock.state);
  ext.__resetForTests();
  await ext.activate({ subscriptions: [] });
  assert.equal(mock.state.createdClients.length, 1);
  const client = mock.state.createdClients[0];
  assert.equal(client.stopCalls, 1, "bad encoding negotiation must attempt bounded stop cleanup");
  assert.equal(client.disposeCalls, 1, "bad encoding negotiation must dispose the client exactly once");
  // should not be considered running after bad negotiation
  const doc = makeTextDocument();
  let waited = false;
  mock.state.saveHandlers[0]({ document: doc, waitUntil(p) { waited = true; return p; } });
  assert.equal(waited, false);
  await ext.deactivate();
});

test("formatting request is cancellable/bounded and stale/disposed results are discarded", async () => {
  const mock = createVscodeMock({ clientBehavior: { requestDelayMs: 50, requestResult: [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "HELLO" }
  ] } });
  const ext = await loadExtensionFresh(mock.state);
  ext.__resetForTests();
  await ext.activate({ subscriptions: [] });
  const client = mock.state.createdClients[0];

  // Stale version: change document version before request resolves.
  const doc = makeTextDocument({ version: 1, lines: ["hello"] });
  let p;
  mock.state.saveHandlers[0]({ document: doc, waitUntil(pr) { p = pr; } });
  doc.version = 2; // mutate before await
  const edits = await p;
  assert.deepEqual(edits, []);
  assert.equal(client.sentRequests.length, 1);
  assert.equal(client.sentRequests[0].method, "textDocument/formatting");

  // Fresh formatting applies.
  const doc2 = makeTextDocument({ version: 3, lines: ["hello"] });
  let p2;
  mock.state.saveHandlers[0]({ document: doc2, waitUntil(pr) { p2 = pr; } });
  const edits2 = await p2;
  assert.equal(edits2.length, 1);
  assert.equal(edits2[0].newText, "HELLO");

  await ext.deactivate();
});

test("formatting rejects malformed/out-of-bounds/surrogate-splitting/oversized edits (no partial apply)", async () => {
  const mock = createVscodeMock({});
  const ext = await loadExtensionFresh(mock.state);
  ext.__resetForTests();
  await ext.activate({ subscriptions: [] });
  const client = mock.state.createdClients[0];

  const badPayloads = [
    "not-array",
    [{ range: { start: { line: 0, character: 1 }, end: { line: 0, character: 2 } }, newText: "x" }], // splits surrogate in 😀 line
    [{ range: { start: { line: 0, character: 0 }, end: { line: 9, character: 0 } }, newText: "x" }],
    [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "x".repeat(300000) },
     { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "x".repeat(300000) },
     { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "x".repeat(300000) },
     { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "x".repeat(300000) }],
  ];

  for (const payload of badPayloads) {
    client.behavior.requestResult = payload;
    const doc = makeTextDocument({ version: 10, lines: ["a😀b"] }); // emoji surrogate pair
    let p;
    mock.state.saveHandlers[0]({ document: doc, waitUntil(pr) { p = pr; } });
    const edits = await p;
    assert.deepEqual(edits, [], `payload should be rejected: ${JSON.stringify(payload).slice(0, 80)}`);
  }

  await ext.deactivate();
});

test("formatting bounds are UTF-16/emoji/CRLF safe and reject UTF-8-offset style positions", async () => {
  const mock = createVscodeMock({});
  const ext = await loadExtensionFresh(mock.state);
  ext.__resetForTests();
  await ext.activate({ subscriptions: [] });
  const client = mock.state.createdClients[0];

  // "a😀b" has UTF-16 length 4, UTF-8 byte length 6. A UTF-8 offset for 'b' is 5 (invalid in UTF-16).
  const line = "a😀b";
  const utf8Offset = Buffer.byteLength("a😀", "utf8"); // 5
  client.behavior.requestResult = [
    { range: { start: { line: 0, character: utf8Offset }, end: { line: 0, character: utf8Offset } }, newText: "X" }
  ];
  const doc = makeTextDocument({ version: 1, lines: [line] });
  let p;
  mock.state.saveHandlers[0]({ document: doc, waitUntil(pr) { p = pr; } });
  assert.deepEqual(await p, []);

  // Valid UTF-16 boundary at end of emoji (character 3) is accepted.
  client.behavior.requestResult = [
    { range: { start: { line: 0, character: 3 }, end: { line: 0, character: 4 } }, newText: "B" }
  ];
  const doc2 = makeTextDocument({ version: 2, lines: [line] });
  let p2;
  mock.state.saveHandlers[0]({ document: doc2, waitUntil(pr) { p2 = pr; } });
  const edits2 = await p2;
  assert.equal(edits2.length, 1);
  assert.equal(edits2[0].newText, "B");

  // CRLF: line text excludes EOL in VS Code; bounds use line text length.
  client.behavior.requestResult = [
    { range: { start: { line: 0, character: 2 }, end: { line: 0, character: 2 } }, newText: "X" }
  ];
  const doc3 = makeTextDocument({ version: 3, lines: ["a\r", "b"] }); // lineAt returns text as given
  // character 2 is past "a\r".length? "a\r" length is 2, so char 2 is valid boundary (end).
  let p3;
  mock.state.saveHandlers[0]({ document: doc3, waitUntil(pr) { p3 = pr; } });
  const edits3 = await p3;
  assert.equal(edits3.length, 1);

  // invalid: past CRLF line length
  client.behavior.requestResult = [
    { range: { start: { line: 0, character: 3 }, end: { line: 0, character: 3 } }, newText: "X" }
  ];
  const doc4 = makeTextDocument({ version: 4, lines: ["a\r", "b"] });
  let p4;
  mock.state.saveHandlers[0]({ document: doc4, waitUntil(pr) { p4 = pr; } });
  assert.deepEqual(await p4, []);

  await ext.deactivate();
});

test("crashed server is observed and restart is serialized", async () => {
  const mock = createVscodeMock({});
  const ext = await loadExtensionFresh(mock.state);
  ext.__resetForTests();
  await ext.activate({ subscriptions: [] });
  const client1 = mock.state.createdClients[0];
  // Simulate crash.
  client1.__emitExit();
  await wait(10);
  // After crash, formatting should not be attempted.
  client1.behavior.requestResult = [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "x" }];
  const doc = makeTextDocument({ version: 1, lines: ["hi"] });
  let waited = false;
  mock.state.saveHandlers[0]({ document: doc, waitUntil(pr) { waited = true; return pr; } });
  assert.equal(waited, false);

  // Restart command should start a fresh client.
  await mock.state.registeredCommands.get("redblue.restartServer")();
  assert.equal(mock.state.createdClients.length, 2);
  await ext.deactivate();
});

test("stop/dispose is deterministic and does not leak process/client on start failure", async () => {
  const mock = createVscodeMock({ clientBehavior: { startThrow: new Error("boom") } });
  const ext = await loadExtensionFresh(mock.state);
  ext.__resetForTests();
  const context = { subscriptions: [] };
  await ext.activate(context);
  // failed start should have cleaned up
  assert.equal(mock.state.createdClients.length, 1);
  const client = mock.state.createdClients[0];
  assert.equal(client.stopCalls, 1, "start failure must attempt bounded stop cleanup");
  assert.equal(client.disposeCalls, 1, "start failure must dispose the client exactly once");
  // dispose subscription should be safe
  for (const d of context.subscriptions) { try { d.dispose(); } catch {} }
  await ext.deactivate();
});

test("formatting timeout/cancel path returns no edits and cancels pending request", async () => {
  const mock = createVscodeMock({ config: { "formatTimeoutMs": 5 }, clientBehavior: { hangRequest: true } });
  const ext = await loadExtensionFresh(mock.state);
  ext.__resetForTests();
  await ext.activate({ subscriptions: [] });
  const client = mock.state.createdClients[0];
  const doc = makeTextDocument({ version: 1, lines: ["hello"] });
  let p;
  mock.state.saveHandlers[0]({ document: doc, waitUntil(pr) { p = pr; } });
  const edits = await p;
  assert.deepEqual(edits, []);
  // request was issued and should have been observed
  assert.equal(client.sentRequests.length, 1);
  await ext.deactivate();
});

test("hostile document access during bounds read fails closed (no edits applied)", async () => {
  const mock = createVscodeMock({ clientBehavior: { requestResult: [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "x" }
  ] } });
  const ext = await loadExtensionFresh(mock.state);
  ext.__resetForTests();
  await ext.activate({ subscriptions: [] });
  const doc = {
    uri: { toString() { return "file:///evil.rbl"; } },
    languageId: "redblue",
    version: 1,
    isClosed: false,
    lineCount: 2,
    lineAt(i) {
      if (i === 0) return { text: "ok" };
      // mutate version mid-read to simulate race/hostile getter
      this.version = 99;
      return { text: "mutated" };
    },
  };
  let p;
  mock.state.saveHandlers[0]({ document: doc, waitUntil(pr) { p = pr; } });
  const edits = await p;
  assert.deepEqual(edits, []);
  await ext.deactivate();
});

test("concurrent format requests are bounded per server", async () => {
  const mock = createVscodeMock({ clientBehavior: { hangRequest: true } });
  const ext = await loadExtensionFresh(mock.state);
  ext.__resetForTests();
  await ext.activate({ subscriptions: [] });
  const client = mock.state.createdClients[0];
  const doc = makeTextDocument({ version: 1, lines: ["hello"] });
  const promises = [];
  for (let i = 0; i < 10; i++) {
    mock.state.saveHandlers[0]({ document: doc, waitUntil(pr) { promises.push(pr); } });
  }
  await wait(20);
  // at most MAX_CONCURRENT_FORMATTING_REQUESTS should have been issued
  assert.ok(client.sentRequests.length <= 4);
  assert.ok(client.sentRequests.length >= 1);
  // cancel by deactivating (disposes/cancels)
  await ext.deactivate();
  const results = await Promise.all(promises);
  for (const r of results) assert.deepEqual(r, []);
});

test("restart command stops then starts and is serialized", async () => {
  const mock = createVscodeMock({});
  const ext = await loadExtensionFresh(mock.state);
  ext.__resetForTests();
  const context = { subscriptions: [] };
  await ext.activate(context);
  assert.equal(mock.state.createdClients.length, 1);
  await mock.state.registeredCommands.get("redblue.restartServer")();
  assert.equal(mock.state.createdClients.length, 2);
  const oldClient = mock.state.createdClients[0];
  const newClient = mock.state.createdClients[1];
  assert.equal(oldClient.stopCalls, 1, "restart must stop the old client exactly once");
  assert.equal(oldClient.disposeCalls, 1, "restart must dispose the old client exactly once");
  assert.equal(newClient.startCalls, 1);
  await ext.deactivate();
});

test("invalid format timeout config falls back safely (no formatting on invalid timeout)", async () => {
  const mock = createVscodeMock({ config: { "formatTimeoutMs": "bad" } });
  const ext = await loadExtensionFresh(mock.state);
  ext.__resetForTests();
  await ext.activate({ subscriptions: [] });
  const doc = makeTextDocument({ version: 1, lines: ["hello"] });
  let waited = false;
  mock.state.saveHandlers[0]({ document: doc, waitUntil(pr) { waited = true; return pr; } });
  // invalid timeout must fail closed (decision invalid_timeout => no format)
  assert.equal(waited, false);
  await ext.deactivate();
});

test("extension: server exiting during start is detected, cleaned up, and never used", async () => {
  const mock = createVscodeMock({ clientBehavior: { startEmitsExitedDuringStart: true } });
  const ext = await loadExtensionFresh(mock.state);
  ext.__resetForTests();
  await ext.activate({ subscriptions: [] });
  assert.equal(mock.state.createdClients.length, 1);
  const client = mock.state.createdClients[0];
  assert.equal(client.disposeCalls, 1, "server exit during start must finalize/dispose the client");
  assert.equal(client.stopCalls, 0, "already-stopped server must not need an extra stop call");
  const doc = makeTextDocument({ version: 1, lines: ["hi"] });
  let waited = false;
  mock.state.saveHandlers[0]({ document: doc, waitUntil(p) { waited = true; return p; } });
  assert.equal(waited, false);
  await ext.deactivate();
});

test("extension: server process error event finalizes server and blocks formatting", async () => {
  const mock = createVscodeMock({});
  const ext = await loadExtensionFresh(mock.state);
  ext.__resetForTests();
  await ext.activate({ subscriptions: [] });
  const client = mock.state.createdClients[0];
  client._serverProcess.emit("error");
  const doc = makeTextDocument({ version: 1, lines: ["hi"] });
  let waited = false;
  mock.state.saveHandlers[0]({ document: doc, waitUntil(p) { waited = true; return p; } });
  assert.equal(waited, false);
  await ext.deactivate();
  assert.equal(client.disposeCalls, 1);
});
