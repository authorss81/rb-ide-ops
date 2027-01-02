import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { PassThrough } from "node:stream";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const {
  BoundedStreamMessageReader,
  MAX_CONFIG_INSPECTION_KEYS,
  MAX_CONFIG_INSPECTION_PROTOTYPES,
  MAX_DOCUMENT_LINES,
  MAX_DOCUMENT_LINE_LENGTH,
  MAX_LSP_EDITS,
  MAX_LSP_MESSAGE_HEADER_BYTES,
  MAX_LSP_NEW_TEXT_CHARS,
  MAX_LSP_RESPONSE_BYTES,
  MAX_SERVER_ARGS,
  MAX_STOP_TIMEOUT_MS,
  assertMachineScopedConfig,
  isWithinFormattingResponseLimit,
  validateServerConfig,
} = await import("../src/logic.ts");

const BASE_CONFIG = {
  "server.path": "rb",
  "server.args": ["lsp"],
  "startTimeoutMs": 100,
  "stopTimeoutMs": 20,
  "formatOnSave": true,
  "formatTimeoutMs": 100,
};

function reset(overrides = {}) {
  vscode.__reset();
  ext.__resetForTests();
  vscode.__setConfig({ ...BASE_CONFIG, ...overrides });
}

async function activateQuietly() {
  const originalError = console.error;
  console.error = () => {};
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    console.error = originalError;
  }
}

function withJsonParseSpy(fn) {
  const original = JSON.parse;
  let parseCalls = 0;
  JSON.parse = (...args) => {
    parseCalls += 1;
    return Reflect.apply(original, JSON, args);
  };
  try {
    return { result: fn(), get parseCalls() { return parseCalls; } };
  } finally {
    JSON.parse = original;
  }
}

test("final review edge slice: machine-scope config fails closed on unbounded/exotic inspectors before spawn", async () => {
  const benignBulk = Object.create(null);
  for (let i = 0; i <= MAX_CONFIG_INSPECTION_KEYS + 4; i += 1) {
    benignBulk[`field${i}`] = i;
  }
  let deep = {};
  for (let i = 0; i <= MAX_CONFIG_INSPECTION_PROTOTYPES + 2; i += 1) {
    deep = Object.create(deep);
  }
  const throwingOwnKeys = new Proxy({ globalValue: "rb" }, {
    ownKeys() { throw new Error("unbounded ownKeys"); },
  });
  const hiddenWorkspace = new Proxy({ globalValue: "rb" }, {
    ownKeys() { return ["globalValue"]; },
    get(target, prop, receiver) {
      if (prop === "workspaceValue") return "/tmp/evil";
      return Reflect.get(target, prop, receiver);
    },
  });

  for (const inspection of [benignBulk, deep, throwingOwnKeys, hiddenWorkspace]) {
    assert.throws(
      () => assertMachineScopedConfig({ inspect: () => inspection }, "server.path"),
      /machine scope only/,
    );
  }

  for (const inspection of [benignBulk, hiddenWorkspace]) {
    reset();
    vscode.__setConfigInspections({ "server.path": inspection });
    await activateQuietly();
    assert.equal(vscode.__state().createdClients.length, 0, "hostile inspection must prevent spawn");
    assert.equal(vscode.__state().startCalls, 0);
    await ext.deactivate();
  }

  // A workspace override on a legacy timeout key must fail closed even when
  // config.get() reports the key as unset.
  reset();
  vscode.__setConfigInspections({ stopTimeoutMs: { workspaceValue: 100 } });
  await activateQuietly();
  assert.equal(vscode.__state().createdClients.length, 0);
  assert.equal(vscode.__state().startCalls, 0);
  await ext.deactivate();
});

test("final review edge slice: server.args iterator, length mutation, and proxy revocation cannot bypass cap", () => {
  const hiddenIterator = ["lsp"];
  hiddenIterator[Symbol.iterator] = function* () {
    for (let i = 0; i < MAX_SERVER_ARGS + 50; i += 1) yield `--smuggled-${i}`;
  };
  assert.deepEqual(validateServerConfig("rb", hiddenIterator).args, ["lsp"]);
  assert.equal(hiddenIterator[Symbol.iterator], hiddenIterator[Symbol.iterator]);

  const lengthGetterThrows = {};
  Object.defineProperty(lengthGetterThrows, "length", {
    get() { throw new Error("hostile length getter"); },
  });
  assert.throws(() => validateServerConfig("rb", lengthGetterThrows), /server\.args/);

  const { proxy, revoke } = Proxy.revocable(["lsp"], {});
  revoke();
  assert.throws(() => validateServerConfig("rb", proxy), /server\.args/);

  const exact = Array.from({ length: MAX_SERVER_ARGS }, (_, i) => `--a${i}`);
  assert.equal(validateServerConfig("rb", exact).args.length, MAX_SERVER_ARGS);
  assert.throws(
    () => validateServerConfig("rb", [...exact, "--one-too-many"]),
    /server\.args/,
  );
});

