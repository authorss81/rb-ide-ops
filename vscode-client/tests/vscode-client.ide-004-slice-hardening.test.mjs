import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { PassThrough } from "node:stream";
import { readFileSync } from "node:fs";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const {
  MAX_DOCUMENT_LINES,
  MAX_SERVER_ARGS,
  MAX_STOP_TIMEOUT_MS,
  BoundedStreamMessageReader,
  assertMachineScopedConfig,
  validateDocumentBounds,
  validateServerConfig,
} = await import("../src/logic.ts");

const BASE_CONFIG = {
  "server.path": "rb",
  "server.args": ["lsp"],
  "server.startTimeoutMs": 500,
  "server.stopTimeoutMs": 100,
  "formatOnSave": true,
  "formatTimeoutMs": 200,
};

function reset() {
  vscode.__reset();
  ext.__resetForTests();
}

function silenceConsole() {
  const origError = console.error;
  const origWarn = console.warn;
  console.error = () => {};
  console.warn = () => {};
  return () => {
    console.error = origError;
    console.warn = origWarn;
  };
}

async function withSilencedConsole(fn) {
  const restore = silenceConsole();
  try {
    return await fn();
  } finally {
    restore();
  }
}

function makeReader(maxBytes = 1024) {
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream, maxBytes);
  const errors = [];
  const messages = [];
  reader.onError((err) => errors.push(err));
  reader.listen((msg) => messages.push(msg));
  return { stream, reader, errors, messages };
}

// ---------------------------------------------------------------------------
// 1. Machine-scope configuration fails closed (no fail-open spawn)
// ---------------------------------------------------------------------------

test("ide-004 slice: machine-scope inspector fails closed on missing/throwing/malformed inspect", () => {
  const badConfigs = [
    undefined,
    null,
    {},
    { get: () => "rb" },
    { inspect: "not-a-function" },
    { inspect() { throw new Error("inspect boom"); } },
    { inspect: () => undefined },
    { inspect: () => null },
    { inspect: () => [] },
    { inspect: () => "clean" },
    { inspect: () => Promise.resolve({}) },
    { inspect: () => ({ then: () => {} }) },
    { inspect: () => ({ key: "server.path", workspaceValue: "/tmp/evil" }) },
    { inspect: () => ({ key: "server.path", workspaceFolderValue: "/tmp/evil" }) },
    { inspect: () => ({ key: "server.path", workspaceLanguageValue: "evil" }) },
  ];
  for (const config of badConfigs) {
    assert.throws(
      () => assertMachineScopedConfig(config, "server.path"),
      /machine scope/,
      `expected fail-closed for ${String(config)}`,
    );
  }
  // Genuine machine/global-scope configuration is accepted.
  assertMachineScopedConfig(
    { get: () => "rb", inspect: () => ({ key: "server.path", defaultValue: "rb", globalValue: "rb" }) },
    "server.path",
  );
});

test("ide-004 slice: workspace-scoped server.path override blocks activation before any client is created", async () => {
  await withSilencedConsole(async () => {
    reset();
    vscode.__setConfig({ ...BASE_CONFIG });
    vscode.__setConfigInspections({
      "server.path": { key: "server.path", globalValue: "rb", workspaceValue: "./evil-server" },
    });
    await ext.activate(vscode.__makeContext());
    assert.equal(vscode.__state().createdClients.length, 0, "workspace override must never spawn a client");
    assert.equal(vscode.__state().startCalls, 0);
    assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");
  });
});

// ---------------------------------------------------------------------------
// 2. server.args iterator cap bypass is closed
// ---------------------------------------------------------------------------

test("ide-004 slice: server.args ignores hostile Symbol.iterator and enforces indexed snapshot cap", async () => {
  const args = ["lsp", "--stdio"];
  let iteratorCalls = 0;
  Object.defineProperty(args, Symbol.iterator, {
    configurable: true,
    value: function* () {
      iteratorCalls += 1;
      for (let i = 0; i < 100000; i += 1) yield `evil-arg-${i}`;
    },
  });
  const validated = validateServerConfig("rb", args, 500, 100);
  assert.deepEqual(validated.args, ["lsp", "--stdio"]);
  assert.equal(iteratorCalls, 0, "custom iterator must never be invoked");

  // Oversized indexed length is rejected even with a benign iterator.
  const tooLong = new Array(MAX_SERVER_ARGS + 1).fill("x");
  assert.throws(() => validateServerConfig("rb", tooLong, 500, 100), /server\.args/);

  // Extension passes only the validated indexed snapshot to the spawned client.
  await withSilencedConsole(async () => {
    reset();
    const extArgs = ["lsp"];
    Object.defineProperty(extArgs, Symbol.iterator, {
      configurable: true,
      value: function* () {
        yield "--injected-flag";
        yield "/tmp/evil";
      },
    });
    vscode.__setConfig({ ...BASE_CONFIG, "server.args": extArgs });
    await ext.activate(vscode.__makeContext());
    assert.equal(vscode.__state().createdClients.length, 1);
    const client = vscode.__state().createdClients[0];
    assert.deepEqual(client.serverOptions.args, ["lsp"]);
    assert.equal(client.serverOptions.options.shell, false);
    await ext.deactivate();
  });
});

