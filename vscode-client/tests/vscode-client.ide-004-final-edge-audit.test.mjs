import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import {
  BoundedStreamMessageReader,
  MAX_DOCUMENT_LINES,
  MAX_LSP_RESPONSE_BYTES,
  MAX_SERVER_ARGS,
  validateDocumentBounds,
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

function makeEvent(document, result) {
  const client = vscode.__state().createdClients[0];
  client.nextFormatResult = result;
  const event = vscode.__makeSaveEvent(document);
  vscode.__fireWillSave(event);
  return event;
}

const validEdit = [
  {
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
    newText: "formatted",
  },
];

test("ide-004 audit: running server with 30s hanging stop and ignored SIGTERM cancels immediately and SIGKILLs", async () => {
  reset();
  // A huge stop timeout proves cancellation on disposal rather than waiting
  // for the stop bound to expire.
  baseConfig({ stopTimeoutMs: 30000 });
  vscode.__setClientBehavior({ withServerProcess: true, hangStop: true, ignoreSigterm: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1, "server must be running before stop fallback is exercised");
  assert.equal(client.stopCount, 0);

  const before = await makeEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
    validEdit,
  ).waitUntilPromise;
  assert.equal(before.length, 1, "running server must return real edits");
  assert.equal(before[0].newText, "formatted");

  const started = Date.now();
  await ext.deactivate();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, `disposal must cancel hung stop quickly, took ${elapsed}ms`);
  assert.equal(client.stopCount, 1, "stop must be attempted on the running server");
  assert.equal(client.disposeCount, 1);
  assert.ok(client._serverProcess.signals.includes("SIGTERM"), "SIGTERM must be sent");
  assert.ok(client._serverProcess.signals.includes("SIGKILL"), "ignored SIGTERM must escalate to SIGKILL");
  assert.equal(client._serverProcess.killed, true);
  assert.equal(vscode.__state().killedProcesses, 1);

  const after = makeEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hi"] }),
    validEdit,
  );
  assert.equal(after.waitUntilPromise, undefined, "finalized server must not format");
});

test("ide-004 audit: child ignoring SIGTERM and SIGKILL still bounds teardown and disables formatting", async () => {
  reset();
  baseConfig({ stopTimeoutMs: 10 });
  vscode.__setClientBehavior({ withServerProcess: true, neverExitOnKill: true, hangStop: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1);

  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 1000, "teardown must not hang on a SIGKILL-ignoring child");
  assert.deepEqual(client._serverProcess.signals, ["SIGTERM", "SIGKILL"]);
  assert.equal(client.disposeCount, 1);
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");

  const after = makeEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
    validEdit,
  );
  assert.equal(after.waitUntilPromise, undefined, "dead server must not format");
});

test("ide-004 audit: unreadable initial process exit state fails closed with direct SIGKILL", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({ withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1);
  const proc = client._serverProcess;
  Object.defineProperty(proc, "exitCode", {
    configurable: true,
    get() { throw new Error("hostile exitCode getter"); },
  });
  Object.defineProperty(proc, "signalCode", {
    configurable: true,
    get() { throw new Error("hostile signalCode getter"); },
  });

  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 1000, "fail-closed teardown stays bounded");
  assert.deepEqual(proc.signals, ["SIGKILL"], "unreadable state must not grant a SIGTERM window");
  assert.equal(client.disposeCount, 1);
});

test("ide-004 audit: startup exit TOCTOU raced without an exit event fails closed", async () => {
  for (const behavior of [
    { withServerProcess: true, exitOnListenerAttach: true, startExitCode: 9 },
    { withServerProcess: true, exitClientStateOnListenerAttach: true, exitClientStateValue: 1 },
    { withServerProcess: true, exitClientStateOnListenerAttach: true, exitClientStateValue: 4 },
  ]) {
    reset();
    baseConfig();
    vscode.__setClientBehavior(behavior);
    await ext.activate(vscode.__makeContext());
    const client = vscode.__state().createdClients[0];
    assert.ok(client, "client must have been constructed");
    assert.equal(client.disposeCount, 1, "client must be disposed after raced exit");
    assert.deepEqual(ext.__lifecycleSnapshotForTests(), { state: "stopped", generation: 0, exits: 1 });
    const after = makeEvent(
      vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
      validEdit,
    );
    assert.equal(after.waitUntilPromise, undefined, "dead server must not format");
  }
});

