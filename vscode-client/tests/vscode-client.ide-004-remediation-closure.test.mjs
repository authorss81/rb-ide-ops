import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { register } from "node:module";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const logic = await import("../src/logic.ts");

const {
  MAX_DOCUMENT_LINES,
  MAX_SERVER_ARGS,
  MAX_LSP_RESPONSE_BYTES,
  MAX_LSP_MESSAGE_HEADER_BYTES,
  assertMachineScopedConfig,
  validateLspTextEdits,
  validateServerConfig,
} = logic;

const BASE_CONFIG = {
  "server.path": "rb",
  "server.args": ["lsp"],
  "server.startTimeoutMs": 500,
  "server.stopTimeoutMs": 20,
  "formatOnSave": true,
  "formatTimeoutMs": 100,
};

const ONE_EDIT = [
  {
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
    newText: "OK",
  },
];

function reset(configOverrides = {}, behavior = {}) {
  vscode.__reset();
  ext.__resetForTests();
  vscode.__setConfig({ ...BASE_CONFIG, ...configOverrides });
  if (Object.keys(behavior).length > 0) vscode.__setClientBehavior(behavior);
}

async function waitFor(condition, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// 1. Fail-closed machine-scoped configuration
// ---------------------------------------------------------------------------

test("remediation: machine-scope inspection rejects missing/throwing/malformed/thenable inspectors", () => {
  const key = "server.path";
  const badInspectors = [
    {},
    { inspect: "not-a-function" },
    { inspect: null },
    {
      inspect() {
        throw new Error("inspect exploded");
      },
    },
    { inspect: () => undefined },
    { inspect: () => null },
    { inspect: () => [] },
    { inspect: () => "workspaceValue" },
    { inspect: () => Promise.resolve({ key }) },
    { inspect: () => ({ then: (resolve) => resolve({ key }) }) },
  ];
  for (const config of badInspectors) {
    assert.throws(() => assertMachineScopedConfig(config, key), /machine scope only/);
  }
});

test("remediation: machine-scope inspection rejects inherited, non-enumerable, and accessor workspace fields", () => {
  const key = "server.args";
  const records = [];
  // Inherited non-enumerable workspaceValue on a prototype.
  const proto = {};
  Object.defineProperty(proto, "workspaceValue", { value: ["evil"], enumerable: false });
  records.push(Object.create(proto));

  // Non-enumerable own workspaceFolderValue.
  const nonEnum = { key };
  Object.defineProperty(nonEnum, "workspaceFolderValue", { value: ["evil"], enumerable: false });
  records.push(nonEnum);

  // Exotic workspace scope name and casing.
  records.push({ workspaceLanguageValue: ["evil"] });
  records.push({ WORKSPACE_FOLDER_LANGUAGE_VALUE: "evil" });
  records.push({ workspaceFutureScope: 0 });

  // Accessor scope returning undefined must still fail closed (TOCTOU risk).
  records.push({
    get workspaceValue() {
      return undefined;
    },
  });

  // Revoked proxy inspector record.
  const { proxy, revoke } = Proxy.revocable({ key }, {});
  revoke();
  records.push(proxy);

  for (const record of records) {
    assert.throws(
      () => assertMachineScopedConfig({ inspect: () => record }, key),
      /machine scope only/,
    );
  }
});

test("remediation: extension never spawns a server when config.inspect is missing or throws", async () => {
  const originalGetConfiguration = vscode.workspace.getConfiguration;
  try {
    for (const mode of ["missing", "throws"]) {
      reset();
      vscode.workspace.getConfiguration = () => ({
        get(key, def) {
          return key === "server.path" ? "rb" : def;
        },
        ...(mode === "missing"
          ? {}
          : {
              inspect() {
                throw new Error("hostile inspect");
              },
            }),
      });
      await ext.activate(vscode.__makeContext());
      assert.equal(vscode.__state().createdClients.length, 0, `${mode} inspect must block spawn`);
      assert.equal(vscode.__state().startCalls, 0);
      assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");
      await ext.deactivate();
    }
  } finally {
    vscode.workspace.getConfiguration = originalGetConfiguration;
  }
});

// ---------------------------------------------------------------------------
// 2. server.args iterator / cap bypass
// ---------------------------------------------------------------------------

test("remediation: server.args never touches custom Symbol.iterator and returns a dense plain array", () => {
  let iteratorCalls = 0;
  const hostileArgs = ["lsp", "--stdio"];
  Object.defineProperty(hostileArgs, Symbol.iterator, {
    configurable: true,
    value() {
      return {
        next() {
          iteratorCalls += 1;
          if (iteratorCalls > 1000) return { done: true };
          return { value: "injected-arg", done: false };
        },
      };
    },
  });
  // Even a throwing Symbol.iterator getter cannot break indexed validation.
  const throwingIterArgs = ["lsp"];
  Object.defineProperty(throwingIterArgs, Symbol.iterator, {
    configurable: true,
    get() {
      throw new Error("iterator trap");
    },
  });

  const validated = validateServerConfig("rb", hostileArgs, 100, 100);
  assert.equal(iteratorCalls, 0, "custom iterator must never be invoked");
  assert.deepEqual(validated.args, ["lsp", "--stdio"]);
  assert.notEqual(validated.args, hostileArgs);
  assert.equal(Object.getPrototypeOf(validated.args), Array.prototype);
  assert.equal(validated.args[Symbol.iterator], Array.prototype[Symbol.iterator]);

  const validatedThrowing = validateServerConfig("rb", throwingIterArgs, 100, 100);
  assert.deepEqual(validatedThrowing.args, ["lsp"]);
});

test("remediation: server.args enforces exact MAX_SERVER_ARGS boundary without iterating oversized arrays", () => {
  const atCap = Array.from({ length: MAX_SERVER_ARGS }, (_, i) => `arg${i}`);
  let capIterated = 0;
  atCap[Symbol.iterator] = function* () {
    capIterated += 1;
    yield* [];
  };
  const ok = validateServerConfig("rb", atCap, 100, 100);
  assert.equal(ok.args.length, MAX_SERVER_ARGS);
  assert.equal(capIterated, 0);

  const overCap = Array.from({ length: MAX_SERVER_ARGS + 1 }, (_, i) => `arg${i}`);
  let overIterated = 0;
  overCap[Symbol.iterator] = function* () {
    overIterated += 1;
    yield* overCap;
  };
  assert.throws(() => validateServerConfig("rb", overCap, 100, 100), /server\.args/);
  assert.equal(overIterated, 0);

  // Proxy array whose length getter reports above cap must be rejected before indexing entries.
  let entryReads = 0;
  const target = ["a"];
  const proxyArgs = new Proxy(target, {
    get(t, prop, receiver) {
      if (prop === "length") return MAX_SERVER_ARGS + 1;
      if (typeof prop === "string" && /^\d+$/.test(prop)) entryReads += 1;
      return Reflect.get(t, prop, receiver);
    },
  });
  assert.throws(() => validateServerConfig("rb", proxyArgs, 100, 100), /server\.args/);
  assert.equal(entryReads, 0);
});

// ---------------------------------------------------------------------------
// 3. Cancellable bounded shutdown + SIGKILL escalation + multi-error hardening
// ---------------------------------------------------------------------------

function createMultiErrorChild({ exposePersistentOn = true, exitDelayAfterSigkillMs = 30 } = {}) {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(50);
  const timers = new Set();
  const schedule = (fn, ms) => {
    const t = setTimeout(() => {
      timers.delete(t);
      fn();
    }, ms);
    timers.add(t);
    return t;
  };
  const ref = {
    exitCode: null,
    signalCode: null,
    signals: [],
    once(event, cb) {
      emitter.once(event, cb);
    },
    removeListener(event, cb) {
      emitter.removeListener(event, cb);
    },
    kill(signal = "SIGTERM") {
      this.signals.push(signal);
      // Emit TWO asynchronous errors per kill attempt (e.g. failing signal
      // delivery + pipe error), both before SIGKILL and during post-SIGKILL wait.
      schedule(() => {
        if (this.exitCode === null && this.signalCode === null) {
          this.emitOrRethrow("error", new Error(`${signal} async error #1`));
        }
      }, 5);
      schedule(() => {
        if (this.exitCode === null && this.signalCode === null) {
          this.emitOrRethrow("error", new Error(`${signal} async error #2`));
        }
      }, 25);
      if (signal !== "SIGKILL") return true; // Ignores SIGTERM completely.
      schedule(() => {
        this.signalCode = "SIGKILL";
        for (const t of timers) clearTimeout(t);
        timers.clear();
        emitter.emit("exit", null, "SIGKILL");
      }, exitDelayAfterSigkillMs);
      return true;
    },
  };
  ref.emitOrRethrow = (event, err) => emitter.emit(event, err);
  if (exposePersistentOn) {
    ref.on = (event, cb) => emitter.on(event, cb);
  }
  return { ref, emitter, cleanup: () => { for (const t of timers) clearTimeout(t); timers.clear(); } };
}

for (const mode of ["persistent-on", "once-only"]) {
  test(`remediation: teardown survives repeated async child 'error' events (${mode}) without leaks or uncaught errors`, async () => {
    const uncaught = [];
    const onUncaught = (err) => {
      uncaught.push(err);
    };
    process.on("uncaughtException", onUncaught);
    const { ref, emitter, cleanup } = createMultiErrorChild({
      exposePersistentOn: mode === "persistent-on",
    });
    try {
      reset({ "server.stopTimeoutMs": 30000 }, {
        withServerProcess: true,
        externalServerProcess: ref,
        hangStop: true,
      });
      const context = vscode.__makeContext();
      await ext.activate(context);
      const client = vscode.__state().createdClients[0];
      assert.ok(client, "running client must exist");
      assert.equal(client.startCount, 1);
      assert.equal(ext.__lifecycleSnapshotForTests()?.state, "running");

      // Server is live and formats before teardown.
      client.nextFormatResult = ONE_EDIT;
      const before = vscode.__makeSaveEvent(vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }));
      vscode.__fireWillSave(before);
      const beforeEdits = await before.waitUntilPromise;
      assert.ok(Array.isArray(beforeEdits));
      assert.equal(beforeEdits.length, 1);
      assert.equal(beforeEdits[0].newText, "OK");

      const started = Date.now();
      await ext.deactivate();
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 1500, `deactivate must be bounded (${elapsed}ms)`);
      assert.equal(client.stopCount, 1);
      assert.equal(client.disposeCount, 1);
      assert.ok(ref.signals.includes("SIGTERM"), "SIGTERM attempted first");
      assert.ok(ref.signals.includes("SIGKILL"), "escalated to SIGKILL when SIGTERM ignored");
      assert.ok(ref.signals.indexOf("SIGTERM") < ref.signals.indexOf("SIGKILL"));
      assert.equal(ref.signalCode, "SIGKILL");

      // Allow any stray timers/microtasks to run and prove no late errors or listeners leak.
      await sleep(80);
      assert.deepEqual(uncaught, [], `no unhandled 'error' crashes allowed: ${uncaught.map((e) => e.message).join("; ")}`);
      assert.equal(emitter.listenerCount("error"), 0, "teardown error listener detached after settle");
      assert.equal(emitter.listenerCount("exit"), 0, "teardown exit listener detached after settle");
      assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");
    } finally {
      cleanup();
      process.removeListener("uncaughtException", onUncaught);
    }
  });
}

