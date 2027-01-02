import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { register } from "node:module";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const {
  MAX_SERVER_ARGS,
  MAX_DOCUMENT_LINES,
  MAX_DOCUMENT_LINE_LENGTH,
  MAX_LSP_RESPONSE_BYTES,
  MAX_LSP_MESSAGE_HEADER_BYTES,
  MAX_STRING_CHUNK_CHARS,
  BoundedStreamMessageReader,
  assertMachineScopedConfig,
  validateServerConfig,
  validateDocumentBounds,
  validateLspTextEdits,
} = await import("../src/logic.ts");

function reset() {
  vscode.__reset();
  ext.__resetForTests();
}

const BASE_CONFIG = {
  "server.path": "rb",
  "server.args": ["lsp"],
  "server.startTimeoutMs": 500,
  "server.stopTimeoutMs": 500,
  "formatOnSave": true,
  "formatTimeoutMs": 200,
};

const ONE_EDIT = [
  {
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
    newText: "ok",
  },
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(predicate, timeoutMs = 4000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(20);
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** True once a process is fully gone or is a reaped-awaiting zombie (terminated). */
function isPidTerminated(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = stat.lastIndexOf(")");
    const stateChar = closeParen >= 0 ? stat.slice(closeParen + 1).trim().split(/\s+/)[0] : "";
    if (stateChar === "Z" || stateChar === "X") return true;
    return false;
  } catch (error) {
    if (error && error.code === "ENOENT") return true;
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return Boolean(error && error.code === "ESRCH");
  }
}

function killGroupBestEffort(pid) {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 1) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {}
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
}

/**
 * Spawn a REAL detached OS child process (its own process-group leader) with an
 * optional grandchild in the same process group. Writes handshake files only
 * after signal handlers are installed so tests never race handler setup.
 */
