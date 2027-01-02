import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { PassThrough } from "node:stream";
import {
  BoundedStreamMessageReader,
  MAX_DOCUMENT_LINES,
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

const oneEdit = [
  {
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
    newText: "formatted",
  },
];

function fireFormat(document, result = oneEdit) {
  const client = vscode.__state().createdClients[0];
  assert.ok(client, "active server client must exist");
  client.nextFormatResult = result;
  const event = vscode.__makeSaveEvent(document);
  vscode.__fireWillSave(event);
  return event;
}

test("closure: machine-scope config cannot fail open at activation or in the inspector", async () => {
  reset();
  baseConfig();
  vscode.__setConfigInspections({
    "server.path": { globalValue: "rb", workspaceValue: "/tmp/evil" },
  });
  assert.throws(
    () => assertMachineScopedConfig({ get inspect() { throw new Error("boom"); } }, "server.path"),
    /machine scope only/,
  );
  assert.throws(
    () => assertMachineScopedConfig({ get(key) { return "rb"; } }, "server.path"),
    /machine scope only/,
  );
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 0, "workspace override must block spawn");
  assert.equal(vscode.__state().startCalls, 0);
  await ext.deactivate();
});

test("closure: hostile args iterator cannot widen or hide the MAX_SERVER_ARGS cap", async () => {
  reset();
  const hostileArgs = ["lsp"];
  hostileArgs[Symbol.iterator] = function* () {
    for (let i = 0; i < MAX_SERVER_ARGS + 100; i += 1) yield `--injected-${i}`;
  };
  baseConfig({ "server.args": hostileArgs });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1);
  assert.deepEqual(client.serverOptions.args, ["lsp"], "indexed entries must be used, not hostile iterator");
  await ext.deactivate();

  reset();
  const oversizedArgs = Array.from({ length: MAX_SERVER_ARGS + 1 }, () => "lsp");
  oversizedArgs[Symbol.iterator] = function* () { yield "lsp"; };
  baseConfig({ "server.args": oversizedArgs });
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 0, "length over cap must reject despite short iterator");
  assert.throws(() => validateServerConfig("rb", oversizedArgs), /redblue.server.args/);
  await ext.deactivate();
});

test("closure: deactivate cancels an in-flight hanging stop immediately and forces SIGKILL", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({
    hangStop: true,
    ignoreSigterm: true,
    withServerProcess: true,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1);
  assert.equal(client.stopCount, 0);

  const restartPromise = vscode.__runCommand("redblue.restartServer");
  // Let the restart enter stopServer() before deactivate cancels it.
  await new Promise((resolve) => setTimeout(resolve, 10));
  const started = Date.now();
  await ext.deactivate();
  await restartPromise;
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 900, `cancellable shutdown must not wait out the stop timeout (${elapsed}ms)`);
  assert.ok(client.stopCount >= 1, "stop() must have been attempted");
  assert.equal(client.disposeCount, 1);
  assert.ok(client._serverProcess.signals.includes("SIGTERM"));
  assert.ok(client._serverProcess.signals.includes("SIGKILL"));
  assert.deepEqual(ext.__lifecycleSnapshotForTests(), {
    state: "stopped",
    generation: 1,
    exits: 1,
  });
});

test("closure: ignored SIGTERM escalates to SIGKILL even when kill() reports failure", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({
    withServerProcess: true,
    ignoreSigterm: true,
    killReturnsFalse: true,
    hostileMethodCallBind: true,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1);
  await ext.deactivate();
  assert.equal(client.disposeCount, 1);
  assert.ok(client._serverProcess.signals.includes("SIGTERM"), "SIGTERM must be attempted");
  assert.ok(client._serverProcess.signals.includes("SIGKILL"), "failed SIGTERM must escalate to SIGKILL");
  assert.equal(vscode.__state().unhandledProcessErrors, 0);
});

test("closure: startup fails closed when client state transitions away from Running during hook attach", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({
    withServerProcess: true,
    exitClientStateOnListenerAttach: true,
    exitClientStateValue: 4,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.disposeCount, 1);
  assert.equal(ext.__lifecycleSnapshotForTests().state, "stopped");
  const event = fireFormat(vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }));
  assert.equal(event.waitUntilPromise, undefined, "failed startup must not format");
});