test("remediation: extension subscription disposal cancels a 30s hanging stop immediately without deactivate()", async () => {
  reset({ "server.stopTimeoutMs": 30000 }, {
    withServerProcess: true,
    hangStop: true,
    ignoreSigterm: true,
  });
  const context = vscode.__makeContext();
  await ext.activate(context);
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1);
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "running");

  // Find the extension's teardown disposable registered in subscriptions.
  const teardownDisposable = context.subscriptions[context.subscriptions.length - 1];
  assert.ok(teardownDisposable && typeof teardownDisposable.dispose === "function");
  const started = Date.now();
  teardownDisposable.dispose();

  await waitFor(() => client.disposeCount === 1, 1500, "disposed client after subscription disposal");
  await waitFor(() => client._serverProcess?.signalCode === "SIGKILL", 1500, "SIGKILL of SIGTERM-ignoring child");
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1500, `subscription disposal teardown must not wait out 30s stop (${elapsed}ms)`);
  assert.ok(client._serverProcess.signals.includes("SIGTERM"));
  assert.ok(client._serverProcess.signals.includes("SIGKILL"));
  assert.equal(vscode.__state().unhandledProcessErrors, 0);
});

// ---------------------------------------------------------------------------
// 4. Startup exit-detection TOCTOU (missed exit events between hooks)
// ---------------------------------------------------------------------------

