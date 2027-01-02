import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import {
  BoundedStreamMessageReader,
  MAX_DOCUMENT_LINES,
  MAX_DOCUMENT_LINE_LENGTH,
  MAX_LSP_MESSAGE_HEADER_BYTES,
} from "../src/logic.ts";

import { register } from "node:module";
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

async function silenceErrors(fn) {
  const original = console.error;
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.error = original;
  }
}

function format(document, edits) {
  const client = vscode.__state().createdClients[0];
  client.nextFormatResult = edits;
  const event = vscode.__makeSaveEvent(document);
  vscode.__fireWillSave(event);
  return event.waitUntilPromise;
}

function lspFrame(object) {
  const body = Buffer.from(JSON.stringify(object), "utf8");
  return Buffer.concat([
    Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"),
    body,
  ]);
}

function makeBoundedReader(maxBytes = 256) {
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream, maxBytes);
  return { stream, reader };
}

test("ide-004 review closure: running server with hanging stop and ignored SIGTERM escalates to SIGKILL", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client, "running server must be created");
  assert.equal(client.startCount, 1);
  assert.equal(client.stopCount, 0);

  // Prove formatting actually ran on the live server before teardown.
  const before = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hello"] });
  const beforeEdits = await format(before, [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "world" },
  ]);
  assert.equal(beforeEdits.length, 1, "live server must return concrete edits");
  assert.equal(beforeEdits[0].newText, "world");

  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 2000, "hanging stop must be cancelled promptly");
  assert.equal(client.stopCount, 1, "stop must be attempted on the running server");
  assert.equal(client.disposeCount, 1);
  assert.deepEqual(client._serverProcess.signals, ["SIGTERM", "SIGKILL"]);
  assert.equal(client._serverProcess.signalCode, "SIGKILL");
  assert.equal(vscode.__state().killedProcesses, 1);

  const after = vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hello"] });
  const afterEvent = vscode.__makeSaveEvent(after);
  vscode.__fireWillSave(afterEvent);
  assert.equal(afterEvent.waitUntilPromise, undefined, "dead server must never format");
});

test("ide-004 review closure: startup exit TOCTOU races never mark a dead child as running", async () => {
  const races = [
    ["exit before listener attach", { withServerProcess: true, exitOnListenerAttach: true, startExitCode: 7 }],
    ["signal exit before listener attach", { withServerProcess: true, exitOnListenerAttach: true, startSignalCode: "SIGKILL" }],
    ["synchronous exit during listener attach", { withServerProcess: true, syncExitOnListenerAttach: true, startExitCode: 9 }],
    ["client stopped state during listener attach", { withServerProcess: true, exitClientStateOnListenerAttach: true, exitClientStateValue: 1 }],
    ["client failed state during listener attach", { withServerProcess: true, exitClientStateOnListenerAttach: true, exitClientStateValue: 4 }],
  ];
  for (const [label, behavior] of races) {
    reset();
    baseConfig();
    vscode.__setClientBehavior(behavior);
    await silenceErrors(async () => {
      await ext.activate(vscode.__makeContext());
    });
    const client = vscode.__state().createdClients[0];
    assert.ok(client, `${label}: client must have been constructed`);
    assert.equal(client.disposeCount, 1, `${label}: dead client must be disposed`);
    assert.deepEqual(
      ext.__lifecycleSnapshotForTests(),
      { state: "stopped", generation: 0, exits: 1 },
      `${label}: lifecycle must not be running`,
    );
    const event = vscode.__makeSaveEvent(
      vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
    );
    vscode.__fireWillSave(event);
    assert.equal(event.waitUntilPromise, undefined, `${label}: formatting must stay disabled`);
  }
});

test("ide-004 review closure: document line, length, and total-chars caps block hostile counts without breaking valid edits", async () => {
  reset();
  baseConfig();
  await ext.activate(vscode.__makeContext());
  const validEdit = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" },
  ];

  // Baseline proof that formatting is functional (guards against no-op regressions).
  const good = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const goodEdits = await format(good, validEdit);
  assert.equal(goodEdits.length, 1);
  assert.equal(goodEdits[0].newText, "ok");

  // Absurd lineCount is rejected before any lineAt() call.
  const huge = vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hi"] });
  huge.lineCount = MAX_DOCUMENT_LINES + 1;
  let calls = 0;
  huge.lineAt = () => { calls += 1; return { text: "x" }; };
  assert.deepEqual(await format(huge, validEdit), []);
  assert.equal(calls, 0, "must not iterate beyond the hard line cap");

  // Per-line length cap stops iteration on the first offending line.
  const longLine = vscode.__makeDocument({ languageId: "redblue", version: 3, lines: ["hi"] });
  longLine.lineCount = 10;
  calls = 0;
  longLine.lineAt = () => { calls += 1; return { text: "a".repeat(MAX_DOCUMENT_LINE_LENGTH + 1) }; };
  assert.deepEqual(await format(longLine, validEdit), []);
  assert.equal(calls, 1, "must stop at the first oversized line");

  // Total character cap stops iteration before MAX_DOCUMENT_LINES is reached.
  const manyLongLines = vscode.__makeDocument({ languageId: "redblue", version: 4, lines: ["hi"] });
  manyLongLines.lineCount = 11;
  calls = 0;
  manyLongLines.lineAt = () => { calls += 1; return { text: "c".repeat(MAX_DOCUMENT_LINE_LENGTH) }; };
  assert.deepEqual(await format(manyLongLines, validEdit), []);
  assert.ok(calls <= 11, "harvest must stop once the total-char cap is exceeded");
  await ext.deactivate();
});

