import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const {
  BoundedStreamMessageReader,
  MAX_DOCUMENT_LINE_LENGTH,
  MAX_DOCUMENT_LINES,
  MAX_LSP_NEW_TEXT_CHARS,
  MAX_LSP_RESPONSE_BYTES,
  MAX_SERVER_ARGS,
  isWithinFormattingResponseLimit,
  validateServerConfig,
} = await import("../src/logic.ts");

function reset() {
  vscode.__reset();
  ext.__resetForTests();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
}

test("round4: server.args sparse holes and custom iterators obey the indexed cap", () => {
  const sparse = new Array(2);
  sparse[0] = "lsp";
  assert.throws(
    () => validateServerConfig("rb", sparse, 100, 100),
    /args entries must be strings/,
  );
  const exact = Array.from({ length: MAX_SERVER_ARGS }, (_, i) => `a${i}`);
  assert.equal(validateServerConfig("rb", exact, 100, 100).args.length, MAX_SERVER_ARGS);
  const hostile = exact.slice(0, 2);
  hostile[Symbol.iterator] = function* () {
    for (;;) yield "x";
  };
  assert.deepEqual(validateServerConfig("rb", hostile, 100, 100).args, ["a0", "a1"]);
});

test("round4: bounded reader constructor and pre-body frame cap fail closed", async () => {
  const { PassThrough } = await import("node:stream");
  const stream = new PassThrough();
  stream.on("error", () => {});
  assert.throws(() => new BoundedStreamMessageReader(stream, MAX_LSP_RESPONSE_BYTES + 1));
  assert.throws(() => new BoundedStreamMessageReader(stream, 0));
  assert.throws(() => new BoundedStreamMessageReader(stream, 128, "utf-16le"));
  assert.throws(() => new BoundedStreamMessageReader(stream, 128, 42));

  const reader = new BoundedStreamMessageReader(stream, 64);
  const errors = [];
  const messages = [];
  reader.onError((error) => errors.push(error));
  reader.listen((message) => messages.push(message));
  stream.write(`Content-Length: ${MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n`);
  assert.equal(messages.length, 0);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /exceeds|limit/i);
});

test("round4: formatting response bounds enforce exact line and edit boundaries", () => {
  const editAt = (line, character, newText = "") => ({
    range: {
      start: { line, character },
      end: { line, character },
    },
    newText,
  });
  assert.equal(
    isWithinFormattingResponseLimit([editAt(MAX_DOCUMENT_LINES - 1, MAX_DOCUMENT_LINE_LENGTH)]),
    true,
  );
  assert.equal(
    isWithinFormattingResponseLimit([editAt(MAX_DOCUMENT_LINES, 0)]),
    false,
  );
  assert.equal(
    isWithinFormattingResponseLimit([editAt(0, 0, "x".repeat(MAX_LSP_NEW_TEXT_CHARS + 1))]),
    false,
  );
  assert.equal(
    isWithinFormattingResponseLimit([editAt(0, 0, "x".repeat(MAX_LSP_NEW_TEXT_CHARS))]),
    true,
  );
});

test("round4: running server ignored SIGTERM is escalated on real stop-timeout path", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 35,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const first = vscode.__state().createdClients[0];
  assert.ok(first);
  assert.equal(first.startCount, 1);
  assert.equal(first.stopCount, 0);

  const started = Date.now();
  await vscode.__runCommand("redblue.restartServer");
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 25, `stop timeout must be exercised (${elapsed}ms)`);
  assert.ok(elapsed < 1500, `teardown must stay bounded (${elapsed}ms)`);
  assert.equal(first.stopCount, 1);
  assert.equal(first.disposeCount, 1);
  const signals = first._serverProcess.signals;
  assert.equal(signals.includes("SIGTERM"), true);
  assert.equal(signals.includes("SIGKILL"), true);
  assert.equal(signals.indexOf("SIGTERM") < signals.indexOf("SIGKILL"), true);
  assert.equal(first._serverProcess.signalCode, "SIGKILL");
  assert.equal(vscode.__state().killedProcesses, 1);

  const second = vscode.__state().createdClients[1];
  assert.ok(second);
  assert.equal(second.startCount, 1);
  second.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" },
  ];
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  const edits = await event.waitUntilPromise;
  assert.equal(edits.length, 1);
  assert.equal(edits[0].newText, "ok");

  vscode.__setClientBehavior({ withServerProcess: true });
  await ext.deactivate();
});

test("round4: startup TOCTOU catches synchronous exit during hook registration", async () => {
  reset();
  vscode.__setClientBehavior({
    withServerProcess: true,
    syncExitOnListenerAttach: true,
    startExitCode: 13,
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

test("round4: oversized document lineCount is rejected before any lineAt call", async () => {
  reset();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  let calls = 0;
  const doc = {
    uri: { toString() { return "file:///huge.rbl"; } },
    languageId: "redblue",
    version: 1,
    lineCount: MAX_DOCUMENT_LINES + 1,
    isClosed: false,
    lineAt() {
      calls += 1;
      return { text: "x" };
    },
  };
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "x" },
  ];
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.deepEqual(await event.waitUntilPromise, []);
  assert.equal(calls, 0);
  await ext.deactivate();
});