test("remediation: exitCode set while attaching later close hook (exit event already missed) fails closed", async () => {
  reset({ "server.startTimeoutMs": 1000 }, {
    withServerProcess: true,
    mutateStateOnEventAttach: "close",
    mutateKind: "exitCode",
    mutateExitCodeValue: 0, // even a clean exit code 0 means the child is GONE
  });
  await ext.activate(vscode.__makeContext());
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped", "dead child must never be marked running");
  assert.notEqual(ext.__lifecycleSnapshotForTests()?.state, "running");
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.disposeCount, 1);
  assert.ok(client._serverProcess.exitCode !== null);

  const event = vscode.__makeSaveEvent(vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }));
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "dead server must not schedule formatting");
});

test("remediation: signalCode set during error hook registration (event never emitted) fails closed", async () => {
  reset({ "server.startTimeoutMs": 1000 }, {
    withServerProcess: true,
    mutateStateOnEventAttach: "error",
    mutateKind: "signalCode",
    mutateSignalValue: "SIGSEGV",
  });
  await ext.activate(vscode.__makeContext());
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.disposeCount, 1);
  assert.equal(client._serverProcess.signalCode, "SIGSEGV");
});

test("remediation: exit code 0 via exitOnListenerAttach (missed exit event) is treated as exited, not running", async () => {
  reset({ "server.startTimeoutMs": 1000 }, {
    withServerProcess: true,
    exitOnListenerAttach: true,
    startExitCode: 0,
  });
  await ext.activate(vscode.__makeContext());
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.disposeCount, 1);
});