test("ide-004 review closure: bounded transport rejects oversized frames/headers and non-UTF-8 encodings", async () => {
  // Valid frame still produces a parsed message (no blanket rejection).
  {
    const { stream, reader } = makeBoundedReader(256);
    const messages = [];
    reader.listen((message) => messages.push(message));
    stream.write(lspFrame({ jsonrpc: "2.0", id: 1, result: [] }));
    assert.equal(messages.length, 1);
    assert.deepEqual(messages[0], { jsonrpc: "2.0", id: 1, result: [] });
    reader.dispose();
  }

  // Oversized declared Content-Length is rejected before JSON.parse.
  {
    const { stream, reader } = makeBoundedReader(64);
    const messages = [];
    let error;
    const errors = [];
    reader.onError((e) => { errors.push(e); error = e; });
    reader.listen((message) => messages.push(message));
    const body = Buffer.from(JSON.stringify({ id: 2, result: "x".repeat(200) }), "utf8");
    stream.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]));
    assert.equal(messages.length, 0, "oversized frame must not be delivered");
    assert.ok(error instanceof Error, "oversized frame must emit an error");
    assert.match(error.message, /exceeds 64 bytes/);
    assert.equal(errors.length, 1);
  }

  // Oversized header with no separator is rejected without buffering forever.
  {
    const { stream, reader } = makeBoundedReader(64);
    const messages = [];
    let error;
    reader.onError((e) => { error = e; });
    reader.listen((message) => messages.push(message));
    stream.write(Buffer.alloc(MAX_LSP_MESSAGE_HEADER_BYTES + 4, 0x41));
    assert.equal(messages.length, 0);
    assert.ok(error instanceof Error, "oversized header must emit an error");
    assert.match(error.message, /header exceeds limit/);
  }

  // Non-UTF-8 transport encodings fail closed before any frame is decoded.
  for (const encoding of ["utf-16le", "latin1", "not-an-encoding", 123]) {
    const stream = new PassThrough();
    stream.on("error", () => {});
    assert.throws(
      () => new BoundedStreamMessageReader(stream, 256, encoding),
      /only UTF-8 is supported/,
      `encoding ${String(encoding)} must be rejected`,
    );
  }
});

test("ide-004 review closure: fail-open machine-scope config and hostile args iterator cannot bypass spawn boundary", async () => {
  const inspectors = [
    ["missing inspect", undefined],
    ["throwing inspect", () => { throw new Error("hostile inspect"); }],
    ["non-record inspect", () => 42],
    ["workspace override", () => ({ workspaceValue: "rb" })],
  ];
  const originalGetConfiguration = vscode.workspace.getConfiguration;
  try {
    for (const [label, inspect] of inspectors) {
      reset();
      baseConfig();
      vscode.workspace.getConfiguration = () => ({
        get(key, def) {
          return Object.prototype.hasOwnProperty.call(vscode.__state().config, key)
            ? vscode.__state().config[key]
            : def;
        },
        inspect,
      });
      await silenceErrors(async () => {
        await ext.activate(vscode.__makeContext());
      });
      assert.equal(vscode.__state().createdClients.length, 0, `${label}: must not spawn`);
      assert.equal(vscode.__state().startCalls, 0, `${label}: start() must not run`);
      assert.deepEqual(ext.__lifecycleSnapshotForTests(), { state: "stopped", generation: 0, exits: 0 });
    }
  } finally {
    vscode.workspace.getConfiguration = originalGetConfiguration;
  }

  // A custom iterator yielding far more entries than .length must be ignored.
  reset();
  baseConfig();
  const hostileArgs = ["lsp"];
  Object.defineProperty(hostileArgs, Symbol.iterator, {
    value: function* () {
      for (let i = 0; i < 1000; i += 1) yield `--evil-${i}`;
    },
  });
  vscode.__setConfig({ "server.args": hostileArgs });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.deepEqual(client.serverOptions.args, ["lsp"]);
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const edits = await format(doc, [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" },
  ]);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].newText, "ok");
  await ext.deactivate();
});

test("ide-004 review closure: repeated activate without deactivate tears down the old SIGTERM-ignoring server", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const first = vscode.__state().createdClients[0];
  assert.ok(first);
  assert.equal(first.startCount, 1);

  // No deactivate() in between: activation must still dispose and SIGKILL the
  // previous child before establishing the replacement.
  await ext.activate(vscode.__makeContext());
  const second = vscode.__state().createdClients[1];
  assert.ok(second, "replacement server must start");
  assert.equal(first.stopCount, 1);
  assert.equal(first.disposeCount, 1);
  assert.deepEqual(first._serverProcess.signals, ["SIGTERM", "SIGKILL"]);
  assert.equal(vscode.__state().killedProcesses, 1);
  assert.equal(second.startCount, 1);

  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const client = vscode.__state().createdClients[vscode.__state().createdClients.length - 1];
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" },
  ];
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  const edits = await event.waitUntilPromise;
  assert.equal(edits.length, 1, "replacement server must handle formatting");
  assert.equal(edits[0].newText, "ok");
  await ext.deactivate();
});
