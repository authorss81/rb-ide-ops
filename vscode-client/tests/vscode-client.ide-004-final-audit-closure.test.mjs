import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { register } from "node:module";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const {
  MAX_DOCUMENT_LINES,
  MAX_LSP_EDITS,
  MAX_LSP_RESPONSE_BYTES,
  MAX_LSP_TOTAL_NEW_TEXT_CHARS,
  MAX_SERVER_ARGS,
  isWithinFormattingResponseLimit,
  validateServerConfig,
} = await import("../src/logic.ts");

const BASE_CONFIG = {
  "server.path": "rb",
  "server.args": ["lsp"],
  "server.startTimeoutMs": 200,
  "server.stopTimeoutMs": 20,
  "formatOnSave": true,
  "formatTimeoutMs": 100,
};

function reset() {
  vscode.__reset();
  ext.__resetForTests();
}

function fireFormat(doc) {
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  return event.waitUntilPromise;
}

function makeObservedProcess(onExitAttach) {
  const proc = {
    exitCode: null,
    signalCode: null,
    killed: false,
    signals: [],
    stdout: new PassThrough(),
    kill(signal = "SIGTERM") {
      this.signals.push(signal);
      if (signal === "SIGKILL") {
        this.killed = true;
        this.signalCode = signal;
        vscode.__state().killedProcesses += 1;
      }
      return true;
    },
    once(event, cb) {
      if (event === "exit") onExitAttach?.(proc);
    },
    removeListener() {},
  };
  proc.stdout.on("error", () => {});
  return proc;
}

test("ide-004 final audit: client swapping _serverProcess during listener attachment fails closed", async () => {
  reset();
  vscode.__setConfig({ ...BASE_CONFIG });
  let originalProc;
  vscode.__setClientBehavior({
    externalServerProcess(target) {
      originalProc = makeObservedProcess(() => {
        // Simulate a hostile/restarting client exposing a different child
        // while exit hooks are being attached to the old one. The real child's
        // exit would never be observed through the hooks on originalProc.
        target._serverProcess = makeObservedProcess();
      });
      return originalProc;
    },
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client, "client must have been constructed");
  assert.equal(client.disposeCount, 1, "unobserved swapped child must never be marked running");
  assert.equal(ext.__lifecycleSnapshotForTests().state, "stopped");
  assert.ok(originalProc.signals.includes("SIGTERM"));
  assert.ok(originalProc.signals.includes("SIGKILL"), "original child must be forcibly torn down");
  assert.equal(
    fireFormat(vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] })),
    undefined,
    "fail-closed startup must not schedule formatting",
  );
});

test("ide-004 final audit: _serverProcess becoming unreadable during listener attachment fails closed", async () => {
  reset();
  vscode.__setConfig({ ...BASE_CONFIG });
  vscode.__setClientBehavior({
    externalServerProcess(target) {
      return makeObservedProcess(() => {
        Object.defineProperty(target, "_serverProcess", {
          configurable: true,
          get() {
            throw new Error("hostile process getter during attach");
          },
        });
      });
    },
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.disposeCount, 1);
  assert.equal(ext.__lifecycleSnapshotForTests().state, "stopped");
  assert.equal(
    fireFormat(vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] })),
    undefined,
  );
});

test("ide-004 final audit: running server with hanging stop and ignored SIGTERM resolves deactivate with SIGKILL", async () => {
  reset();
  vscode.__setConfig({ ...BASE_CONFIG });
  vscode.__setClientBehavior({
    hangStop: true,
    ignoreSigterm: true,
    withServerProcess: true,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1, "server must actually be running before stop fallback");
  assert.equal(client.stopCount, 0);
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" },
  ];
  const before = await fireFormat(vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }));
  assert.deepEqual(before.map((e) => e.newText), ["ok"], "running server must apply valid edits");

  const started = Date.now();
  await ext.deactivate();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1500, `hanging stop must be cancelled/bounded, took ${elapsed}ms`);
  assert.equal(client.startCount, 1, "must not be a start-validation failure path");
  assert.equal(client.stopCount, 1, "stop() must be attempted on the running server");
  assert.equal(client.disposeCount, 1);
  assert.deepEqual(
    client._serverProcess.signals,
    ["SIGTERM", "SIGKILL"],
    "SIGTERM must be attempted and escalated to SIGKILL when ignored",
  );
  assert.equal(client._serverProcess.signalCode, "SIGKILL");
  assert.equal(vscode.__state().killedProcesses, 1);
  assert.equal(
    fireFormat(vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hi"] })),
    undefined,
    "dead server must not format after shutdown",
  );
});