// ---------------------------------------------------------------------------
// 5. Bounded document line-count before any iteration/allocation
// ---------------------------------------------------------------------------

test("remediation: validateLspTextEdits rejects oversized/malformed lineCount without touching line arrays", () => {
  let indexReads = 0;
  const makeArray = (n) =>
    new Proxy(new Array(n).fill(1), {
      get(target, prop, receiver) {
        if (typeof prop === "string" && /^\d+$/.test(prop)) indexReads += 1;
        return Reflect.get(target, prop, receiver);
      },
    });

  for (const lineCount of [MAX_DOCUMENT_LINES + 1, 1_000_000_000, Number.MAX_SAFE_INTEGER, -1, 1.5, NaN, Infinity, "5"]) {
    indexReads = 0;
    const result = validateLspTextEdits(ONE_EDIT, {
      lineCount,
      lineLengths: makeArray(10),
      lineTexts: ["a"],
    });
    assert.equal(result.rejected, true, `lineCount=${String(lineCount)} must be rejected`);
    assert.equal(indexReads, 0, `no lineLengths entries may be read for lineCount=${String(lineCount)}`);
  }

  // Oversized lineCount with lineTexts Proxy must also not read lineTexts entries.
  let textReads = 0;
  const textProxy = new Proxy(["x"], {
    get(t, prop, receiver) {
      if (prop !== "length" && typeof prop !== "symbol") textReads += 1;
      return Reflect.get(t, prop, receiver);
    },
  });
  const textResult = validateLspTextEdits(ONE_EDIT, {
    lineCount: MAX_DOCUMENT_LINES + 1,
    lineLengths: [1],
    lineTexts: textProxy,
  });
  assert.equal(textResult.rejected, true);
  assert.equal(textReads, 0);
});

