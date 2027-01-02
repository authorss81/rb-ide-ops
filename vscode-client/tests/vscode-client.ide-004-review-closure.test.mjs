import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { PassThrough } from "node:stream";
import {
  BoundedStreamMessageReader,
  MAX_DOCUMENT_LINES,
  MAX_LSP_RESPONSE_BYTES,
  validateDocumentBounds,
  validateLspTextEdits,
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

function frame(obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  return Buffer.concat([
    Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"),
    body,
  ]);
}

test("ide-004 closure: teardown completes promptly on close event without waiting for SIGKILL escalation", async () => {
  reset();
  baseConfig({ stopTimeoutMs: 30000 });
  vscode.__setClientBehavior({ withServerProcess: true, hangStop: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1);
  const proc = client._serverProcess;

  // Simulate a child that acknowledges SIGTERM by emitting only `close`
  // (no `exit` event and no readable exitCode yet). Teardown must settle on
  // the close hook immediately instead of waiting for the escalation bound.
  let emittedClose = false;
  proc.kill = function (signal) {
    this.signals.push(signal);
    if (signal === "SIGTERM" && !emittedClose) {
      emittedClose = true;
      this.__emit("close");
    }
    return true;
  };

  const started = Date.now();
  await ext.deactivate();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 45, `close-driven teardown must not wait for escalation, took ${elapsed}ms`);
  assert.deepEqual(proc.signals, ["SIGTERM"], "observed close must prevent redundant SIGKILL");
  assert.equal(client.disposeCount, 1);
});

test("ide-004 closure: startup fails closed when only the error hook can attach", async () => {
  reset();
  baseConfig();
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
  assert.equal(
    client.startCount,
    0,
    "a child whose termination cannot be observed must fail closed before spawn",
  );
  assert.equal(client.disposeCount, 1);
  assert.equal(vscode.__state().startCalls, 0);

  const event = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "failed startup must not enable formatting");
});

test("ide-004 closure: hostile or invalid document lineCount is rejected before lineAt iteration", async () => {
  reset();
  baseConfig();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  client.nextFormatResult = [
    {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
      newText: "ok",
    },
  ];

  const invalidCounts = [
    NaN,
    Infinity,
    -1,
    1.5,
    "1",
    Number.MAX_SAFE_INTEGER + 1,
    MAX_DOCUMENT_LINES + 1,
  ];
  for (const lineCount of invalidCounts) {
    let lineAtCalls = 0;
    const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
    doc.lineCount = lineCount;
    doc.lineAt = () => {
      lineAtCalls += 1;
      throw new Error("lineAt must not be called for an invalid lineCount");
    };
    const event = vscode.__makeSaveEvent(doc);
    vscode.__fireWillSave(event);
    assert.deepEqual(await event.waitUntilPromise, [], `lineCount ${String(lineCount)} must reject`);
    assert.equal(lineAtCalls, 0, `lineCount ${String(lineCount)} must not iterate document lines`);
  }

  let getterLineAtCalls = 0;
  const throwingDoc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  Object.defineProperty(throwingDoc, "lineCount", {
    configurable: true,
    get() {
      throw new Error("hostile lineCount getter");
    },
  });
  throwingDoc.lineAt = () => {
    getterLineAtCalls += 1;
    return { text: "hi" };
  };
  const throwingEvent = vscode.__makeSaveEvent(throwingDoc);
  vscode.__fireWillSave(throwingEvent);
  assert.deepEqual(await throwingEvent.waitUntilPromise, []);
  assert.equal(getterLineAtCalls, 0, "throwing lineCount getter must fail closed before harvest");

  // A valid document still formats normally after the rejection paths.
  const validDoc = vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hi"] });
  const validEvent = vscode.__makeSaveEvent(validDoc);
  vscode.__fireWillSave(validEvent);
  const edits = await validEvent.waitUntilPromise;
  assert.equal(edits.length, 1);
  assert.equal(edits[0].newText, "ok");
  await ext.deactivate();
});

test("ide-004 closure: logic bounds reject over-cap lineCount before touching hostile arrays", () => {
  let arrayTouched = false;
  const bounds = {
    get lineCount() {
      return MAX_DOCUMENT_LINES + 1;
    },
    get lineLengths() {
      arrayTouched = true;
      throw new Error("lineLengths must not be read for over-cap lineCount");
    },
    get lineTexts() {
      arrayTouched = true;
      throw new Error("lineTexts must not be read for over-cap lineCount");
    },
  };
  assert.equal(validateDocumentBounds(bounds), false);
  assert.equal(arrayTouched, false, "bounds validation must cap lineCount before array access");

  const edit = [
    {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
      newText: "x",
    },
  ];
  const result = validateLspTextEdits(edit, bounds);
  assert.equal(result.rejected, true);
  assert.equal(result.edits.length, 0);
  assert.equal(arrayTouched, false, "edit validation must cap lineCount before array access");
});

test("ide-004 closure: bounded transport delivers prior frame and rejects split oversized frame from string chunks", () => {
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream, 1024);
  const messages = [];
  const errors = [];
  reader.onError((error) => errors.push(error));
  reader.listen((message) => messages.push(message));

  const valid = frame({ jsonrpc: "2.0", id: 1, result: [] }).toString("utf8");
  const oversizedHeader = `Content-Length: ${MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n`;
  // First chunk delivers a valid frame plus the start of an oversized header;
  // the rest arrives in a second string chunk. The oversized frame must fail
  // closed before any body buffering or JSON.parse.
  stream.write(valid + oversizedHeader.slice(0, 10));
  assert.deepEqual(messages, [{ jsonrpc: "2.0", id: 1, result: [] }]);
  stream.write(oversizedHeader.slice(10));

  assert.equal(messages.length, 1, "oversized frame must never be delivered");
  assert.equal(errors.length, 1, "oversized declared frame must fail closed");
  assert.match(errors[0].message, /frame exceeds/);
  reader.dispose();
});

test("ide-004 closure: bounded transport is enforced for private-reader and process transport stream shapes", async () => {
  for (const source of ["reader_private", "process"]) {
    reset();
    baseConfig();
    vscode.__setClientBehavior({
      withServerProcess: true,
      withBoundedTransport: true,
      transportStreamSource: source,
    });
    await ext.activate(vscode.__makeContext());
    const client = vscode.__state().createdClients[0];
    assert.equal(client.startCount, 1, `${source}: server must start with bounded transport`);
    const reader = client._lastTransports?.reader;
    assert.ok(
      reader instanceof ext.BoundedStreamMessageReader,
      `${source}: transport reader must be replaced with bounded reader`,
    );
    const errors = [];
    let delivered = 0;
    reader.onError((error) => errors.push(error));
    reader.listen(() => {
      delivered += 1;
    });
    const stdout = client._transportStdout ?? client._rawTransports?.process?.stdout;
    assert.ok(stdout, `${source}: test transport stream must exist`);
    stdout.write(`Content-Length: ${MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n`);
    assert.equal(errors.length, 1, `${source}: oversized frame must fail closed`);
    assert.match(errors[0].message, /exceeds/);
    assert.equal(delivered, 0, `${source}: oversized frame must never reach JSON.parse`);
    await ext.deactivate();
  }
});
