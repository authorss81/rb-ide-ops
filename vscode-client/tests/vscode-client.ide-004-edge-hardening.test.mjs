import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { PassThrough } from "node:stream";
import {
  BoundedStreamMessageReader,
  MAX_LSP_RESPONSE_BYTES,
  MAX_SERVER_ARGS,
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

function frame(obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  return Buffer.concat([
    Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"),
    body,
  ]);
}

test("ide-004 edge: synchronous error during listener attachment is captured by pre-attached error hook", () => {
  const listeners = new Map();
  const readable = {
    on(event, fn) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      if (event === "data") {
        // Simulate a stream that emits an error synchronously while the
        // extension is still installing data/end/close listeners.
        for (const listener of [...(listeners.get("error") ?? [])]) {
          listener(new Error("sync transport error"));
        }
      }
    },
    removeListener(event, fn) {
      listeners.set(
        event,
        (listeners.get(event) ?? []).filter((entry) => entry !== fn),
      );
    },
    destroy() {
      this.destroyed = true;
    },
  };
  const reader = new BoundedStreamMessageReader(readable, 256);
  const errors = [];
  const messages = [];
  reader.onError((error) => errors.push(error));
  reader.listen((message) => messages.push(message));

  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /sync transport error/);
  assert.deepEqual(messages, []);
  assert.equal(readable.destroyed, true);
  for (const event of ["data", "end", "close", "error"]) {
    assert.equal((listeners.get(event) ?? []).length, 0, `${event} listener leaked`);
  }
});

test("ide-004 edge: string transport chunk preserves surrogate pairs across bounded slice boundaries", () => {
  const synthetic = {
    listeners: new Map(),
    on(event, fn) {
      const list = this.listeners.get(event) ?? [];
      list.push(fn);
      this.listeners.set(event, list);
    },
    removeListener(event, fn) {
      this.listeners.set(
        event,
        (this.listeners.get(event) ?? []).filter((entry) => entry !== fn),
      );
    },
    destroy() {},
    emit(event, value) {
      for (const listener of [...(this.listeners.get(event) ?? [])]) listener(value);
    },
  };
  const reader = new BoundedStreamMessageReader(synthetic, 65536);
  const messages = [];
  const errors = [];
  reader.onError((error) => errors.push(error));
  reader.listen((message) => messages.push(message));

  // Place an emoji right across the 8192-code-unit chunk boundary so a naive
  // slice would split the surrogate pair and corrupt the UTF-8 body.
  const prefix = "a".repeat(8191);
  const payload = { id: 11, result: `${prefix}😀tail` };
  const body = JSON.stringify(payload);
  const wire = `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`;
  synthetic.emit("data", wire);

  assert.deepEqual(errors, []);
  assert.deepEqual(messages, [payload]);
  reader.dispose();
});

test("ide-004 edge: args validation ignores throwing Symbol.iterator and caps indexed entries", () => {
  const args = ["lsp", "--stdio"];
  Object.defineProperty(args, Symbol.iterator, {
    configurable: true,
    get() {
      throw new Error("iterator getter must never be consulted");
    },
  });
  assert.deepEqual(validateServerConfig("rb", args).args, ["lsp", "--stdio"]);

  // Sparse indexed entries fail closed instead of becoming undefined args.
  const sparse = new Array(2);
  sparse[0] = "lsp";
  assert.throws(() => validateServerConfig("rb", sparse), /server\.args/);

  // Exact cap still accepted while one over is rejected before iteration.
  const exact = Array.from({ length: MAX_SERVER_ARGS }, () => "ok");
  assert.equal(validateServerConfig("rb", exact).args.length, MAX_SERVER_ARGS);
  assert.throws(
    () => validateServerConfig("rb", [...exact, "overflow"]),
    /server\.args/,
  );
});

test("ide-004 edge: bounded transport delivers valid frame then rejects trailing oversized frame pre-parse", async () => {
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream, 256);
  const errors = [];
  const messages = [];
  reader.onError((error) => errors.push(error));
  reader.listen((message) => messages.push(message));

  const valid = frame({ id: 1, result: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: "ok" }] });
  const oversizedHeader = `Content-Length: ${MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n`;
  const originalParse = JSON.parse;
  let parses = 0;
  JSON.parse = (...args) => {
    parses += 1;
    return originalParse(...args);
  };
  try {
    stream.write(Buffer.concat([valid, Buffer.from(oversizedHeader, "ascii")]));
  } finally {
    JSON.parse = originalParse;
  }
  assert.equal(parses, 1, "only the in-cap frame may be parsed");
  assert.equal(messages.length, 1);
  assert.equal(messages[0].id, 1);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /exceeds/);
  reader.dispose();
});

test("ide-004 edge: running server restart waits for SIGKILL escalation before replacement formatting", async () => {
  if (process.platform === "win32") return;
  reset();
  baseConfig({ stopTimeoutMs: 20 });
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const first = vscode.__state().createdClients[0];
  assert.ok(first);
  assert.equal(first.startCount, 1);

  first.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "live" },
  ];
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const before = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(before);
  const beforeEdits = await before.waitUntilPromise;
  assert.equal(beforeEdits.length, 1);
  assert.equal(beforeEdits[0].newText, "live");

  const started = Date.now();
  await vscode.__runCommand("redblue.restartServer");
  assert.ok(Date.now() - started < 2000, "restart must remain bounded");
  assert.equal(first.stopCount, 1);
  assert.equal(first.disposeCount, 1);
  assert.deepEqual(first._serverProcess.signals, ["SIGTERM", "SIGKILL"]);
  assert.equal(first._serverProcess.signalCode, "SIGKILL");
  assert.equal(vscode.__state().createdClients.length, 2);

  const second = vscode.__state().createdClients[1];
  assert.equal(second.startCount, 1);
  second.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "next" },
  ];
  doc.version += 1;
  const after = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(after);
  const afterEdits = await after.waitUntilPromise;
  assert.equal(afterEdits.length, 1);
  assert.equal(afterEdits[0].newText, "next");
  await ext.deactivate();
});