test("remediation: extension harvest rejects hostile lineCount before calling document.lineAt", async () => {
  reset();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "running");

  for (const badCount of [MAX_DOCUMENT_LINES + 1, 1_000_000_000, 2 ** 32, Number.MAX_SAFE_INTEGER, -1, 1.5, NaN]) {
    let lineAtCalls = 0;
    const doc = {
      uri: { toString() { return "file:///hostile.rbl"; } },
      languageId: "redblue",
      version: 1,
      isClosed: false,
      get lineCount() { return badCount; },
      lineAt() { lineAtCalls += 1; return { text: "hi" }; },
    };
    client.nextFormatResult = ONE_EDIT;
    const event = vscode.__makeSaveEvent(doc);
    vscode.__fireWillSave(event);
    assert.ok(event.waitUntilPromise !== undefined, "save handler must provide a result promise");
    const edits = await event.waitUntilPromise;
    assert.ok(Array.isArray(edits), "edits result must be an array");
    assert.equal(edits.length, 0, `must return no edits for hostile lineCount=${String(badCount)}`);
    assert.equal(lineAtCalls, 0, `lineAt must never be called for lineCount=${String(badCount)}`);
  }
});

// ---------------------------------------------------------------------------
// 6. Transport/frame-size limiting BEFORE body materialization and JSON.parse
// ---------------------------------------------------------------------------

test("remediation: bounded transport rejects oversized Content-Length from header alone before body/JSON.parse", async () => {
  reset();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const reader = client._lastTransports?.reader;
  assert.ok(reader instanceof logic.BoundedStreamMessageReader, "client transport reader must be frame-bounded");
  const stdout = client._serverProcess.stdout;
  assert.ok(stdout && typeof stdout.write === "function");

  const errors = [];
  const messages = [];
  reader.onError((err) => errors.push(err));
  reader.listen((msg) => messages.push(msg));

  let jsonParseCalls = 0;
  const originalParse = JSON.parse;
  JSON.parse = function (...args) {
    jsonParseCalls += 1;
    return Reflect.apply(originalParse, JSON, args);
  };
  let headerOnlyBytes = 0;
  try {
    // Header declaring a body larger than MAX_LSP_RESPONSE_BYTES, with ZERO body bytes sent.
    const header = Buffer.from(`Content-Length: ${MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n`, "ascii");
    headerOnlyBytes = header.length;
    stdout.write(header);
  } finally {
    JSON.parse = originalParse;
  }

  assert.ok(headerOnlyBytes < 64, "only a tiny header was transmitted, no body");
  assert.equal(messages.length, 0, "oversized frame must never be delivered");
  assert.equal(errors.length, 1, "oversized Content-Length must surface an error");
  assert.match(errors[0].message, /exceeds/);
  assert.equal(jsonParseCalls, 0, "JSON.parse must never run for an oversized frame");
  assert.equal(reader.failed, true);
});

test("remediation: bounded transport delivers bounded frame then rejects oversized frame in same chunk pre-parse", async () => {
  reset();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const reader = client._lastTransports?.reader;
  const stdout = client._serverProcess.stdout;
  assert.ok(reader && stdout);

  const errors = [];
  const messages = [];
  reader.onError((err) => errors.push(err));
  reader.listen((msg) => messages.push(msg));

  const goodBody = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, result: null }), "utf8");
  const goodFrame = Buffer.concat([Buffer.from(`Content-Length: ${goodBody.length}\r\n\r\n`, "ascii"), goodBody]);
  const badHeader = Buffer.from(`Content-Length: ${MAX_LSP_RESPONSE_BYTES + 100}\r\n\r\n`, "ascii");

  let jsonParseCalls = 0;
  const originalParse = JSON.parse;
  JSON.parse = function (...args) {
    jsonParseCalls += 1;
    return Reflect.apply(originalParse, JSON, args);
  };
  try {
    stdout.write(Buffer.concat([goodFrame, badHeader]));
  } finally {
    JSON.parse = originalParse;
  }

  assert.deepEqual(messages, [{ jsonrpc: "2.0", id: 1, result: null }]);
  assert.equal(errors.length, 1);
  assert.equal(jsonParseCalls, 1, "only the small valid frame may reach JSON.parse");
});

