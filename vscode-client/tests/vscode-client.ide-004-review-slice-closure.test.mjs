import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import {
  BoundedStreamMessageReader,
  MAX_CONFIG_INSPECTION_KEYS,
  MAX_CONFIG_INSPECTION_PROTOTYPES,
  assertMachineScopedConfig,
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

function requestFormat(document) {
  const event = vscode.__makeSaveEvent(document);
  vscode.__fireWillSave(event);
  return event.waitUntilPromise;
}

function frame(obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  return Buffer.concat([
    Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"),
    body,
  ]);
}

function makeReadable() {
  const listeners = new Map();
  return {
    listeners,
    on(event, fn) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
    },
    removeListener(event, fn) {
      listeners.set(
        event,
        (listeners.get(event) ?? []).filter((entry) => entry !== fn),
      );
    },
    destroy() { this.destroyed = true; },
    emit(event, value) {
      for (const fn of [...(listeners.get(event) ?? [])]) fn(value);
    },
  };
}

test("ide-004 closure: cyclic createMessageTransports prototype fails closed without hanging startup", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({ cyclicTransportPrototype: true });
  await ext.activate(vscode.__makeContext());

  const client = vscode.__state().createdClients[0];
  assert.ok(client, "client must have been constructed so transport wiring can fail closed");
  assert.equal(client.startCount, 0, "server must not be started without a bounded transport");
  assert.equal(client.disposeCount, 1, "client must be disposed on fail-closed startup");

  const event = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "no server may format after failed transport attach");
});

test("ide-004 closure: oversized configuration inspection key set fails closed before spawn", async () => {
  reset();
  const hugeInspection = {};
  for (let i = 0; i <= MAX_CONFIG_INSPECTION_KEYS + 10; i += 1) {
    hugeInspection[`customScope${i}`] = undefined;
  }
  hugeInspection.workspaceValue = "rb";
  baseConfig();
  vscode.__setConfigInspections({ "server.path": hugeInspection });

  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 0, "unbounded inspection must not spawn server");
  assert.equal(vscode.__state().startCalls, 0);
});

test("ide-004 closure: deep configuration inspection prototype chain fails closed", () => {
  let root = { key: "server.path" };
  for (let i = 0; i <= MAX_CONFIG_INSPECTION_PROTOTYPES + 2; i += 1) {
    root = Object.create(root);
  }
  assert.throws(() => assertMachineScopedConfig({ inspect: () => root }, "server.path"));
});

test("ide-004 closure: first bounded frame succeeds while concatenated oversized frame fails before parse", () => {
  const readable = makeReadable();
  const maxBytes = 128;
  const reader = new BoundedStreamMessageReader(readable, maxBytes);
  const messages = [];
  const errors = [];
  reader.onError((error) => errors.push(error));
  reader.listen((message) => messages.push(message));

  const good = frame({ id: 1, result: "ok" });
  const badBody = Buffer.from(JSON.stringify({ id: 2, result: "x".repeat(maxBytes * 2) }), "utf8");
  const bad = Buffer.concat([
    Buffer.from(`Content-Length: ${badBody.length}\r\n\r\n`, "ascii"),
    badBody,
  ]);
  readable.emit("data", Buffer.concat([good, bad]));

  assert.deepEqual(messages, [{ id: 1, result: "ok" }]);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /exceeds 128 bytes/);
  assert.equal(readable.destroyed, true);
  assert.equal((readable.listeners.get("data") ?? []).length, 0);
});

test("ide-004 closure: hostile mutating document.lineCount is rejected before applying edits", async () => {
  reset();
  baseConfig();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" },
  ];

  let reads = 0;
  let lineAtCalls = 0;
  const doc = {
    uri: { toString() { return "file:///mutating.rbl"; } },
    languageId: "redblue",
    version: 1,
    isClosed: false,
    get lineCount() {
      reads += 1;
      return reads === 1 ? 1 : Number.MAX_SAFE_INTEGER;
    },
    lineAt() {
      lineAtCalls += 1;
      return { text: "hi" };
    },
  };
  assert.deepEqual(await requestFormat(doc), []);
  assert.equal(lineAtCalls, 1, "lineCount must be snapshotted once and bounded");
});

test("ide-004 closure: SIGTERM-ignoring child with alternating exit getters still escalates to SIGKILL", async () => {
  reset();
  baseConfig({ stopTimeoutMs: 20 });
  vscode.__setClientBehavior({ withServerProcess: true, ignoreSigterm: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1);

  const proc = client._serverProcess;
  let reads = 0;
  let storedSignal = null;
  // Alternate between "alive" and "exited" after startup completes: the first
  // teardown reads must look alive so SIGTERM is sent and escalation runs,
  // while later reads flip to an exited snapshot without an exit event.
  Object.defineProperty(proc, "exitCode", {
    configurable: true,
    get() { reads += 1; return reads <= 4 ? null : 0; },
  });
  Object.defineProperty(proc, "signalCode", {
    configurable: true,
    get() { return reads <= 4 ? undefined : null; },
    set(value) { storedSignal = value; },
  });
  void storedSignal;

  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 1000, "teardown must be bounded");
  assert.ok(proc.signals.includes("SIGTERM"), "SIGTERM must be attempted first");
  assert.ok(proc.signals.includes("SIGKILL"), "ignored SIGTERM must escalate to SIGKILL");
  assert.equal(client.disposeCount, 1);
});

test("ide-004 closure: alternating startup exit getters do not mark a dead child running", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({
    withServerProcess: true,
    alternatingExitStateOnAttach: true,
    startExitCode: 9,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.disposeCount, 1, "startup must fail closed on observed exit state");

  const event = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "dead server must never format");
});