test("ide-004 final audit: detached process group receives SIGTERM then SIGKILL on deactivate", async () => {
  if (process.platform === "win32") return;
  reset();
  vscode.__setConfig({ ...BASE_CONFIG });
  const pid = 424249;
  vscode.__setClientBehavior({
    ignoreSigterm: true,
    neverExitOnKill: true,
    withServerProcess: true,
    serverProcessPid: pid,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  const groupSignals = [];
  const originalKill = process.kill;
  process.kill = function (target, signal) {
    if (target === -pid) {
      groupSignals.push(signal);
      return true;
    }
    return Reflect.apply(originalKill, this, [target, signal]);
  };
  try {
    await ext.deactivate();
  } finally {
    process.kill = originalKill;
  }
  assert.ok(groupSignals.includes("SIGTERM"), "process group must be signalled with SIGTERM first");
  assert.ok(groupSignals.includes("SIGKILL"), "process group must be force-killed after ignored SIGTERM");
  assert.deepEqual(client._serverProcess.signals, ["SIGTERM", "SIGKILL"]);
});

test("ide-004 final audit: hostile lineCount variants reject before any lineAt call", async () => {
  for (const lineCount of [MAX_DOCUMENT_LINES + 1, Number.MAX_SAFE_INTEGER, Infinity, NaN, -1, 1.5, "2"]) {
    reset();
    vscode.__setConfig({ ...BASE_CONFIG });
    await ext.activate(vscode.__makeContext());
    const client = vscode.__state().createdClients[0];
    client.nextFormatResult = [
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "x" },
    ];
    let lineAtCalls = 0;
    const doc = {
      uri: { toString() { return "file:///hostile.rbl"; } },
      languageId: "redblue",
      version: 1,
      isClosed: false,
      lineCount,
      lineAt() { lineAtCalls += 1; return { text: "x" }; },
    };
    const edits = await fireFormat(doc);
    assert.deepEqual(edits, [], `lineCount=${String(lineCount)} must be rejected`);
    assert.equal(lineAtCalls, 0, `lineCount=${String(lineCount)} must not iterate document lines`);
    await ext.deactivate();
  }
});

test("ide-004 final audit: bounded transport rejects oversized declared frame before allocating body", async () => {
  reset();
  vscode.__setConfig({ ...BASE_CONFIG });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  const transports = await client.createMessageTransports("utf8");
  const reader = transports.reader;
  const errors = [];
  const messages = [];
  reader.onError((error) => errors.push(error));
  reader.listen((message) => messages.push(message));

  // Declare an oversized frame but send zero body bytes: the header cap must
  // reject it immediately rather than buffering up to MAX_LSP_RESPONSE_BYTES.
  client._serverProcess.stdout.write(
    Buffer.from(`Content-Length: ${MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n`),
  );
  assert.deepEqual(messages, [], "oversized frame must never be parsed or delivered");
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /exceeds .* bytes/);

  await ext.deactivate();

  // An in-cap frame must still parse cleanly on a fresh bounded reader.
  reset();
  vscode.__setConfig({ ...BASE_CONFIG });
  await ext.activate(vscode.__makeContext());
  const okClient = vscode.__state().createdClients[0];
  const okTransports = await okClient.createMessageTransports("utf8");
  const okMessages = [];
  const okErrors = [];
  okTransports.reader.onError((error) => okErrors.push(error));
  okTransports.reader.listen((message) => okMessages.push(message));
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, result: [] }));
  okClient._serverProcess.stdout.write(
    Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]),
  );
  assert.deepEqual(okErrors, []);
  assert.deepEqual(okMessages, [{ jsonrpc: "2.0", id: 1, result: [] }]);
  await ext.deactivate();
});

test("ide-004 final audit: late child exposed after cancelled start is torn down with SIGKILL", async () => {
  reset();
  vscode.__setConfig({ ...BASE_CONFIG, "server.startTimeoutMs": 10 });
  vscode.__setClientBehavior({
    deferServerProcess: true,
    startDelayMs: 80,
    ignoreSigterm: true,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  await ext.deactivate();
  assert.equal(client.disposeCount, 1, "cancelled start must finalize its client");
  // Wait for the delayed start() to resolve and expose its freshly spawned child.
  await new Promise((resolve) => setTimeout(resolve, 150));
  const lateProc = client._serverProcess;
  assert.ok(lateProc, "delayed start must expose its late child");
  assert.ok(lateProc.signals.includes("SIGTERM"), "late child must receive SIGTERM");
  assert.ok(lateProc.signals.includes("SIGKILL"), "SIGTERM-ignoring late child must escalate to SIGKILL");
  assert.equal(lateProc.signalCode, "SIGKILL");
  assert.equal(
    fireFormat(vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] })),
    undefined,
  );
});

test("ide-004 final audit: args iterator cap bypass and response size caps are enforced strictly", () => {
  const forgedArgs = ["lsp"];
  Object.defineProperty(forgedArgs, Symbol.iterator, {
    configurable: true,
    value: function* () {
      for (let i = 0; i < MAX_SERVER_ARGS + 10; i += 1) yield "arg";
    },
  });
  assert.deepEqual(validateServerConfig("rb", forgedArgs).args, ["lsp"], "custom iterator must not bypass length cap");
  assert.throws(() => validateServerConfig("rb", Array.from({ length: MAX_SERVER_ARGS + 1 }, () => "x")));

  const edit = {
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
    newText: "a".repeat(Math.floor(MAX_LSP_TOTAL_NEW_TEXT_CHARS / MAX_LSP_EDITS)),
  };
  assert.equal(isWithinFormattingResponseLimit(Array.from({ length: MAX_LSP_EDITS }, () => edit)), true);
  assert.equal(
    isWithinFormattingResponseLimit(Array.from({ length: MAX_LSP_EDITS + 1 }, () => edit)),
    false,
  );
  assert.equal(
    isWithinFormattingResponseLimit([
      { ...edit, newText: "a".repeat(MAX_LSP_TOTAL_NEW_TEXT_CHARS + 1) },
    ]),
    false,
  );
});