test("closure: hostile lineCount and bounds are rejected before allocation or iteration", async () => {
  reset();
  baseConfig();
  await ext.activate(vscode.__makeContext());

  const hugeDoc = {
    uri: { toString() { return "file:///huge.rbl"; } },
    languageId: "redblue",
    version: 1,
    lineCount: Number.MAX_SAFE_INTEGER,
    isClosed: false,
    lineAt() { throw new Error("lineAt must not be called for unbounded lineCount"); },
  };
  const hugeEvent = fireFormat(hugeDoc);
  assert.deepEqual(await hugeEvent.waitUntilPromise, [], "unbounded lineCount must yield no edits");

  const bounds = { lineCount: MAX_DOCUMENT_LINES + 1, lineLengths: [], lineTexts: [] };
  assert.equal(validateDocumentBounds(bounds), false);
  assert.equal(validateLspTextEdits(oneEdit, bounds).rejected, true);
  assert.equal(validateDocumentBounds({ lineCount: 1, lineLengths: [1e9], lineTexts: [] }), false);

  const longDoc = vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["ok"] });
  longDoc.lineCount = 11;
  let lineAtCalls = 0;
  longDoc.lineAt = () => {
    lineAtCalls += 1;
    return { text: "c".repeat(1000000) };
  };
  const longEvent = fireFormat(longDoc);
  assert.deepEqual(await longEvent.waitUntilPromise, []);
  assert.ok(lineAtCalls <= 11, "total char cap must stop the harvest");
  await ext.deactivate();
});

test("closure: bounded transport rejects oversized frames before JSON.parse", async () => {
  const stream = new PassThrough();
  let destroyed = false;
  stream.destroy = () => { destroyed = true; return stream; };
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream, 128);
  const errors = [];
  const messages = [];
  reader.onError((error) => errors.push(error));
  reader.listen((message) => messages.push(message));

  // A frame whose JSON body is invalid on purpose: if it were parsed, the test
  // would see a parse error rather than the frame-size cap error.
  const oversizedBody = "{NOT-VALID-JSON".repeat(20);
  stream.write(`Content-Length: ${oversizedBody.length}\r\n\r\n${oversizedBody}`);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /exceeds 128 bytes/);
  assert.deepEqual(messages, []);
  assert.equal(destroyed, true);
  reader.dispose();

  // A valid frame delivered byte-by-byte (split header and body) still parses.
  const stream2 = new PassThrough();
  stream2.on("error", () => {});
  const reader2 = new BoundedStreamMessageReader(stream2, MAX_LSP_RESPONSE_BYTES);
  const received = [];
  reader2.listen((message) => received.push(message));
  const frame = Buffer.from(`Content-Length: 2\r\n\r\n{}`);
  for (const byte of frame) stream2.write(Uint8Array.of(byte));
  assert.deepEqual(received, [{}]);
  reader2.dispose();
});

test("closure: real edits are applied exactly and a running server's hanging stop is bounded", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({
    hangStop: true,
    ignoreSigterm: true,
    withServerProcess: true,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1);
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const before = fireFormat(doc);
  const beforeEdits = await before.waitUntilPromise;
  assert.equal(beforeEdits.length, 1, "running server must actually apply formatting edits");
  assert.equal(beforeEdits[0].newText, "formatted");
  assert.equal(beforeEdits[0].range.start.line, 0);
  assert.equal(beforeEdits[0].range.start.character, 0);
  assert.equal(beforeEdits[0].range.end.character, 2);

  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 900, "hanging stop on a live server must be bounded");
  assert.equal(client.stopCount, 1);
  assert.equal(client.disposeCount, 1);
  assert.ok(client._serverProcess.signals.includes("SIGTERM"));
  assert.ok(client._serverProcess.signals.includes("SIGKILL"));
  const after = fireFormat(vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hi"] }), oneEdit);
  assert.equal(after.waitUntilPromise, undefined, "stopped server must not format");
});