// ---------------------------------------------------------------------------
// 3 + 4. Cancellable bounded shutdown and SIGKILL escalation on ignored SIGTERM
// ---------------------------------------------------------------------------

test("ide-004 slice: deactivate cancels 30s hanging stop immediately and SIGKILLs a SIGTERM-ignoring child", async () => {
  await withSilencedConsole(async () => {
    reset();
    vscode.__setConfig({
      ...BASE_CONFIG,
      "server.stopTimeoutMs": MAX_STOP_TIMEOUT_MS, // 30s hostile ceiling
    });
    vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
    await ext.activate(vscode.__makeContext());
    assert.equal(ext.__lifecycleSnapshotForTests()?.state, "running");
    const client = vscode.__state().createdClients[0];

    const started = Date.now();
    await ext.deactivate();
    const elapsed = Date.now() - started;

    assert.ok(elapsed < 2000, `deactivate took ${elapsed}ms; must not wait for 30s stop timeout`);
    assert.ok(client.stopCount >= 1, "client.stop must have been invoked");
    assert.ok(client._serverProcess.signals.includes("SIGTERM"), "SIGTERM attempted first");
    assert.ok(client._serverProcess.signals.includes("SIGKILL"), "ignored SIGTERM must escalate to SIGKILL");
    assert.ok(
      client._serverProcess.signals.indexOf("SIGTERM") < client._serverProcess.signals.indexOf("SIGKILL"),
      "SIGKILL escalation must follow SIGTERM",
    );
    assert.equal(client._serverProcess.signalCode, "SIGKILL");
    assert.equal(vscode.__state().killedProcesses, 1);
    assert.equal(client.disposeCount, 1);
    assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");

    // After deactivate, saves never trigger formatting requests on a dead server.
    const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["a"] });
    const event = vscode.__makeSaveEvent(doc);
    vscode.__fireWillSave(event);
    assert.equal(event.waitUntilPromise, undefined);

    // Repeated deactivate is idempotent and bounded.
    await ext.deactivate();
    assert.equal(vscode.__state().killedProcesses, 1);
  });
});

test("ide-004 slice: restart on hanging-stop SIGTERM-ignoring server tears down old child and formats on replacement", async () => {
  await withSilencedConsole(async () => {
    reset();
    vscode.__setConfig({ ...BASE_CONFIG, "server.stopTimeoutMs": 20 });
    vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
    const context = vscode.__makeContext();
    await ext.activate(context);
    assert.equal(vscode.__state().createdClients.length, 1);
    const first = vscode.__state().createdClients[0];

    const started = Date.now();
    await vscode.__runCommand("redblue.restartServer");
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 3000, `restart took ${elapsed}ms`);
    assert.ok(first._serverProcess.signals.includes("SIGKILL"), "old SIGTERM-ignoring child must be SIGKILLed");

    // Disable hanging behavior for the replacement server and verify real formatting works.
    vscode.__setClientBehavior({ withServerProcess: true });
    // Trigger a fresh activation via deactivate+activate so mock behavior applies cleanly.
    await ext.deactivate();
    reset();
    vscode.__setConfig({ ...BASE_CONFIG });
    await ext.activate(context);
    const client = vscode.__state().createdClients[0];
    assert.ok(client);
    client.nextFormatResult = [
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "hello" },
    ];
    const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["world"] });
    const event = vscode.__makeSaveEvent(doc);
    vscode.__fireWillSave(event);
    const edits = await event.waitUntilPromise;
    assert.ok(Array.isArray(edits), "edits must be an array");
    assert.equal(edits.length, 1, "expected exact one edit from running server");
    assert.equal(edits[0].newText, "hello");
    assert.equal(edits[0].range.start.line, 0);
    assert.equal(edits[0].range.end.character, 5);
    await ext.deactivate();
  });
});

// ---------------------------------------------------------------------------
// 5. Startup exit-detection TOCTOU closed
// ---------------------------------------------------------------------------