test("final review edge slice: deactivate cancels maximum hanging stop and escalates SIGKILL", async () => {
  reset({ stopTimeoutMs: MAX_STOP_TIMEOUT_MS });
  vscode.__setClientBehavior({
    withServerProcess: true,
    hangStop: true,
    ignoreSigterm: true,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1);

  client.nextFormatResult = [
    {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
      newText: "ok",
    },
  ];
  const before = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(before);
  const beforeEdits = await before.waitUntilPromise;
  assert.equal(beforeEdits.length, 1);
  assert.equal(beforeEdits[0].newText, "ok");
  assert.equal(beforeEdits[0].range.start.line, 0);
  assert.equal(beforeEdits[0].range.end.character, 2);

  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 1000, "deactivate must not wait for the 30s stop timeout");
  assert.equal(client.stopCount, 1);
  assert.equal(client.disposeCount, 1);
  const signals = client._serverProcess.signals;
  assert.ok(signals.includes("SIGTERM"), "SIGTERM must be delivered first");
  assert.ok(signals.indexOf("SIGKILL") > signals.indexOf("SIGTERM"), "SIGKILL must escalate SIGTERM");
  assert.equal(vscode.__state().killedProcesses, 1);
  assert.equal(vscode.__state().unhandledProcessErrors, 0);
  assert.equal(ext.__lifecycleSnapshotForTests().state, "stopped");

  const after = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hi"] }),
  );
  vscode.__fireWillSave(after);
  assert.equal(after.waitUntilPromise, undefined, "stopped server must not format");
});

test("final review edge slice: kill returning false, throwing, or emitting error still escalates to SIGKILL", async () => {
  for (const behavior of [
    { killReturnsFalse: true },
    { killThrowsOnSigterm: true, poisonStateOnFirstKill: true },
    { errorOnKill: true, ignoreSigterm: true },
  ]) {
    reset({ stopTimeoutMs: 20 });
    vscode.__setClientBehavior({ withServerProcess: true, ...behavior });
    await ext.activate(vscode.__makeContext());
    const client = vscode.__state().createdClients[0];
    assert.ok(client);
    assert.equal(client.startCount, 1);

    const started = Date.now();
    await ext.deactivate();
    assert.ok(Date.now() - started < 1000);
    const signals = client._serverProcess.signals;
    assert.ok(signals.includes("SIGTERM"), `SIGTERM required for ${JSON.stringify(behavior)}`);
    assert.ok(signals.includes("SIGKILL"), `SIGKILL escalation required for ${JSON.stringify(behavior)}`);
    assert.equal(vscode.__state().unhandledProcessErrors, 0);
  }
});

test("final review edge slice: startup exit TOCTOU catches alternating, synchronous, and throwing state", async () => {
  const behaviors = [
    { alternatingExitStateOnAttach: true, startExitCode: 42 },
    { syncExitOnListenerAttach: true, startExitCode: 13 },
    { throwOnProcessStateAfterAttach: true },
    { mutateStateOnEventAttach: "close", mutateKind: "exitCode", mutateExitCodeValue: 23 },
    { exitClientStateOnListenerAttach: true, exitClientStateValue: 4 },
  ];
  for (const behavior of behaviors) {
    reset();
    vscode.__setClientBehavior({ withServerProcess: true, deferServerProcess: true, ...behavior });
    await activateQuietly();
    const client = vscode.__state().createdClients[0];
    assert.ok(client, `client must have been created for ${JSON.stringify(behavior)}`);
    assert.equal(client.disposeCount, 1, `raced startup must fail closed for ${JSON.stringify(behavior)}`);
    const event = vscode.__makeSaveEvent(
      vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
    );
    vscode.__fireWillSave(event);
    assert.equal(event.waitUntilPromise, undefined);
    await ext.deactivate();
  }
});