test("ide-004 audit: fail-open machine-scope config and hostile args iterator cannot bypass spawn", async () => {
  const hostileInspectors = [
    ["missing inspect", undefined],
    ["thenable inspection", () => Promise.resolve({ key: "server.path" })],
    ["workspace override", () => ({ key: "server.path", workspaceValue: "evil" })],
    ["throwing scope getter", () => ({ get workspaceFolderValue() { throw new Error("boom"); } })],
  ];
  const originalGetConfiguration = vscode.workspace.getConfiguration;
  try {
    for (const [label, inspect] of hostileInspectors) {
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
      const originalError = console.error;
      console.error = () => {};
      try {
        await ext.activate(vscode.__makeContext());
      } finally {
        console.error = originalError;
      }
      assert.equal(vscode.__state().createdClients.length, 0, `${label} must not spawn`);
      assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");
    }
  } finally {
    vscode.workspace.getConfiguration = originalGetConfiguration;
  }

  reset();
  baseConfig();
  const hostileArgs = ["lsp"];
  Object.defineProperty(hostileArgs, Symbol.iterator, {
    value: function* () {
      for (let i = 0; i < MAX_SERVER_ARGS * 10; i += 1) yield `arg-${i}`;
    },
  });
  baseConfig({ "server.args": hostileArgs });
  await ext.activate(vscode.__makeContext());
  const clients = vscode.__state().createdClients;
  assert.equal(clients.length, 1, "valid indexed server.args must still start");
  assert.deepEqual(
    clients[0].serverOptions.args,
    ["lsp"],
    "hostile iterator values must never reach spawn",
  );
  assert.equal(clients[0].startCount, 1);

  reset();
  const oversizedArgs = ["lsp"];
  oversizedArgs.length = MAX_SERVER_ARGS + 1;
  baseConfig({ "server.args": oversizedArgs });
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 0, "oversized args length must block spawn");
});

test("ide-004 audit: line-count caps are enforced before iteration while exact cap still formats", async () => {
  reset();
  baseConfig();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1);

  const hostileDoc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  hostileDoc.lineCount = MAX_DOCUMENT_LINES + 1;
  let calls = 0;
  hostileDoc.lineAt = () => { calls += 1; return { text: "x" }; };
  const hostileEdits = await makeEvent(hostileDoc, validEdit).waitUntilPromise;
  assert.deepEqual(hostileEdits, []);
  assert.equal(calls, 0, "must not iterate when lineCount exceeds the hard cap");

  const exactLines = Array.from({ length: MAX_DOCUMENT_LINES }, () => "a");
  const exactDoc = vscode.__makeDocument({ languageId: "redblue", version: 2, lines: exactLines });
  const exactBounds = {
    lineCount: exactDoc.lineCount,
    lineLengths: exactLines.map((line) => line.length),
    lineTexts: exactLines,
  };
  assert.equal(validateDocumentBounds(exactBounds), true, "exact MAX_DOCUMENT_LINES bounds are valid");
  const exactEdit = await makeEvent(exactDoc, [
    {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      newText: "formatted",
    },
  ]).waitUntilPromise;
  assert.equal(exactEdit.length, 1, "exact cap must still apply valid edits");
  assert.equal(exactEdit[0].newText, "formatted");
});

function frame(obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  return Buffer.concat([
    Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"),
    body,
  ]);
}

test("ide-004 audit: frame-size cap rejects cap+1 before JSON.parse and accepts exact cap", async () => {
  const maxBytes = 1024;
  const payload = "a".repeat(maxBytes);
  // Build a valid JSON frame whose body length is exactly cap+1 bytes.
  const oversizedBody = Buffer.from(JSON.stringify({ data: "b".repeat(maxBytes) }), "utf8");
  assert.ok(oversizedBody.length > maxBytes);
  const exactBody = Buffer.from(JSON.stringify({ data: payload.slice(0, maxBytes - 11) }), "utf8");
  assert.equal(exactBody.length, maxBytes);

  const originalParse = JSON.parse;
  let parseCalls = 0;
  JSON.parse = (...args) => { parseCalls += 1; return Reflect.apply(originalParse, JSON, args); };
  try {
    const readable = {
      listeners: new Map(),
      on(event, listener) {
        if (!this.listeners.has(event)) this.listeners.set(event, []);
        this.listeners.get(event).push(listener);
      },
      removeListener(event, listener) {
        const list = this.listeners.get(event) ?? [];
        this.listeners.set(event, list.filter((entry) => entry !== listener));
      },
      destroy() {},
      emit(event, value) {
        for (const listener of [...(this.listeners.get(event) ?? [])]) listener(value);
      },
    };
    const reader = new BoundedStreamMessageReader(readable, maxBytes);
    const messages = [];
    const errors = [];
    reader.onError((error) => errors.push(error));
    reader.listen((message) => messages.push(message));

    const header = Buffer.from(`Content-Length: ${oversizedBody.length}\r\n\r\n`, "ascii");
    readable.emit("data", Buffer.concat([header, oversizedBody]));
    assert.equal(parseCalls, 0, "oversized frame must be rejected before JSON.parse");
    assert.equal(messages.length, 0);
    assert.equal(errors.length, 1, "oversized frame must fire an error");
    assert.match(errors[0].message, /exceeds 1024 bytes/);

    const exactReader = new BoundedStreamMessageReader(readable, MAX_LSP_RESPONSE_BYTES);
    const exactMessages = [];
    exactReader.onError((error) => { throw error; });
    exactReader.listen((message) => exactMessages.push(message));
    const exactHeader = Buffer.from(`Content-Length: ${exactBody.length}\r\n\r\n`, "ascii");
    readable.emit("data", Buffer.concat([exactHeader, exactBody]));
    assert.equal(exactMessages.length, 1, "exact-cap frame must be delivered");
  } finally {
    JSON.parse = originalParse;
  }
});