test("ide-004 slice: exit occurring during once('exit') registration (no event emitted) fails startup closed", async () => {
  await withSilencedConsole(async () => {
    for (const behavior of [
      { exitOnListenerAttach: true, startExitCode: 9 },
      { exitOnListenerAttach: true, exitSignalOnListenerAttach: true, startSignalCode: "SIGKILL" },
      { withServerProcess: true, startExitCode: 3 },
      { withServerProcess: true, runningStateValue: 1 },
      { withServerProcess: true, runningStateValue: 3 },
    ]) {
      reset();
      vscode.__setConfig({ ...BASE_CONFIG });
      vscode.__setClientBehavior({ withServerProcess: true, ...behavior });
      await ext.activate(vscode.__makeContext());
      assert.equal(vscode.__state().createdClients.length, 1);
      const client = vscode.__state().createdClients[0];
      assert.equal(client.disposeCount, 1, "dead/stopped server must be disposed");
      assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");

      const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["x"] });
      const event = vscode.__makeSaveEvent(doc);
      vscode.__fireWillSave(event);
      assert.equal(event.waitUntilPromise, undefined, "dead server must never receive formatting requests");
    }
  });
});

// ---------------------------------------------------------------------------
// 6. Hard line-count caps before any iteration/allocation
// ---------------------------------------------------------------------------

test("ide-004 slice: oversized/hostile lineCount rejects with zero line or array-element reads", async () => {
  for (const lineCount of [MAX_DOCUMENT_LINES + 1, Number.MAX_SAFE_INTEGER, 2 ** 40, NaN, Infinity, -1, 1.5]) {
    let indexReads = 0;
    const makeSpyArray = (len) =>
      new Proxy(new Array(Math.min(len, 16)), {
        get(target, prop, receiver) {
          if (typeof prop === "string" && /^\d+$/.test(prop)) indexReads += 1;
          return Reflect.get(target, prop, receiver);
        },
      });
    const lengths = makeSpyArray(16);
    assert.equal(
      validateDocumentBounds({ lineCount, lineLengths: lengths, lineTexts: lengths }),
      false,
      `lineCount ${lineCount} must be rejected`,
    );
    assert.equal(indexReads, 0, `no indexed entries may be read for lineCount ${lineCount}`);
  }

  await withSilencedConsole(async () => {
    reset();
    vscode.__setConfig({ ...BASE_CONFIG });
    await ext.activate(vscode.__makeContext());
    const client = vscode.__state().createdClients[0];
    client.nextFormatResult = [
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: "x" },
    ];
    let lineAtCalls = 0;
    const hostileDoc = {
      uri: { toString: () => "file:///hostile.rbl" },
      languageId: "redblue",
      version: 1,
      isClosed: false,
      get lineCount() {
        return MAX_DOCUMENT_LINES + 500;
      },
      lineAt() {
        lineAtCalls += 1;
        throw new Error("lineAt must never be called for oversized lineCount");
      },
    };
    const event = vscode.__makeSaveEvent(hostileDoc);
    vscode.__fireWillSave(event);
    const result = await event.waitUntilPromise;
    assert.deepEqual(result, []);
    assert.equal(lineAtCalls, 0, "extension must not call lineAt for an over-cap lineCount");
    await ext.deactivate();
  });
});

// ---------------------------------------------------------------------------
// 7. Response size caps enforced at transport before body/JSON.parse
// ---------------------------------------------------------------------------

test("ide-004 slice: oversized Content-Length frame is rejected from header alone before body arrives", () => {
  const { stream, errors, messages } = makeReader(1024);
  // Only the header is sent — a post-deserialization cap would never fire here.
  stream.write(`Content-Length: 1025\r\n\r\n`);
  assert.equal(errors.length, 1, "frame cap error must fire from header alone");
  assert.equal(messages.length, 0, "oversized frame must never be delivered");
  assert.equal(stream.destroyed, true, "transport stream must be destroyed synchronously to stop the hostile sender");
});

test("ide-004 slice: exact frame-size boundary parses and cap+1 is rejected pre-body", () => {
  const exactBody = JSON.stringify({ v: "x".repeat(1000) });
  const exactBytes = Buffer.byteLength(exactBody, "utf8");
  const exact = makeReader(exactBytes);
  exact.stream.write(`Content-Length: ${exactBytes}\r\n\r\n${exactBody}`);
  assert.equal(exact.errors.length, 0);
  assert.deepEqual(exact.messages, [{ v: "x".repeat(1000) }]);
  exact.reader.dispose();

  const over = makeReader(exactBytes);
  over.stream.write(`Content-Length: ${exactBytes + 1}\r\n\r\n`);
  assert.equal(over.errors.length, 1);
  assert.equal(over.messages.length, 0);
});

