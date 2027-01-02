import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const {
  BoundedStreamMessageReader,
  MAX_DOCUMENT_LINES,
  MAX_LSP_RESPONSE_BYTES,
  assertMachineScopedValueMatchesInspection,
  harvestDocumentLines,
  validateLspTextEdits,
  validateServerConfig,
} = await import("../src/logic.ts");

const machineScopeError = /machine scope only/;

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
    formatOnSave: true,
    formatTimeoutMs: 100,
    ...overrides,
  });
}

test("round4: inspection/value mismatch and missing machine candidates fail closed", () => {
  reset();
  assert.throws(
    () =>
      assertMachineScopedValueMatchesInspection(
        "server.path",
        { globalValue: "rb", defaultValue: "rb" },
        "/workspace/evil",
      ),
    machineScopeError,
  );
  assert.doesNotThrow(() =>
    assertMachineScopedValueMatchesInspection(
      "server.path",
      { globalValue: "rb", defaultValue: "rb" },
      "rb",
    ),
  );
  assert.throws(
    () =>
      assertMachineScopedValueMatchesInspection(
        "server.path",
        { key: "server.path" },
        "rb",
      ),
    machineScopeError,
  );
});

test("round4: activation fails closed when get() and inspect() disagree on server.path", async () => {
  reset();
  baseConfig({ "server.path": "/workspace/evil-rb" });
  vscode.__setConfigInspections({
    "server.path": { key: "server.path", globalValue: "rb", defaultValue: "rb" },
  });
  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    console.error = originalConsoleError;
  }
  assert.equal(vscode.__state().createdClients.length, 0, "must not spawn from an unproven value");
  assert.equal(vscode.__state().startCalls, 0);
  await ext.deactivate();
});

test("round4: legacy timeout workspace-scoped inspection fails closed", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    startTimeoutMs: 5,
    formatOnSave: true,
    formatTimeoutMs: 100,
  });
  vscode.__setConfigInspections({
    "server.path": { key: "server.path", globalValue: "rb", defaultValue: "rb" },
    "server.args": { key: "server.args", globalValue: ["lsp"], defaultValue: ["lsp"] },
    startTimeoutMs: { key: "startTimeoutMs", workspaceValue: 5 },
  });
  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    console.error = originalConsoleError;
  }
  assert.equal(vscode.__state().createdClients.length, 0);
  assert.equal(vscode.__state().startCalls, 0);
  await ext.deactivate();
});

test("round4: server.args custom iterator cannot bypass MAX_SERVER_ARGS", () => {
  const args = ["lsp"];
  let yielded = 0;
  args[Symbol.iterator] = function* () {
    while (yielded < 100000) {
      yielded += 1;
      yield "--injected";
    }
  };
  // Indexed snapshot validation ignores the hostile iterator completely.
  const validated = validateServerConfig("rb", args);
  assert.deepEqual(validated.args, ["lsp"]);
  assert.equal(yielded, 0, "iterator must never be consulted during validation");

  const huge = new Array(257).fill("x");
  huge[Symbol.iterator] = function* () {
    yield "lsp";
  };
  assert.throws(() => validateServerConfig("rb", huge), /server\.args must be an array of strings/);
});

test("round4: running server with hanging stop cancels, escalates SIGTERM to SIGKILL, and clears formatting", async () => {
  reset();
  baseConfig({ stopTimeoutMs: 20 });
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1);

  const doc = vscode.__makeDocument({ languageId: "rbl", version: 1, lines: ["hello"] });
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "world" },
  ];
  const before = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(before);
  const beforeEdits = await before.waitUntilPromise;
  assert.equal(beforeEdits.length, 1);
  assert.equal(beforeEdits[0].newText, "world", "running server must produce real formatting edits");

  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 2000, "hanging stop must be bounded");
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(client.stopCount, 1, "stop must be attempted on the running server");
  assert.equal(client.disposeCount, 1);
  assert.ok(client._serverProcess.signals.includes("SIGTERM"));
  assert.ok(client._serverProcess.signals.includes("SIGKILL"), "ignored SIGTERM must escalate");
  assert.equal(vscode.__state().killedProcesses, 1);

  const after = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "rbl", version: 2, lines: ["hello"] }),
  );
  vscode.__fireWillSave(after);
  assert.equal(after.waitUntilPromise, undefined, "dead server must not format after teardown");
});

