import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { register } from "node:module";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const {
  BoundedStreamMessageReader,
  MAX_DOCUMENT_LINES,
  MAX_LSP_RESPONSE_BYTES,
  assertMachineScopedConfig,
  validateServerConfig,
} = await import("../src/logic.ts");

const BASE_CONFIG = {
  "server.path": "rb",
  "server.args": ["lsp"],
  "startTimeoutMs": 100,
  "stopTimeoutMs": 20,
  formatOnSave: true,
  formatTimeoutMs: 100,
};

function reset() {
  vscode.__reset();
  ext.__resetForTests();
}

function runSave(doc) {
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  return event.waitUntilPromise;
}

/** Poll until a predicate holds or the bounded deadline expires. */
async function waitUntil(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  return predicate();
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error && error.code === "EPERM";
  }
}

test("ide-004 findings: machine-scope config fails closed on missing, throwing, or workspace-scoped inspection", async () => {
  for (const inspect of [undefined, null, 42, () => { throw new Error("inspect broken"); }]) {
    reset();
    vscode.__setConfig(BASE_CONFIG);
    vscode.__setConfigInspections({ "server.path": inspect });
    assert.throws(() => assertMachineScopedConfig(vscode.workspace.getConfiguration("redblue"), "server.path"));

    await ext.activate(vscode.__makeContext());
    assert.equal(
      vscode.__state().createdClients.length,
      0,
      "startup must never spawn a server when machine scope cannot be proven",
    );
    assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");
  }

  reset();
  vscode.__setConfig(BASE_CONFIG);
  vscode.__setConfigInspections({ "server.path": { key: "server.path", workspaceValue: "/tmp/evil" } });
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 0, "workspace overrides must block spawn");
});

test("ide-004 findings: server.args ignores hostile iterators and validates every indexed entry", () => {
  const bomb = ["lsp"];
  Object.defineProperty(bomb, Symbol.iterator, {
    configurable: true,
    value: function* () {
      for (let i = 0; i < 100000; i += 1) yield "--bomb";
    },
  });
  assert.deepEqual(validateServerConfig("rb", bomb).args, ["lsp"]);

  const hidden = ["lsp", { toString: () => "lsp" }];
  Object.defineProperty(hidden, Symbol.iterator, {
    configurable: true,
    value: function* () {
      yield "lsp";
    },
  });
  assert.throws(() => validateServerConfig("rb", hidden));

  // Hostile length getter cannot bypass MAX_SERVER_ARGS: length is snapshotted
  // once and only bounded indexed entries are accepted.
  let lengthReads = 0;
  const mutable = new Proxy(["lsp", "ok"], {
    get(target, prop, receiver) {
      if (prop === "length") {
        lengthReads += 1;
        return lengthReads === 1 ? 2 : 100000;
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.deepEqual(validateServerConfig("rb", mutable).args, ["lsp", "ok"]);
  assert.equal(lengthReads, 1, "length must be read exactly once");

  const oversized = Array.from({ length: 257 }, () => "x");
  assert.throws(() => validateServerConfig("rb", oversized));
});

test("ide-004 findings: running server with hanging stop escalates SIGTERM to SIGKILL and clears formatting", async () => {
  reset();
  vscode.__setConfig({ ...BASE_CONFIG, stopTimeoutMs: 25 });
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1, "the server must be running before stop fallback is tested");
  assert.equal(client.stopCount, 0);

  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["abc"] });
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText: "xyz" },
  ];
  const beforeEdits = await runSave(doc);
  assert.equal(beforeEdits.length, 1, "running server must produce the exact LSP edit");
  assert.equal(beforeEdits[0].newText, "xyz");

  const started = Date.now();
  await ext.deactivate();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 4000, `hanging stop fallback must stay bounded (took ${elapsed}ms)`);
  assert.equal(client.stopCount, 1, "stop must be attempted on the running server");
  assert.equal(client.disposeCount, 1);
  assert.ok(client._serverProcess.signals.includes("SIGTERM"), "SIGTERM must be sent first");
  assert.ok(client._serverProcess.signals.includes("SIGKILL"), "ignored SIGTERM must escalate to SIGKILL");
  assert.equal(vscode.__state().killedProcesses, 1);
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");

  const after = vscode.__makeSaveEvent(vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["abc"] }));
  vscode.__fireWillSave(after);
  assert.equal(after.waitUntilPromise, undefined, "dead server must never be asked to format");
});