test("ide-004 slice: client transport reader is replaced by BoundedStreamMessageReader or startup fails closed", async () => {
  await withSilencedConsole(async () => {
    reset();
    vscode.__setConfig({ ...BASE_CONFIG });
    await ext.activate(vscode.__makeContext());
    const client = vscode.__state().createdClients[0];
    assert.ok(client._lastTransports, "client must create message transports during start");
    assert.ok(
      client._lastTransports.reader instanceof BoundedStreamMessageReader,
      "client reader must be the bounded frame-size-limited reader",
    );
    assert.equal(client._originalReaderDisposeCount, 1, "unbounded original reader must be disposed once");
    await ext.deactivate();

    // Hosts that cannot enforce a transport cap must fail closed, never run unbounded.
    reset();
    vscode.__setConfig({ ...BASE_CONFIG });
    vscode.__setClientBehavior({ noTransportPlumbing: true });
    await ext.activate(vscode.__makeContext());
    assert.equal(vscode.__state().createdClients.length, 1);
    assert.equal(vscode.__state().createdClients[0].disposeCount, 1);
    assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");
  });
});

// ---------------------------------------------------------------------------
// New hardening: strict UTF-8 decoding (fatal) rejects mojibake/overlong/CESU-8
// ---------------------------------------------------------------------------

test("ide-004 hardening: BoundedStreamMessageReader rejects invalid/overlong/CESU-8 UTF-8 bodies", () => {
  const makeFrameFromBytes = (bodyBytes) =>
    Buffer.concat([
      Buffer.from(`Content-Length: ${bodyBytes.length}\r\n\r\n`, "ascii"),
      bodyBytes,
    ]);

  const invalidBodies = [
    // Overlong 2-byte encoding of '/' (0xC0 0xAF): classic path traversal filter bypass.
    Buffer.concat([Buffer.from('{"p":"'), Buffer.from([0xc0, 0xaf]), Buffer.from('"}')]),
    // CESU-8 surrogate pair halves for U+1F600 instead of well-formed 4-byte UTF-8.
    Buffer.concat([Buffer.from('{"p":"'), Buffer.from([0xed, 0xa0, 0xbd, 0xed, 0xb8, 0x80]), Buffer.from('"}')]),
    // Overlong encoding of NUL (0xC0 0x80): C-string truncation attacks.
    Buffer.concat([Buffer.from('{"p":"'), Buffer.from([0xc0, 0x80]), Buffer.from('"}')]),
    // Lone continuation byte inside string.
    Buffer.concat([Buffer.from('{"p":"'), Buffer.from([0x80]), Buffer.from('"}')]),
    // Truncated 3-byte sequence inside string.
    Buffer.concat([Buffer.from('{"p":"'), Buffer.from([0xe4, 0xb8]), Buffer.from('"}')]),
  ];

  for (const bodyBytes of invalidBodies) {
    const { stream, errors, messages } = makeReader(1024);
    stream.write(makeFrameFromBytes(bodyBytes));
    assert.equal(messages.length, 0, `invalid UTF-8 must never reach JSON.parse delivery: ${bodyBytes.toString("hex")}`);
    assert.equal(errors.length, 1, "invalid UTF-8 must surface via onError");
  }

  // Well-formed multi-byte UTF-8 (2-, 3-, and 4-byte sequences) still decodes losslessly.
  const validObj = { text: "é 中 😀", n: 1 };
  const validFrame = makeFrameFromBytes(Buffer.from(JSON.stringify(validObj), "utf8"));
  const ok = makeReader(1024);
  ok.stream.write(validFrame);
  assert.equal(ok.errors.length, 0);
  assert.deepEqual(ok.messages, [validObj]);
});

// ---------------------------------------------------------------------------
// New hardening: Content-Type duplicate / non-UTF-8 charset rejection
// ---------------------------------------------------------------------------