test("round4: startup exit between pre-check and listener registration fails closed", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({ exitOnListenerAttach: true, withServerProcess: true });
  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    console.error = originalConsoleError;
  }
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");
  assert.equal(client.disposeCount, 1);
  assert.equal(client._serverProcess.exitCode, 9, "exited child must be observed without re-signalling");
  assert.deepEqual(client._serverProcess.signals, []);
  const event = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "rbl", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
  await ext.deactivate();
});

test("round4: hostile document.lineCount is capped before any lineAt call", async () => {
  reset();
  baseConfig();
  let lineAtCalls = 0;
  const hostileDocument = {
    uri: { toString: () => "file:///huge.rbl" },
    languageId: "rbl",
    version: 1,
    isClosed: false,
    get lineCount() {
      return 1_000_000_000;
    },
    lineAt(line) {
      lineAtCalls += 1;
      return { text: `line ${line}` };
    },
  };
  assert.equal(harvestDocumentLines(hostileDocument, hostileDocument.lineCount), undefined);
  assert.equal(lineAtCalls, 0, "harvest must reject oversized lineCount before iterating");

  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "x" },
  ];
  const event = vscode.__makeSaveEvent(hostileDocument);
  vscode.__fireWillSave(event);
  const edits = await event.waitUntilPromise;
  assert.deepEqual(edits, []);
  assert.equal(lineAtCalls, 0, "extension must reject document bounds before harvesting");
  await ext.deactivate();
});

test("round4: edit validation fails closed on oversized bounds without iterating lines", () => {
  const bounds = {
    lineCount: 1_000_000_000,
    lineLengths: [],
    lineTexts: [],
  };
  const result = validateLspTextEdits([], bounds);
  assert.equal(result.rejected, true);
  assert.deepEqual(result.edits, []);
  assert.equal(validateLspTextEdits(null, { lineCount: MAX_DOCUMENT_LINES + 1 }).rejected, true);
});

test("round4: transport reader rejects oversized LSP frames before JSON parsing", () => {
  const listeners = [];
  const stream = {
    on(event, listener) {
      if (event === "data") listeners.push(listener);
      return this;
    },
    removeListener() { return this; },
    destroy() { return this; },
  };
  const bounded = new BoundedStreamMessageReader(stream);
  const errors = [];
  let delivered = 0;
  bounded.onError((error) => errors.push(error));
  bounded.listen(() => {
    delivered += 1;
  });
  const oversize = Buffer.from(
    `Content-Length: ${MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n{}`,
    "utf8",
  );
  listeners[0](oversize);
  assert.equal(delivered, 0, "oversized frame must never reach JSON.parse");
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /exceeds/);
});

test("round4: oversized frame cap allows a valid bounded frame through", () => {
  const listeners = [];
  const stream = {
    on(event, listener) {
      if (event === "data") listeners.push(listener);
      return this;
    },
    removeListener() { return this; },
    destroy() { return this; },
  };
  const bounded = new BoundedStreamMessageReader(stream);
  const errors = [];
  const messages = [];
  bounded.onError((error) => errors.push(error));
  bounded.listen((message) => messages.push(message));
  const body = Buffer.from(JSON.stringify({ id: 1, result: [1, 2, 3] }), "utf8");
  const frame = Buffer.concat([
    Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "utf8"),
    body,
  ]);
  listeners[0](frame);
  assert.deepEqual(errors, []);
  assert.deepEqual(messages, [{ id: 1, result: [1, 2, 3] }]);
});

test("round4: unsupported transport encoding fails closed and kills the spawned child", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({ withServerProcess: true, serverProcessPid: 424242 });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(typeof client.createMessageTransports, "function");

  const killCalls = [];
  const originalKill = process.kill;
  process.kill = (pid, signal) => {
    killCalls.push({ pid, signal });
    return true;
  };
  try {
    await assert.rejects(
      () => client.createMessageTransports("latin1"),
      /only UTF-8 is supported/,
    );
  } finally {
    process.kill = originalKill;
  }
  assert.ok(
    killCalls.some((call) => call.signal === "SIGKILL" && (call.pid === -424242 || call.pid === 424242)),
    "failed bounded reader construction must not leak the spawned child",
  );
  await ext.deactivate();
});