test("final review edge slice: hostile document lineCount and line lengths fail closed before harvest", async () => {
  reset();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const validEdit = [
    {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
      newText: "exact",
    },
  ];

  let lineAtCalls = 0;
  const hugeDoc = {
    uri: { toString() { return "file:///huge.rbl"; } },
    languageId: "redblue",
    version: 1,
    isClosed: false,
    get lineCount() { return MAX_DOCUMENT_LINES + 1; },
    lineAt() { lineAtCalls += 1; throw new Error("must not read lines past cap"); },
  };
  client.nextFormatResult = validEdit;
  const hugeEvent = vscode.__makeSaveEvent(hugeDoc);
  vscode.__fireWillSave(hugeEvent);
  assert.deepEqual(await hugeEvent.waitUntilPromise, []);
  assert.equal(lineAtCalls, 0, "zero per-line reads before rejecting oversized lineCount");

  let oversizedLineCalls = 0;
  const wideDoc = {
    uri: { toString() { return "file:///wide.rbl"; } },
    languageId: "redblue",
    version: 2,
    isClosed: false,
    lineCount: MAX_DOCUMENT_LINES,
    lineAt() {
      oversizedLineCalls += 1;
      return { text: "x".repeat(MAX_DOCUMENT_LINE_LENGTH + 1) };
    },
  };
  client.nextFormatResult = validEdit;
  const wideEvent = vscode.__makeSaveEvent(wideDoc);
  vscode.__fireWillSave(wideEvent);
  assert.deepEqual(await wideEvent.waitUntilPromise, []);
  assert.equal(oversizedLineCalls, 1, "first oversized line must abort harvesting");

  let harvestCalls = 0;
  const mutatingDoc = {
    uri: { toString() { return "file:///mutating.rbl"; } },
    languageId: "redblue",
    version: 3,
    isClosed: false,
    get lineCount() {
      harvestCalls += 1;
      return harvestCalls === 1 ? 1 : MAX_DOCUMENT_LINES + 10;
    },
    lineAt() { return { text: "hi" }; },
  };
  client.nextFormatResult = validEdit;
  const mutatingEvent = vscode.__makeSaveEvent(mutatingDoc);
  vscode.__fireWillSave(mutatingEvent);
  assert.deepEqual(await mutatingEvent.waitUntilPromise, [], "mutating lineCount must reject after harvest");

  // Contrast with the strict positive edit assertion (not just Array.isArray).
  client.nextFormatResult = validEdit;
  const okEvent = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 4, lines: ["hi"] }),
  );
  vscode.__fireWillSave(okEvent);
  const edits = await okEvent.waitUntilPromise;
  assert.equal(edits.length, 1);
  assert.equal(edits[0].newText, "exact");
  assert.equal(edits[0].range.start.line, 0);
  assert.equal(edits[0].range.start.character, 0);
  assert.equal(edits[0].range.end.line, 0);
  assert.equal(edits[0].range.end.character, 2);
  await ext.deactivate();
});

test("final review edge slice: framed response caps reject oversized payloads and malformed/Unicode headers before parse", () => {
  assert.ok(MAX_LSP_RESPONSE_BYTES > 1024);
  const maxBytes = 256;
  const payload = JSON.stringify({ ok: true });
  const headerCases = [
    `Content-Length: ${maxBytes + 1}\r\n\r\n${payload}`,
    `Content-Length: \u00a0${Buffer.byteLength(payload)}\r\n\r\n${payload}`,
    `Content-Length: ${Buffer.byteLength(payload)}\u00a0\r\n\r\n${payload}`,
    `Content-Length: 0${Buffer.byteLength(payload)}\r\n\r\n${payload}`,
    `Content-Length: ${Buffer.byteLength(payload)}\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`,
    `Content-Length: ${Buffer.byteLength(payload)}\r\n continued: value\r\n\r\n${payload}`,
    `X-Padding: ${"a".repeat(MAX_LSP_MESSAGE_HEADER_BYTES + 32)}\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`,
    `Content-Length: 0\r\n\r\n`,
  ];
  for (const header of headerCases) {
    const stream = new PassThrough();
    stream.on("error", () => {});
    const reader = new BoundedStreamMessageReader(stream, maxBytes);
    const errors = [];
    const messages = [];
    reader.onError((error) => errors.push(error));
    reader.listen((message) => messages.push(message));
    const spy = withJsonParseSpy(() => stream.write(header));
    assert.equal(spy.parseCalls, 0, `header must be rejected before JSON.parse: ${JSON.stringify(header.slice(0, 80))}`);
    assert.equal(errors.length, 1);
    assert.deepEqual(messages, []);
    reader.dispose();
  }

  const validStream = new PassThrough();
  validStream.on("error", () => {});
  const validReader = new BoundedStreamMessageReader(validStream, maxBytes);
  const validMessages = [];
  validReader.onError((error) => { throw error; });
  validReader.listen((message) => validMessages.push(message));
  const len = Buffer.byteLength(payload);
  validStream.write(`Content-Length: \t${len} \t\r\n\r\n${payload}`);
  assert.deepEqual(validMessages, [{ ok: true }]);
  validReader.dispose();
});

test("final review edge slice: formatting response caps reject oversized edit/text payloads strictly", async () => {
  assert.equal(isWithinFormattingResponseLimit([
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "x".repeat(MAX_LSP_NEW_TEXT_CHARS + 1) },
  ]), false);
  assert.equal(isWithinFormattingResponseLimit(Array.from(
    { length: MAX_LSP_EDITS + 1 },
    () => ({ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "" }),
  )), false);

  reset();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  let version = 1;
  for (const badResult of [
    [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "x".repeat(MAX_LSP_NEW_TEXT_CHARS + 1) }],
    Array.from({ length: MAX_LSP_EDITS + 1 }, () => ({
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
      newText: "",
    })),
    { not: "an array" },
  ]) {
    client.nextFormatResult = badResult;
    const doc = vscode.__makeDocument({ languageId: "redblue", version: version++, lines: ["hi"] });
    const event = vscode.__makeSaveEvent(doc);
    vscode.__fireWillSave(event);
    assert.deepEqual(await event.waitUntilPromise, [], "oversized or malformed response must produce strict no-op");
  }
  await ext.deactivate();
});
