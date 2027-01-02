import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { PassThrough } from "node:stream";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const {
  BoundedStreamMessageReader,
  MAX_DOCUMENT_LINE_LENGTH,
  MAX_DOCUMENT_LINES,
  MAX_DOCUMENT_TOTAL_CHARS,
  MAX_LSP_RESPONSE_BYTES,
  MAX_SERVER_ARGS,
  validateDocumentBounds,
  validateServerConfig,
} = await import("../src/logic.ts");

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

function frame(obj, headerName = "Content-Length") {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  return Buffer.concat([
    Buffer.from(`${headerName}: ${body.length}\r\n\r\n`, "ascii"),
    body,
  ]);
}

test("ide-004 last: teardown without process emitter/kill methods still cleans up via PID and bounds", async () => {
  if (process.platform === "win32") return;
  reset();
  baseConfig();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const pid = 424251;
  client._serverProcess = {
    pid,
    exitCode: null,
    signalCode: null,
  };
  const groupSignals = [];
  const directSignals = [];
  const originalKill = process.kill;
  process.kill = function (target, signal) {
    if (target === -pid) {
      groupSignals.push(signal);
      return true;
    }
    if (target === pid) {
      directSignals.push(signal);
      return true;
    }
    return originalKill.call(this, target, signal);
  };
  try {
    const started = Date.now();
    await ext.deactivate();
    assert.ok(Date.now() - started < 500, "teardown without emitter hooks must remain bounded");
  } finally {
    process.kill = originalKill;
  }
  assert.ok(groupSignals.includes("SIGTERM"), "process group must receive SIGTERM");
  assert.ok(groupSignals.includes("SIGKILL"), "process group must escalate to SIGKILL");
  assert.deepEqual(directSignals, [], "group signal success must avoid duplicate direct signal");
  assert.equal(client.disposeCount, 1);
});

test("ide-004 last: failed child.kill with captured PID still escalates through process-group fallback", async () => {
  if (process.platform === "win32") return;
  reset();
  baseConfig();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const pid = 424252;
  const proc = {
    pid,
    exitCode: null,
    signalCode: null,
    kill() {
      this.signals.push("failed");
      return false;
    },
    signals: [],
    once() {},
    removeListener() {},
  };
  client._serverProcess = proc;
  const groupSignals = [];
  const originalKill = process.kill;
  process.kill = function (target, signal) {
    if (target === -pid) {
      groupSignals.push(signal);
      return true;
    }
    return originalKill.call(this, target, signal);
  };
  try {
    const started = Date.now();
    await ext.deactivate();
    assert.ok(Date.now() - started < 500, "fallback teardown must remain bounded");
  } finally {
    process.kill = originalKill;
  }
  assert.deepEqual(proc.signals, ["failed", "failed"], "kill attempted for both signals");
  assert.ok(groupSignals.includes("SIGTERM"));
  assert.ok(groupSignals.includes("SIGKILL"));
  assert.equal(client.disposeCount, 1);
});

test("ide-004 last: bounded transport preserves writer and disposes original reader exactly once", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({ withServerProcess: true, withBoundedTransport: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1);
  const transports = client._lastTransports;
  assert.ok(transports?.reader instanceof BoundedStreamMessageReader);
  assert.ok(transports.writer, "transport writer must be preserved");
  const messages = [];
  transports.reader.onError((error) => assert.fail(`unexpected error: ${error.message}`));
  transports.reader.listen((message) => messages.push(message));
  // Mixed-case header names are valid per the LSP framing grammar.
  client._serverProcess.stdout.write(frame({ id: 1, result: [] }, "content-length"));
  assert.deepEqual(messages, [{ id: 1, result: [] }]);

  // The original unbounded reader must be disposed exactly once after the
  // bounded replacement is verified, while the writer stays untouched.
  assert.equal(client._originalReaderDisposeCount, 1);
  assert.notEqual(client._rawTransports.reader, undefined);
  assert.ok(client._rawTransports.reader instanceof BoundedStreamMessageReader);
  // Deactivation must not dispose the same original reader again.
  await ext.deactivate();
  assert.equal(client._originalReaderDisposeCount, 1);
});

test("ide-004 last: bounded transport fails closed on unsupported chunks without delivering messages", () => {
  for (const badChunk of [null, 42, { not: "bytes" }]) {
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
      destroy() {
        this.destroyed = true;
      },
      emit(event, value) {
        for (const fn of [...(this.listeners.get(event) ?? [])]) fn(value);
      },
    };
    const reader = new BoundedStreamMessageReader(synthetic, 1024);
    const errors = [];
    const messages = [];
    reader.onError((error) => errors.push(error));
    reader.listen((message) => messages.push(message));
    synthetic.emit("data", badChunk);
    assert.equal(messages.length, 0, `chunk ${String(badChunk)} must not be delivered`);
    assert.equal(errors.length, 1, `chunk ${String(badChunk)} must fail closed`);
    assert.match(errors[0].message, /unsupported transport chunk|invalid transport chunk/);
    assert.equal(synthetic.destroyed, true);
  }
});