test("remediation: bounded transport enforces header byte cap on unterminated header flood", async () => {
  reset();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const reader = client._lastTransports?.reader;
  const stdout = client._serverProcess.stdout;
  assert.ok(reader && stdout);

  const errors = [];
  const messages = [];
  reader.onError((err) => errors.push(err));
  reader.listen((msg) => messages.push(msg));

  // Stream tiny slices of an unterminated header beyond MAX_LSP_MESSAGE_HEADER_BYTES.
  const slice = "X-Pad: aaaaaaaaaaaaaaaaaaaa\r\n";
  const rounds = Math.ceil((MAX_LSP_MESSAGE_HEADER_BYTES + 1024) / slice.length);
  for (let i = 0; i < rounds && errors.length === 0; i += 1) {
    stdout.write(slice);
  }

  assert.equal(messages.length, 0);
  assert.equal(errors.length, 1, "header flood must fail closed once header cap is crossed");
  assert.match(errors[0].message, /header exceeds limit/);
});

// ---------------------------------------------------------------------------
// 7. Strong running-server hanging-stop assertions (no tautological assertions)
// ---------------------------------------------------------------------------

test("remediation: deactivate during a hanging manual restart with 30s stop timeout cancels stop immediately", async () => {
  reset({ "server.stopTimeoutMs": 30000 }, {
    withServerProcess: true,
    hangStop: true,
    ignoreSigterm: true,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1);
  assert.equal(client.stopCount, 0);

  const started = Date.now();
  const restartPromise = vscode.__runCommand("redblue.restartServer");
  // Give restart's queued operation a microtask turn to enter stopServer.
  await sleep(10);
  assert.equal(client.stopCount, 1, "manual restart must have entered client.stop() before deactivate");
  const deactivatePromise = ext.deactivate();
  await Promise.all([restartPromise, deactivatePromise]);
  const elapsed = Date.now() - started;

  assert.ok(elapsed < 1500, `deactivate must cancel a hanging manual-restart stop immediately (${elapsed}ms)`);
  assert.equal(client.disposeCount, 1);
  assert.ok(client._serverProcess.signals.includes("SIGKILL"), "SIGKILL must be escalated on cancelled hung stop");
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");
});

test("remediation: running server hanging-stop on restart escalates to SIGKILL, disposes child, and starts clean replacement", async () => {
  reset({ "server.stopTimeoutMs": 30 }, {
    withServerProcess: true,
    hangStop: true,
    ignoreSigterm: true,
  });
  await ext.activate(vscode.__makeContext());
  const firstClient = vscode.__state().createdClients[0];
  assert.ok(firstClient);
  assert.equal(firstClient.startCount, 1);
  assert.equal(firstClient.stopCount, 0);
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "running");

  // Exact formatting proof before restart (must fail on no-op/regression).
  firstClient.nextFormatResult = ONE_EDIT;
  const before = vscode.__makeSaveEvent(vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }));
  vscode.__fireWillSave(before);
  const beforeEdits = await before.waitUntilPromise;
  assert.ok(Array.isArray(beforeEdits), "edits must be an array, never undefined");
  assert.equal(beforeEdits.length, 1);
  assert.equal(beforeEdits[0].newText, "OK");
  assert.equal(beforeEdits[0].range.start.line, 0);
  assert.equal(beforeEdits[0].range.start.character, 0);
  assert.equal(beforeEdits[0].range.end.line, 0);
  assert.equal(beforeEdits[0].range.end.character, 2);

  const started = Date.now();
  await vscode.__runCommand("redblue.restartServer");
  const elapsed = Date.now() - started;

  assert.ok(elapsed < 2000, `hanging stop during restart must not block for 30s (took ${elapsed}ms)`);
  assert.equal(firstClient.stopCount, 1);
  assert.equal(firstClient.disposeCount, 1);
  assert.ok(firstClient._serverProcess.signals.includes("SIGTERM"));
  assert.ok(firstClient._serverProcess.signals.includes("SIGKILL"));
  assert.ok(firstClient._serverProcess.signals.indexOf("SIGTERM") < firstClient._serverProcess.signals.indexOf("SIGKILL"));
  assert.equal(firstClient._serverProcess.signalCode, "SIGKILL");
  assert.equal(vscode.__state().createdClients.length, 2, "replacement client must be created");

  const secondClient = vscode.__state().createdClients[1];
  assert.notEqual(secondClient, firstClient);
  assert.equal(secondClient.startCount, 1);
  assert.equal(secondClient._serverProcess.killed, false, "replacement server child must still be alive");
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "running");

  await ext.deactivate();
});