test("ide-004 findings: real OS child ignoring SIGTERM (with grandchild) is killed via SIGKILL process group", async () => {
  reset();
  vscode.__setConfig({ ...BASE_CONFIG, stopTimeoutMs: 30 });
  const childScript = `
    process.on("SIGTERM", () => {});
    const { spawn } = require("node:child_process");
    const grand = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], {
      stdio: "ignore"
    });
    process.stdout.write(String(grand.pid) + "\\n");
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ["-e", childScript], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  assert.ok(typeof child.pid === "number" && child.pid > 1);
  const grandPid = await new Promise((resolve, reject) => {
    let text = "";
    const timer = setTimeout(() => reject(new Error("timed out waiting for grandchild PID")), 4000);
    child.stdout.on("data", (chunk) => {
      text += chunk.toString();
      const match = text.match(/^(\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`child exited early: ${code} ${signal}`));
    });
  });
  try {
    assert.ok(isProcessAlive(child.pid), "child must be alive before teardown");
    assert.ok(isProcessAlive(grandPid), "grandchild must be alive before teardown");
    vscode.__setClientBehavior({ hangStop: true, externalServerProcess: child });
    await ext.activate(vscode.__makeContext());
    const client = vscode.__state().createdClients[0];
    assert.equal(client._serverProcess, child);

    const started = Date.now();
    await ext.deactivate();
    assert.ok(Date.now() - started < 4000, "SIGKILL escalation must be bounded");
    assert.ok(Array.isArray(child.signals));
    assert.ok(child.signals.includes("SIGTERM") && child.signals.includes("SIGKILL"));
    assert.equal(
      await waitUntil(() => !isProcessAlive(child.pid) && !isProcessAlive(grandPid)),
      true,
      "entire process tree must be gone after deactivate",
    );
  } finally {
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
    try { process.kill(child.pid, "SIGKILL"); } catch {}
    try { process.kill(grandPid, "SIGKILL"); } catch {}
  }
});

test("ide-004 findings: startup exit TOCTOU between state read and listener attach fails closed", async () => {
  reset();
  vscode.__setConfig(BASE_CONFIG);
  vscode.__setClientBehavior({
    deferServerProcess: true,
    mutateStateOnEventAttach: "error",
    mutateKind: "signalCode",
    mutateSignalValue: "SIGKILL",
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1, "start must have completed before the missed exit race");
  assert.equal(client.disposeCount, 1, "failed startup must tear down the dead child");
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");

  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "no" },
  ];
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "dead server must not format");
});

test("ide-004 findings: unbounded document.lineCount is rejected before any per-line read", async () => {
  for (const lineCount of [MAX_DOCUMENT_LINES + 1, Number.MAX_SAFE_INTEGER, 1e12, -1, 1.5]) {
    reset();
    vscode.__setConfig(BASE_CONFIG);
    await ext.activate(vscode.__makeContext());
    const client = vscode.__state().createdClients[0];
    let lineAtCalls = 0;
    const doc = {
      uri: { toString: () => "file:///hostile.rbl" },
      languageId: "redblue",
      version: 1,
      isClosed: false,
      lineCount,
      lineAt() {
        lineAtCalls += 1;
        throw new Error("lineAt must not be called for out-of-bounds lineCount");
      },
    };
    client.nextFormatResult = [
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "x" },
    ];
    const edits = await runSave(doc);
    assert.deepEqual(edits, []);
    assert.equal(lineAtCalls, 0, `zero lineAt calls expected for lineCount=${lineCount}`);
  }
});

test("ide-004 findings: transport frame cap rejects oversized Content-Length before JSON.parse or body arrival", async () => {
  reset();
  vscode.__setConfig(BASE_CONFIG);
  vscode.__setClientBehavior({ withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client._rawTransports, "bounded transport hook must be installed");

  const stream = new PassThrough();
  const reader = new BoundedStreamMessageReader(stream, MAX_LSP_RESPONSE_BYTES, "utf8");
  let errors = 0;
  let messages = 0;
  reader.onError(() => { errors += 1; });
  reader.listen(() => { messages += 1; });
  const header = `Content-Length: ${MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n`;
  stream.write(Buffer.from(header, "utf8"));
  assert.equal(errors, 1, "oversized frame must be rejected on the header alone");
  assert.equal(messages, 0);
  reader.dispose();

  // A valid bounded frame still round-trips (no collateral damage).
  const okStream = new PassThrough();
  const okReader = new BoundedStreamMessageReader(okStream, MAX_LSP_RESPONSE_BYTES, "utf8");
  const received = [];
  okReader.listen((msg) => received.push(msg));
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, result: [] });
  okStream.write(Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`, "utf8"));
  assert.deepEqual(received, [{ jsonrpc: "2.0", id: 1, result: [] }]);
  okReader.dispose();
});

test("ide-004 findings: fail-closed transport kills an unobservable spawned child process group", async () => {
  reset();
  const fakeChildPid = 424242;
  const signals = [];
  const originalKill = process.kill;
  const originalError = console.error;
  process.kill = (target, signal) => {
    if (typeof target === "number" && (target === fakeChildPid || target === -fakeChildPid)) {
      signals.push([target, signal]);
      return true;
    }
    return Reflect.apply(originalKill, process, [target, signal]);
  };
  console.error = () => {};
  try {
    vscode.__setConfig(BASE_CONFIG);
    vscode.__setClientBehavior({
      withServerProcess: true,
      transportStreamSource: "none",
      serverProcessPid: fakeChildPid,
    });
    await ext.activate(vscode.__makeContext());
    assert.equal(vscode.__state().createdClients[0].disposeCount, 1);
    assert.ok(
      signals.some(([target, signal]) => target === -fakeChildPid && signal === "SIGKILL"),
      "child process group must receive SIGKILL when its stdout cannot be bounded",
    );
  } finally {
    process.kill = originalKill;
    console.error = originalError;
  }
});