test("ide-004 hardening: Content-Type duplicate and non-UTF-8 charset headers fail closed", () => {
  const rejectedHeaders = [
    "Content-Type: application/vscode-jsonrpc; charset=utf-16",
    "Content-Type: application/vscode-jsonrpc; charset=iso-8859-1",
    "Content-Type: application/vscode-jsonrpc; charset=latin1",
    "Content-Type: application/vscode-jsonrpc; charset=ascii",
    "Content-Type: application/vscode-jsonrpc; charset=utf-8; charset=utf-8",
    "Content-Type: application/vscode-jsonrpc; charset=\"utf-16",
    "Content-Type: application/vscode-jsonrpc; charset",
    "Content-Type: application/vscode-jsonrpc\r\nContent-Type: application/vscode-jsonrpc; charset=utf-8",
  ];
  for (const header of rejectedHeaders) {
    const { stream, errors, messages } = makeReader(1024);
    stream.write(`${header}\r\nContent-Length: 2\r\n\r\n{}`);
    assert.equal(errors.length, 1, `expected header rejection for ${header}`);
    assert.equal(messages.length, 0);
  }

  const acceptedHeaders = [
    "Content-Type: application/vscode-jsonrpc",
    "Content-Type: application/vscode-jsonrpc; charset=utf-8",
    "Content-Type: application/vscode-jsonrpc; charset=UTF-8",
    "Content-Type: application/vscode-jsonrpc; charset=\"utf-8\"",
    "Content-Type: application/vscode-jsonrpc; charset=utf8",
  ];
  for (const header of acceptedHeaders) {
    const { stream, errors, messages } = makeReader(1024);
    stream.write(`${header}\r\nContent-Length: 2\r\n\r\n{}`);
    assert.equal(errors.length, 0, `expected header acceptance for ${header}`);
    assert.deepEqual(messages, [{}]);
  }
});

// ---------------------------------------------------------------------------
// Formatting concurrency counter: strict cap and full recovery after timeout
// ---------------------------------------------------------------------------

test("ide-004 slice: concurrent formatting cap is enforced and counter recovers after timeouts", async () => {
  await withSilencedConsole(async () => {
    reset();
    vscode.__setConfig({ ...BASE_CONFIG, "formatTimeoutMs": 40 });
    await ext.activate(vscode.__makeContext());
    const client = vscode.__state().createdClients[0];

    let startedRequests = 0;
    client.nextFormatResult = () => {
      startedRequests += 1;
      return new Promise(() => {}); // hang until timeout
    };

    const pendingEvents = [];
    for (let i = 0; i < 12; i += 1) {
      const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["a"] });
      const event = vscode.__makeSaveEvent(doc);
      pendingEvents.push(event);
      vscode.__fireWillSave(event);
    }
    // Admission/drop decisions are synchronous (8 dropped, 4 admitted).
    const dropped = pendingEvents.filter((e) => e.waitUntilPromise === undefined);
    const admitted = pendingEvents.filter((e) => e.waitUntilPromise !== undefined);
    assert.equal(dropped.length, 8);
    assert.equal(admitted.length, 4);
    for (const e of dropped) assert.equal(e.waitUntilPromise, undefined);
    // Let the admitted sendRequest microtasks dispatch to the client.
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(startedRequests, 4, "in-flight formatting requests must be hard-capped at 4");

    const timedOutResults = await Promise.all(admitted.map((e) => e.waitUntilPromise));
    for (const r of timedOutResults) assert.deepEqual(r, [], "timed-out formatting must return strict []");

    // After timeouts settle, the counter is released: new formatting works again
    // and produces real, validated edits (not a permanent throttle or no-op).
    await new Promise((resolve) => setTimeout(resolve, 10));
    client.nextFormatResult = [
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: "Z" },
    ];
    const doc = vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["a"] });
    const event = vscode.__makeSaveEvent(doc);
    vscode.__fireWillSave(event);
    assert.notEqual(event.waitUntilPromise, undefined, "capacity must recover after timeouts");
    const edits = await event.waitUntilPromise;
    assert.ok(Array.isArray(edits));
    assert.equal(edits.length, 1);
    assert.equal(edits[0].newText, "Z");
    await ext.deactivate();
  });
});

// ---------------------------------------------------------------------------
// Manifest / source consistency (redblue.restartServer command contribution)
// ---------------------------------------------------------------------------

test("ide-004 manifest: package.json declares registered restart command and machine scopes, BOM-free LF", () => {
  const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
  assert.equal(raw.charCodeAt(0) === 0xfeff, false, "package.json must not contain a UTF-8 BOM");
  assert.equal(raw.includes("\r\n"), false, "package.json must use LF line endings");
  const pkg = JSON.parse(raw);
  const commands = pkg.contributes?.commands ?? [];
  assert.ok(
    commands.some((c) => c.command === "redblue.restartServer" && typeof c.title === "string" && c.title.length > 0),
    "redblue.restartServer must be declared in contributes.commands",
  );
  for (const key of ["redblue.server.path", "redblue.server.args", "redblue.server.startTimeoutMs", "redblue.server.stopTimeoutMs"]) {
    assert.equal(pkg.contributes.configuration.properties[key]?.scope, "machine", `${key} must be machine-scoped`);
  }
});