function spawnRealServerProcess({ ignoreSigterm, withGrandchild, workDir, tag }) {
  const childReadyFile = path.join(workDir, `${tag}-child.ready`);
  const grandReadyFile = path.join(workDir, `${tag}-grand.ready`);
  const grandScript = `
    const fs = require("node:fs");
    ${ignoreSigterm ? 'process.on("SIGTERM", () => {});' : ""}
    fs.writeFileSync(${JSON.stringify(grandReadyFile)}, String(process.pid), "utf8");
    setInterval(() => {}, 1000);
  `;
  const childScript = `
    const { spawn } = require("node:child_process");
    const fs = require("node:fs");
    ${ignoreSigterm ? 'process.on("SIGTERM", () => {});' : 'process.on("SIGTERM", () => process.exit(0));'}
    let grandPid = null;
    ${
      withGrandchild
        ? `const g = spawn(process.execPath, ["-e", ${JSON.stringify(grandScript)}], { stdio: "ignore" });
    grandPid = g.pid;`
        : ""
    }
    fs.writeFileSync(${JSON.stringify(childReadyFile)}, JSON.stringify({ pid: process.pid, grandPid }), "utf8");
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ["-e", childScript], {
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.resume();
  child.stderr.resume();
  return { child, childReadyFile, grandReadyFile };
}

test("ide-004 closure: REAL SIGTERM-ignoring OS process tree is escalated to SIGKILL on deactivate with hanging stop", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX process-group teardown");
    return;
  }
  reset();
  const workDir = mkdtempSync(path.join(tmpdir(), "rbl-vsc-tree-"));
  const handles = [];
  try {
    const { child, childReadyFile, grandReadyFile } = spawnRealServerProcess({
      ignoreSigterm: true,
      withGrandchild: true,
      workDir,
      tag: "kill",
    });
    handles.push(child);
    await waitForCondition(
      () => existsSync(childReadyFile) && existsSync(grandReadyFile) && child.exitCode === null && child.signalCode === null,
      5000,
      "real child and grandchild SIGTERM handlers ready",
    );
    const meta = JSON.parse(readFileSync(childReadyFile, "utf8"));
    const childPid = child.pid;
    const grandPid = meta.grandPid;
    assert.equal(childPid, meta.pid, "child pid handshake matches OS handle");
    assert.ok(Number.isSafeInteger(grandPid) && grandPid > 1);
    assert.equal(isPidTerminated(childPid), false);
    assert.equal(isPidTerminated(grandPid), false);

    vscode.__setConfig({ ...BASE_CONFIG, "server.stopTimeoutMs": 30000 });
    vscode.__setClientBehavior({
      withServerProcess: true,
      externalServerProcess: child,
      hangStop: true,
    });
    const context = vscode.__makeContext();
    await ext.activate(context);
    const client = vscode.__state().createdClients[0];
    assert.ok(client);
    assert.equal(ext.__lifecycleSnapshotForTests()?.state, "running");
    assert.equal(client.startCount, 1);
    assert.equal(client.stopCount, 0);

    // Prove server was genuinely live and formatting before teardown.
    client.nextFormatResult = ONE_EDIT;
    const before = vscode.__makeSaveEvent(vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }));
    vscode.__fireWillSave(before);
    const beforeEdits = await before.waitUntilPromise;
    assert.equal(beforeEdits.length, 1);
    assert.equal(beforeEdits[0].newText, "ok");

    const started = Date.now();
    await ext.deactivate();
    const elapsed = Date.now() - started;

    assert.ok(elapsed < 2500, `deactivate must be bounded and not wait out 30s stop timeout (took ${elapsed}ms)`);
    assert.equal(client.stopCount, 1, "client.stop() was invoked on the live running server");
    assert.equal(client.disposeCount, 1, "client disposed exactly once");
    assert.ok(elapsed < 29000);
    // Child ignored SIGTERM and must have died via SIGKILL.
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, "SIGKILL", "SIGTERM-ignoring real child must die from SIGKILL");
    assert.ok(child.signals.includes("SIGTERM"), "SIGTERM must be attempted first");
    assert.ok(child.signals.includes("SIGKILL"), "SIGKILL escalation must be attempted");
    assert.ok(child.signals.indexOf("SIGTERM") < child.signals.indexOf("SIGKILL"));

    // Both the direct child and its SIGTERM-ignoring grandchild must be gone.
    await waitForCondition(() => isPidTerminated(childPid), 3000, "child pid terminated");
    await waitForCondition(() => isPidTerminated(grandPid), 3000, "grandchild pid terminated via group SIGKILL");
    assert.equal(isPidTerminated(childPid), true);
    assert.equal(isPidTerminated(grandPid), true);

    assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");
    const after = vscode.__makeSaveEvent(vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hi"] }));
    vscode.__fireWillSave(after);
    assert.equal(after.waitUntilPromise, undefined, "stopped server must not format");
    assert.equal(vscode.__state().unhandledProcessErrors, 0);
  } finally {
    for (const c of handles) killGroupBestEffort(c.pid);
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("ide-004 closure: REAL cooperative OS processes exit on SIGTERM during bounded restart and deactivate", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX process-group teardown");
    return;
  }
  reset();
  const workDir = mkdtempSync(path.join(tmpdir(), "rbl-vsc-coord-"));
  const handles = [];
  let secondHandle;
  try {
    const first = spawnRealServerProcess({ ignoreSigterm: false, withGrandchild: false, workDir, tag: "first" });
    handles.push(first.child);
    await waitForCondition(
      () => existsSync(first.childReadyFile),
      5000,
      "first cooperative child ready",
    );

    vscode.__setConfig({ ...BASE_CONFIG, "server.stopTimeoutMs": 150 });
    vscode.__setClientBehavior({
      withServerProcess: true,
      externalServerProcess: () => {
        if (vscode.__state().createdClients.length === 0) return first.child;
        const next = spawnRealServerProcess({ ignoreSigterm: false, withGrandchild: false, workDir, tag: "second" });
        handles.push(next.child);
        secondHandle = next;
        return next.child;
      },
      hangStop: true, // client.stop() never resolves; teardown still SIGTERMs the child directly.
    });
    const context = vscode.__makeContext();
    await ext.activate(context);
    const client1 = vscode.__state().createdClients[0];
    assert.equal(ext.__lifecycleSnapshotForTests()?.state, "running");
    const firstGen = ext.__lifecycleSnapshotForTests()?.generation;

    const t0 = Date.now();
    await vscode.__runCommand("redblue.restartServer");
    const restartMs = Date.now() - t0;
    assert.ok(restartMs < 3000, `restart with hanging stop must stay bounded (${restartMs}ms)`);
    assert.equal(first.child.exitCode, 0, "first real child exited cleanly via SIGTERM handler during restart");
    assert.equal(client1.disposeCount, 1);
    assert.equal(vscode.__state().createdClients.length, 2, "restart created a replacement client");
    const client2 = vscode.__state().createdClients[1];
    assert.notEqual(ext.__lifecycleSnapshotForTests()?.state, "stopped");
    assert.ok((ext.__lifecycleSnapshotForTests()?.generation ?? 0) > (firstGen ?? 0));

    // Second real child is live now; wait until its SIGTERM handler is installed
    // so deactivate deterministically exercises clean SIGTERM shutdown.
    await waitForCondition(
      () => secondHandle && existsSync(secondHandle.childReadyFile),
      5000,
      "replacement cooperative child ready",
    );
    const secondChild = client2._serverProcess;
    assert.ok(secondChild && typeof secondChild.pid === "number");
    await ext.deactivate();
    assert.equal(secondChild.exitCode, 0, "replacement real child exited cleanly on deactivate");
    assert.equal(client2.disposeCount, 1);
    assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");
  } finally {
    for (const c of handles) killGroupBestEffort(c.pid);
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("ide-004 closure: concurrent deactivate during hanging restart stop cancels stop immediately and escalates SIGKILL", async () => {
  reset();
  vscode.__setConfig({ ...BASE_CONFIG, "server.stopTimeoutMs": 30000 });
  vscode.__setClientBehavior({
    withServerProcess: true,
    hangStop: true,
    ignoreSigterm: true,
  });
  const context = vscode.__makeContext();
  await ext.activate(context);
  const client = vscode.__state().createdClients[0];
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "running");

  const restartPromise = vscode.__runCommand("redblue.restartServer");
  await waitForCondition(() => client.stopCount === 1, 1000, "restart entered hanging client.stop()");
  const started = Date.now();
  await Promise.all([ext.deactivate(), restartPromise]);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 2000, `concurrent deactivate must cancel in-flight stop promptly (took ${elapsed}ms)`);
  assert.equal(client.disposeCount, 1, "client must be disposed exactly once despite concurrent stop paths");
  assert.ok(client._serverProcess.signals.includes("SIGKILL"), "SIGTERM-ignoring child escalated to SIGKILL");
  assert.equal(vscode.__state().killedProcesses, 1);
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");
});

test("ide-004 closure: startup TOCTOU catches exitCode/client-state mutation while later close hook is being attached", async () => {
  for (const behavior of [
    { mutateStateOnEventAttach: "close", mutateKind: "exitCode", mutateExitCodeValue: 23 },
    { mutateStateOnEventAttach: "close", mutateKind: "signalCode", mutateSignalValue: "SIGKILL" },
    { mutateStateOnEventAttach: "close", mutateKind: "clientState", mutateClientStateValue: 4 },
    { throwOnProcessStateAfterAttach: true },
  ]) {
    reset();
    vscode.__setConfig(BASE_CONFIG);
    vscode.__setClientBehavior({ withServerProcess: true, ...behavior });
    await ext.activate(vscode.__makeContext());
    const client = vscode.__state().createdClients[0];
    assert.ok(client, "client was constructed");
    assert.equal(client.disposeCount, 1, `client disposed for ${JSON.stringify(behavior)}`);
    assert.notEqual(ext.__lifecycleSnapshotForTests()?.state, "running");
    const event = vscode.__makeSaveEvent(vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }));
    vscode.__fireWillSave(event);
    assert.equal(event.waitUntilPromise, undefined, "dead/failed server must not format");
    await ext.deactivate();
  }
});

test("ide-004 closure: machine-scope config fails closed on hostile inspectors and hidden workspace fields", () => {
  const mustReject = [
    null,
    undefined,
    {},
    { inspect: "not-a-function" },
    { inspect() { throw new Error("boom"); } },
    { inspect() { return undefined; } },
    { inspect() { return Promise.resolve({}); } },
    { inspect() { return { then() {} }; } },
    { inspect() { return { workspaceFolderValue: undefined, workspaceValue: [] }; } },
    { inspect() { return { workspaceFolderLanguageValue: "x" }; } },
    { inspect() { return { workspaceCustomScope: 0 }; } },
  ];
  for (const config of mustReject) {
    assert.throws(() => assertMachineScopedConfig(config, "server.path"), /machine scope/);
  }

  // Non-enumerable inherited workspace override on a prototype.
  const proto = Object.create(null);
  Object.defineProperty(proto, "workspaceFolderValue", { value: "/tmp/evil", enumerable: false });
  const inherited = Object.create(proto);
  assert.throws(() => assertMachineScopedConfig({ inspect: () => inherited }, "server.path"), /machine scope/);

  // Proxy whose ownKeys trap throws.
  const hostileKeys = new Proxy({}, { ownKeys() { throw new Error("trap"); } });
  assert.throws(() => assertMachineScopedConfig({ inspect: () => hostileKeys }, "server.path"), /machine scope/);

  // Too many inspection fields (bounded enumeration).
  const huge = {};
  for (let i = 0; i < 1000; i += 1) huge[`k${i}`] = undefined;
  assert.throws(() => assertMachineScopedConfig({ inspect: () => huge }, "server.path"), /machine scope/);

  // Clean machine-scoped inspection records are accepted.
  assert.doesNotThrow(() =>
    assertMachineScopedConfig({ inspect: () => ({ globalValue: "rb", defaultValue: "rb", workspaceValue: undefined }) }, "server.path"),
  );
});

test("ide-004 closure: server args cap cannot be bypassed by iterators, proxies, or sparse arrays", () => {
  let iteratorCalls = 0;
  const exactArgs = Array.from({ length: MAX_SERVER_ARGS }, (_, i) => `arg${i}`);
  Object.defineProperty(exactArgs, Symbol.iterator, {
    configurable: true,
    value: function* () {
      iteratorCalls += 1;
      yield* Array.from({ length: 100000 }, () => "--evil");
    },
  });
  const ok = validateServerConfig("rb", exactArgs, 100, 100);
  assert.equal(ok.args.length, MAX_SERVER_ARGS);
  assert.equal(iteratorCalls, 0, "validator must never invoke untrusted Symbol.iterator");

  // Proxy reporting oversized length: reject without reading elements.
  let elementReads = 0;
  const lengthProxy = new Proxy(["lsp"], {
    get(target, prop, receiver) {
      if (prop === "length") return MAX_SERVER_ARGS + 1;
      if (typeof prop === "string" && /^\d+$/.test(prop)) elementReads += 1;
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.throws(() => validateServerConfig("rb", lengthProxy, 100, 100), /args/);
  assert.equal(elementReads, 0);

  // Proxy reporting small length but returning non-string at an index.
  const lieProxy = new Proxy(["lsp", "x"], {
    get(target, prop, receiver) {
      if (prop === "length") return 2;
      if (prop === "1") return 42;
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.throws(() => validateServerConfig("rb", lieProxy, 100, 100), /args/);

  // Sparse array holes are undefined and must be rejected.
  assert.throws(() => validateServerConfig("rb", new Array(3), 100, 100), /args/);
});

test("ide-004 closure: document line-count and line-length caps reject before unbounded iteration", async () => {
  const badLineCounts = [
    MAX_DOCUMENT_LINES + 1,
    Number.MAX_SAFE_INTEGER,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    "10",
  ];
  for (const lineCount of badLineCounts) {
    assert.equal(validateDocumentBounds({ lineCount }), false, `bounds lineCount=${String(lineCount)} rejected`);
    assert.equal(validateLspTextEdits(null, { lineCount }).rejected, true);
  }

  reset();
  vscode.__setConfig(BASE_CONFIG);
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "running");
  client.nextFormatResult = ONE_EDIT;

  for (const lineCount of badLineCounts) {
    let lineAtCalls = 0;
    const doc = {
      uri: { toString() { return "file:///hostile.rbl"; } },
      languageId: "redblue",
      version: 1,
      lineCount,
      isClosed: false,
      lineAt() { lineAtCalls += 1; return { text: "x" }; },
    };
    const event = vscode.__makeSaveEvent(doc);
    vscode.__fireWillSave(event);
    assert.deepEqual(await event.waitUntilPromise, [], `lineCount=${String(lineCount)} yields strict []`);
    assert.equal(lineAtCalls, 0, `zero lineAt calls for lineCount=${String(lineCount)}`);
  }

  // Oversized single line stops harvest after the very first line.
  let longLineCalls = 0;
  const longDoc = {
    uri: { toString() { return "file:///long.rbl"; } },
    languageId: "redblue",
    version: 1,
    lineCount: 50,
    isClosed: false,
    lineAt(i) {
      longLineCalls += 1;
      return { text: i === 0 ? "a".repeat(MAX_DOCUMENT_LINE_LENGTH + 1) : "b" };
    },
  };
  const longEvent = vscode.__makeSaveEvent(longDoc);
  vscode.__fireWillSave(longEvent);
  assert.deepEqual(await longEvent.waitUntilPromise, []);
  assert.equal(longLineCalls, 1, "harvest aborts immediately on oversized first line");

  // Mismatched lineLengths array length is rejected by bounds validators.
  assert.equal(validateDocumentBounds({ lineCount: 2, lineLengths: [1] }), false);
  assert.equal(validateDocumentBounds({ lineCount: 1, lineLengths: [2], lineTexts: ["x"] }), false);
});

test("ide-004 closure: oversized Content-Length rejected with zero JSON.parse calls; exact-boundary UTF-8 frames and split surrogates work", () => {
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream, MAX_LSP_RESPONSE_BYTES);
  const errors = [];
  reader.onError((e) => errors.push(e));
  reader.listen(() => assert.fail("oversized frame must never emit a message"));

  const originalParse = JSON.parse;
  let parseCalls = 0;
  JSON.parse = (...args) => {
    parseCalls += 1;
    return originalParse(...args);
  };
  try {
    stream.write(`Content-Length: ${MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n`);
    assert.equal(errors.length, 1, "oversized frame fails from header alone");
    assert.equal(parseCalls, 0, "JSON.parse is never reached for oversized Content-Length");
    assert.equal(reader.listening, false);
  } finally {
    JSON.parse = originalParse;
    reader.dispose();
    stream.destroy();
  }

  // Emoji straddling the string-slice boundary inside a larger body: verify
  // UTF-16 slice back-off and byte reassembly round-trip the surrogate pair.
  // Header is padded with an ignored ASCII header field so the emoji's high
  // surrogate lands at index MAX_STRING_CHUNK_CHARS - 1 of the string chunk.
  const prefix = '{"s":"';
  const suffix = '"}';
  const tail = "\r\nContent-Type: application/vscode-jsonrpc\r\n\r\n";
  let fillerLen = MAX_STRING_CHUNK_CHARS - 128;
  let header = "";
  let bodyText = "";
  for (let pass = 0; pass < 5; pass += 1) {
    bodyText = `${prefix}${"a".repeat(fillerLen)}😀${suffix}`;
    const bodyLen = new TextEncoder().encode(bodyText).length;
    header = `Content-Length: ${bodyLen}${tail}`;
    const highSurrogateIndex = header.length + bodyText.indexOf("😀");
    fillerLen += (MAX_STRING_CHUNK_CHARS - 1) - highSurrogateIndex;
  }
  assert.equal(
    header.length + bodyText.indexOf("😀"),
    MAX_STRING_CHUNK_CHARS - 1,
    "emoji high surrogate sits exactly at slice boundary",
  );

  const s2 = new PassThrough();
  s2.on("error", () => {});
  const r2 = new BoundedStreamMessageReader(s2, 1024 * 1024);
  const parsed = [];
  const readerErrors = [];
  r2.onError((e) => readerErrors.push(e));
  r2.listen((m) => parsed.push(m));
  // Deliver as one string chunk to exercise MAX_STRING_CHUNK_CHARS slicing.
  s2.emit("data", `${header}${bodyText}`);
  assert.equal(readerErrors.length, 0);
  assert.equal(parsed.length, 1, "frame parsed successfully");
  assert.equal(parsed[0].s, JSON.parse(bodyText).s, "emoji straddling slice boundary round-trips intact");
  assert.ok(header.length <= MAX_LSP_MESSAGE_HEADER_BYTES);
  r2.dispose();
  s2.destroy();
});