test("ide-004 last: bounded document bounds accept exact line/total caps and reject one over", () => {
  assert.equal(
    validateDocumentBounds({
      lineCount: 1,
      lineLengths: [MAX_DOCUMENT_LINE_LENGTH],
      lineTexts: ["a".repeat(MAX_DOCUMENT_LINE_LENGTH)],
    }),
    true,
  );
  assert.equal(
    validateDocumentBounds({
      lineCount: 1,
      lineLengths: [MAX_DOCUMENT_LINE_LENGTH + 1],
      lineTexts: ["a".repeat(MAX_DOCUMENT_LINE_LENGTH + 1)],
    }),
    false,
  );

  const exactLines = Array.from({ length: 10 }, () => MAX_DOCUMENT_TOTAL_CHARS / 10);
  assert.equal(
    validateDocumentBounds({ lineCount: 10, lineLengths: exactLines }),
    true,
  );
  const overLines = [...exactLines.slice(0, 9), exactLines[9] + 1];
  assert.equal(
    validateDocumentBounds({ lineCount: 10, lineLengths: overLines }),
    false,
  );
  assert.equal(
    validateDocumentBounds({
      lineCount: MAX_DOCUMENT_LINES + 1,
      lineLengths: Array.from({ length: MAX_DOCUMENT_LINES + 1 }, () => 0),
    }),
    false,
  );
});

test("ide-004 last: invalid server.args lengths and sparse/entry edge cases fail closed", () => {
  const badLengths = [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, MAX_SERVER_ARGS + 1];
  for (const length of badLengths) {
    const args = new Proxy(["lsp"], {
      get(target, property, receiver) {
        if (property === "length") return length;
        return Reflect.get(target, property, receiver);
      },
    });
    assert.throws(
      () => validateServerConfig("rb", args),
      /redblue\.server\.args/,
      `length ${String(length)} must reject`,
    );
  }

  const controlArg = ["\u0000"];
  assert.throws(() => validateServerConfig("rb", controlArg), /server\.args/);
  const longArg = ["x".repeat(4097)];
  assert.throws(() => validateServerConfig("rb", longArg), /server\.args/);
  const sparse = new Array(3);
  sparse[0] = "lsp";
  assert.throws(() => validateServerConfig("rb", sparse), /server\.args/);
});

test("ide-004 last: deactivate resolves only after SIGKILL escalation for a running SIGTERM-ignoring server", async () => {
  reset();
  baseConfig({ stopTimeoutMs: 20 });
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1);
  assert.equal(client.disposeCount, 0);

  await ext.deactivate();
  assert.ok(client._serverProcess.signals.includes("SIGTERM"));
  assert.ok(client._serverProcess.signals.includes("SIGKILL"));
  assert.equal(client._serverProcess.signalCode, "SIGKILL");
  assert.equal(client.disposeCount, 1);
  assert.equal(vscode.__state().killedProcesses, 1);
});

test("ide-004 last: exact max frame cap is accepted while one byte over fails before JSON.parse", () => {
  const payload = { id: 5, result: [] };
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const exact = new PassThrough();
  exact.on("error", () => {});
  const okMessages = [];
  const okReader = new BoundedStreamMessageReader(exact, body.length);
  okReader.onError((error) => assert.fail(`unexpected error: ${error.message}`));
  okReader.listen((message) => okMessages.push(message));
  exact.write(frame(payload));
  assert.deepEqual(okMessages, [payload]);
  okReader.dispose();

  const over = new PassThrough();
  over.on("error", () => {});
  const errors = [];
  const messages = [];
  const overReader = new BoundedStreamMessageReader(over, body.length - 1);
  overReader.onError((error) => errors.push(error));
  overReader.listen((message) => messages.push(message));
  const originalParse = JSON.parse;
  let parses = 0;
  JSON.parse = (...args) => {
    parses += 1;
    return originalParse(...args);
  };
  try {
    over.write(frame(payload));
  } finally {
    JSON.parse = originalParse;
  }
  assert.equal(parses, 0, "over-cap frame must not be parsed");
  assert.deepEqual(messages, []);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /exceeds/);
  overReader.dispose();
});

test("ide-004 last: MAX_LSP_RESPONSE_BYTES cap rejects oversized response before allocation", () => {
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream);
  const errors = [];
  reader.onError((error) => errors.push(error));
  reader.listen(() => assert.fail("oversized response must never be delivered"));
  stream.write(`Content-Length: ${MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n`);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /exceeds/);
  reader.dispose();
});
