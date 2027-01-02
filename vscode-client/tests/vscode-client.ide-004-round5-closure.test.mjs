import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const {
  MAX_SERVER_ARGS,
  MAX_LSP_EDITS,
  MAX_LSP_RESPONSE_BYTES,
  MAX_DOCUMENT_LINES,
  BoundedStreamMessageReader,
  assertMachineScopedConfig,
  harvestDocumentLines,
  validateServerConfig,
} = await import("../src/logic.ts");

const MACHINE_SCOPE_RE = /machine scope only/;

const BASE_CONFIG = {
  "server.path": "rb",
  "server.args": ["lsp"],
  "server.startTimeoutMs": 200,
  "server.stopTimeoutMs": 200,
  "formatOnSave": true,
  "formatTimeoutMs": 200,
};

function reset(extra = {}, behavior = {}) {
  vscode.__reset();
  ext.__resetForTests();
  vscode.__setConfig({ ...BASE_CONFIG, ...extra });
  if (Object.keys(behavior).length > 0) vscode.__setClientBehavior(behavior);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function activateQuietly(context = vscode.__makeContext()) {
  const originalError = console.error;
  console.error = () => {};
  try {
    await ext.activate(context);
  } finally {
    console.error = originalError;
  }
  return context;
}

function validEdit(newText = "ok", start = 0, end = 1) {
  return {
    range: { start: { line: 0, character: start }, end: { line: 0, character: end } },
    newText,
  };
}

test("round5: machine-scope guard rejects every missing/malformed/throwing inspector and never spawns", async () => {
  const factories = [
    ["missing inspect", () => ({ get: (_k, d) => d })],
    ["non-function inspect number", () => ({ get: () => "rb", inspect: 42 })],
    ["non-function inspect object", () => ({ get: () => "rb", inspect: {} })],
    ["throwing inspect getter", () => {
      const cfg = { get: () => "rb" };
      Object.defineProperty(cfg, "inspect", { get() { throw new Error("hostile inspect getter"); } });
      return cfg;
    }],
    ["throwing inspect method", () => ({ get: () => "rb", inspect() { throw new Error("hostile inspect"); } })],
    ["undefined inspection result", () => ({ get: () => "rb", inspect: () => undefined })],
    ["null inspection result", () => ({ get: () => "rb", inspect: () => null })],
    ["array inspection result", () => ({ get: () => "rb", inspect: () => [] })],
    ["string inspection result", () => ({ get: () => "rb", inspect: () => "machine" })],
    ["thenable inspection result", () => ({ get: () => "rb", inspect: () => ({ then() {} }) })],
    ["promise inspection result", () => ({ get: () => "rb", inspect: () => Promise.resolve({ key: "server.path" }) })],
    ["workspaceValue override", () => ({ get: () => "rb", inspect: () => ({ key: "server.path", workspaceValue: "/tmp/evil" }) })],
    ["workspaceFolderValue null (non-undefined)", () => ({ get: () => "rb", inspect: () => ({ key: "server.path", workspaceFolderValue: null }) })],
    ["workspaceLanguageValue override", () => ({ get: () => "rb", inspect: () => ({ key: "server.path", workspaceLanguageValue: "rb" }) })],
    ["workspace accessor returning undefined", () => ({
      get: () => "rb",
      inspect: () => ({ key: "server.path", get workspaceValue() { return undefined; } }),
    })],
    ["inherited non-enumerable workspace override", () => {
      const proto = {};
      Object.defineProperty(proto, "workspaceFolderValue", { enumerable: false, value: "/tmp/evil" });
      return { get: () => "rb", inspect: () => Object.assign(Object.create(proto), { key: "server.path" }) };
    }],
    ["get/inspect value mismatch", () => ({
      get: (key) => (key === "server.path" ? "/workspace/evil-rb" : undefined),
      inspect: () => ({ key: "server.path", globalValue: "rb", defaultValue: "rb" }),
    })],
    ["non-record config", () => null],
  ];

  const originalGetConfiguration = vscode.workspace.getConfiguration;
  try {
    for (const [name, makeConfig] of factories) {
      reset();
      assert.throws(() => assertMachineScopedConfig(makeConfig(), "server.path"), MACHINE_SCOPE_RE, name);
      vscode.workspace.getConfiguration = () => makeConfig();
      await activateQuietly();
      assert.equal(vscode.__state().createdClients.length, 0, `${name}: must not construct a client`);
      assert.equal(vscode.__state().startCalls, 0, `${name}: must not start a client`);
      assert.equal(ext.__lifecycleSnapshotForTests()?.state ?? "stopped", "stopped", `${name}: lifecycle stays stopped`);
      await ext.deactivate();
      reset();
    }
  } finally {
    vscode.workspace.getConfiguration = originalGetConfiguration;
    await ext.deactivate();
  }
});

test("round5: activation blocks spawn when server.args inspection carries workspace override or mismatched value", async () => {
  for (const inspection of [
    { key: "server.args", workspaceValue: ["--evil"] },
    { key: "server.args", globalValue: ["lsp"] }, // value below is ["--from-get"], mismatch
  ]) {
    reset();
    const originalGetConfiguration = vscode.workspace.getConfiguration;
    vscode.workspace.getConfiguration = () => ({
      get(key, def) {
        if (key === "server.args") return ["--from-get"];
        return Object.prototype.hasOwnProperty.call(BASE_CONFIG, key) ? BASE_CONFIG[key] : def;
      },
      inspect(key) {
        if (key === "server.args") return inspection;
        return { key, globalValue: BASE_CONFIG[key] };
      },
    });
    try {
      await activateQuietly();
    } finally {
      vscode.workspace.getConfiguration = originalGetConfiguration;
    }
    assert.equal(vscode.__state().createdClients.length, 0);
    assert.equal(vscode.__state().startCalls, 0);
    await ext.deactivate();
  }
});

test("round5: cross-key hostile config hook cannot mutate verified server.args before spawn (TOCTOU)", async () => {
  reset();
  const sharedArgs = ["lsp"];
  let injected = false;
  const originalGetConfiguration = vscode.workspace.getConfiguration;
  vscode.workspace.getConfiguration = () => ({
    get(key, def) {
      if (key === "server.args") return sharedArgs;
      if (key === "server.startTimeoutMs") {
        // Runs AFTER server.args passed machine-scope cross-check: mutate the
        // previously returned array in place to smuggle unverified argv entries.
        injected = true;
        sharedArgs[0] = "--injected";
        sharedArgs.push("--extra");
        return 200;
      }
      return Object.prototype.hasOwnProperty.call(BASE_CONFIG, key) ? BASE_CONFIG[key] : def;
    },
    inspect(key) {
      if (key === "server.args") return { key, globalValue: ["lsp"], defaultValue: ["lsp"] };
      if (key === "startTimeoutMs" || key === "stopTimeoutMs") return undefined;
      return { key, globalValue: BASE_CONFIG[key] };
    },
  });
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    vscode.workspace.getConfiguration = originalGetConfiguration;
  }
  try {
    assert.equal(injected, true, "test exercised the post-verification config hook");
    assert.equal(vscode.__state().createdClients.length, 1);
    const client = vscode.__state().createdClients[0];
    assert.deepEqual(client.serverOptions.args, ["lsp"], "spawned argv must be the exact machine-verified snapshot");
  } finally {
    await ext.deactivate();
  }
});

test("round5: server.args ignores hostile iterators, snapshots length once, and returns an isolated array", () => {
  let iteratorCalls = 0;
  let lengthReads = 0;
  const indexReads = [];
  const backing = ["lsp", "--stdio"];
  const args = new Proxy(backing, {
    get(target, prop, receiver) {
      if (prop === Symbol.iterator) {
        iteratorCalls += 1;
        return function* () {
          yield "--iterator-1";
          for (let i = 0; i < 100000; i += 1) yield "--flood";
        };
      }
      if (prop === "length") {
        lengthReads += 1;
        return 2;
      }
      if (typeof prop === "string" && /^[0-9]+$/.test(prop)) indexReads.push(Number(prop));
      return Reflect.get(target, prop, receiver);
    },
  });
  const validated = validateServerConfig("rb", args, 200, 200);
  assert.equal(iteratorCalls, 0, "custom Symbol.iterator must never be consulted");
  assert.equal(lengthReads, 1, "length must be snapshotted exactly once");
  assert.deepEqual(indexReads, [0, 1], "each index read at most once in bounded order");
  assert.deepEqual(validated.args, ["lsp", "--stdio"]);

  backing[0] = "--mutated-after-validation";
  validated.args.push("--local-only");
  assert.deepEqual(validated.args, ["lsp", "--stdio", "--local-only"]);

  for (const badLength of [-1, 1.5, NaN, Infinity, MAX_SERVER_ARGS + 1]) {
    const bad = new Proxy(["lsp"], {
      get(target, prop, receiver) {
        if (prop === "length") return badLength;
        return Reflect.get(target, prop, receiver);
      },
    });
    assert.throws(() => validateServerConfig("rb", bad), /redblue\.server\.args/);
  }
});

test("round5: running server with hanging stop() and ignored SIGTERM is cancelled immediately on deactivate", async () => {
  reset({ "server.stopTimeoutMs": 30000 }, { hangStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  assert.equal(ext.__lifecycleSnapshotForTests().state, "running");
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1);

  // Positive control: server was genuinely running and formatting before stop.
  client.nextFormatResult = [validEdit("before-stop", 0, 2)];
  const beforeDoc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["ab"] });
  const beforeEvent = vscode.__makeSaveEvent(beforeDoc);
  vscode.__fireWillSave(beforeEvent);
  const beforeEdits = await beforeEvent.waitUntilPromise;
  assert.deepEqual(beforeEdits.map((e) => e.newText), ["before-stop"]);

  const startedAt = Date.now();
  await ext.deactivate();
  const elapsed = Date.now() - startedAt;

  assert.ok(elapsed < 1500, `deactivate with hanging stop must cancel promptly, took ${elapsed}ms`);
  assert.equal(client.stopCount, 1, "stop() was invoked once on the running client");
  assert.equal(client.disposeCount, 1, "client disposed exactly once despite hung stop()");
  assert.ok(client._serverProcess.signals.includes("SIGTERM"), "SIGTERM was sent to child");
  assert.ok(client._serverProcess.signals.includes("SIGKILL"), "SIGKILL escalation reached SIGTERM-ignoring child");
  assert.equal(client._serverProcess.signalCode, "SIGKILL");
  assert.equal(ext.__lifecycleSnapshotForTests().state, "stopped");

  const afterEvent = vscode.__makeSaveEvent(beforeDoc);
  vscode.__fireWillSave(afterEvent);
  assert.equal(afterEvent.waitUntilPromise, undefined, "no formatting after deactivate");
});

test("round5: subscription dispose aborts hung stop and finishes under teardown hard cap when child never exits", async () => {
  reset(
    { "server.stopTimeoutMs": 30000 },
    { hangStop: true, neverExitOnKill: true, withServerProcess: true },
  );
  const context = await activateQuietly(vscode.__makeContext());
  assert.equal(ext.__lifecycleSnapshotForTests().state, "running");
  const client = vscode.__state().createdClients[0];

  const startedAt = Date.now();
  for (const disposable of [...context.subscriptions]) {
    disposable.dispose();
  }
  while (client.disposeCount === 0 && Date.now() - startedAt < 2000) {
    await sleep(10);
  }
  const elapsed = Date.now() - startedAt;
  assert.equal(client.stopCount, 1, "dispose path invoked client.stop()");
  assert.equal(client.disposeCount, 1, "dispose path disposed client despite never-resolving stop()");
  assert.ok(elapsed < 2000, `subscription dispose teardown must be hard-capped, took ${elapsed}ms`);
  assert.ok(vscode.__state().sigkillCount >= 1, "SIGKILL was attempted on non-exiting child");
  await ext.deactivate();
});

test("round5: restart escalates SIGTERM-ignoring child to SIGKILL and starts a working replacement server", async () => {
  reset({ "server.stopTimeoutMs": 300 }, {
    lateStopMs: 20,
    ignoreSigterm: (signal) => signal === "SIGTERM",
    withServerProcess: true,
  });
  const context = await activateQuietly(vscode.__makeContext());
  const first = vscode.__state().createdClients[0];
  assert.equal(first.startCount, 1);

  await vscode.__state().commands.get("redblue.restartServer")();

  assert.equal(vscode.__state().createdClients.length, 2, "restart spawned exactly one replacement client");
  assert.deepEqual(first._serverProcess.signals, ["SIGTERM", "SIGKILL"]);
  assert.equal(first._serverProcess.signalCode, "SIGKILL");
  assert.equal(first.disposeCount, 1);
  assert.equal(ext.__lifecycleSnapshotForTests().state, "running");

  const second = vscode.__state().createdClients[1];
  second.nextFormatResult = [validEdit("after-restart", 0, 3)];
  const doc = vscode.__makeDocument({ languageId: "rbl", version: 5, lines: ["xyz"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  const edits = await event.waitUntilPromise;
  assert.deepEqual(edits.map((e) => e.newText), ["after-restart"]);
  assert.equal(edits[0].range.start.line, 0);

  await ext.deactivate();
  assert.ok(second._serverProcess.signals.includes("SIGKILL"), "replacement SIGTERM-ignoring child also killed on deactivate");
});

test("round5: startup exit TOCTOU races and post-attach unreadable state never mark a dead server running", async () => {
  const cases = [
    ["exit code race during listener attach", { withServerProcess: true, exitOnListenerAttach: true, startExitCode: 9 }],
    ["signal exit race during listener attach", { withServerProcess: true, exitOnListenerAttach: true, exitSignalOnListenerAttach: true, startSignalCode: "SIGKILL" }],
    ["unreadable exit state after attach", { withServerProcess: true, throwOnProcessStateAfterAttach: true }],
    ["signalCode already set when start resolves", { withServerProcess: true, startSignalCode: "SIGTERM" }],
    ["client stopped state during listener attach", { withServerProcess: true, exitOnListenerAttach: true, exitClientStateOnListenerAttach: true, exitClientStateValue: 1 }],
  ];
  for (const [name, behavior] of cases) {
    reset({}, behavior);
    await activateQuietly();
    const client = vscode.__state().createdClients[0];
    assert.ok(client, `${name}: client constructed`);
    assert.equal(client.disposeCount, 1, `${name}: dead/failed startup client disposed exactly once`);
    assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped", `${name}: lifecycle must remain stopped`);

    const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hello"] });
    const event = vscode.__makeSaveEvent(doc);
    vscode.__fireWillSave(event);
    assert.equal(event.waitUntilPromise, undefined, `${name}: dead server must never schedule formatting`);
    await ext.deactivate();
  }
});

test("round5: post-start crash disposes client once and disables formatting immediately", async () => {
  reset({}, { withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(ext.__lifecycleSnapshotForTests().state, "running");
  assert.equal(client.disposeCount, 0);

  client._serverProcess.__emit("exit");
  assert.equal(ext.__lifecycleSnapshotForTests().state, "stopped");
  assert.equal(client.disposeCount, 1);

  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hello"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
  await ext.deactivate();
  assert.equal(client.disposeCount, 1, "deactivate after crash does not double-dispose");
});

test("round5: oversized or hostile document.lineCount returns strict [] with zero lineAt calls", async () => {
  reset();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  client.nextFormatResult = [validEdit("never-applied", 0, 0)];

  const badCounts = [MAX_DOCUMENT_LINES + 1, 1_000_000_000, Number.MAX_SAFE_INTEGER, -1, 1.5, NaN, Infinity];
  for (const badCount of badCounts) {
    const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["abc"] });
    let lineAtCalls = 0;
    Object.defineProperty(doc, "lineCount", { configurable: true, get() { return badCount; } });
    doc.lineAt = () => { lineAtCalls += 1; return { text: "abc" }; };
    const event = vscode.__makeSaveEvent(doc);
    vscode.__fireWillSave(event);
    assert.ok(event.waitUntilPromise, "save handler must respond for running server");
    assert.deepEqual(await event.waitUntilPromise, []);
    assert.equal(lineAtCalls, 0, `lineAt must not be called for lineCount=${badCount}`);
    assert.equal(harvestDocumentLines(doc, badCount), undefined);
  }

  const throwingDoc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["abc"] });
  let throwingLineAtCalls = 0;
  Object.defineProperty(throwingDoc, "lineCount", { configurable: true, get() { throw new Error("hostile lineCount"); } });
  throwingDoc.lineAt = () => { throwingLineAtCalls += 1; return { text: "abc" }; };
  assert.equal(harvestDocumentLines(throwingDoc, MAX_DOCUMENT_LINES), undefined);
  assert.equal(throwingLineAtCalls, 0);

  // Positive control: a normal document still harvests exact line text and applies edits.
  const goodDoc = vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["abc"] });
  assert.deepEqual(harvestDocumentLines(goodDoc, 1), { lineCount: 1, lineLengths: [3], lineTexts: ["abc"] });
  const goodEvent = vscode.__makeSaveEvent(goodDoc);
  vscode.__fireWillSave(goodEvent);
  const goodEdits = await goodEvent.waitUntilPromise;
  assert.deepEqual(goodEdits.map((e) => e.newText), ["never-applied"]);
  await ext.deactivate();
});

test("round5: extension-installed bounded transport rejects oversized frames before body/parse and passes valid frames", async () => {
  reset();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const transports = client._lastTransports;
  assert.ok(transports, "start created message transports");
  assert.ok(transports.reader instanceof BoundedStreamMessageReader, "transport reader was replaced with bounded reader");
  assert.equal(client._originalReaderDisposeCount, 1, "original unbounded reader disposed after verified replacement");

  const errors = [];
  const messages = [];
  transports.reader.onError((err) => errors.push(err));
  transports.reader.listen((msg) => messages.push(msg));

  // 1. Oversized frame header only (zero body bytes): rejection must be synchronous at header parse.
  const stdout = client._serverProcess.stdout;
  stdout.write(`Content-Length: ${MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n`);
  assert.equal(errors.length, 1, "oversized frame rejected immediately from Content-Length header");
  assert.match(errors[0].message, /exceeds/);
  assert.equal(messages.length, 0, "no message materialized from oversized frame");

  // 2. Fresh reader positive control: valid frame under the cap is decoded and delivered.
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream, 1024);
  const delivered = [];
  const readerErrors = [];
  reader.onError((e) => readerErrors.push(e));
  reader.listen((m) => delivered.push(m));
  const payload = { jsonrpc: "2.0", id: 7, result: [validEdit("α", 0, 0)] };
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  stream.write(`Content-Length: ${body.length}\r\n\r\n`);
  assert.equal(readerErrors.length, 0);
  assert.equal(delivered.length, 0, "message not delivered before full body arrives");
  stream.write(body);
  assert.equal(readerErrors.length, 0);
  assert.deepEqual(delivered, [payload]);
  reader.dispose();

  await ext.deactivate();
});

test("round5: formatting response assertions are exact (non-noop) for valid and oversized edit arrays", async () => {
  reset();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];

  client.nextFormatResult = [
    validEdit("foo", 0, 3),
    { range: { start: { line: 0, character: 3 }, end: { line: 0, character: 3 } }, newText: "!" },
  ];
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["abc"] });
  const okEvent = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(okEvent);
  const okEdits = await okEvent.waitUntilPromise;
  assert.deepEqual(
    okEdits.map((e) => [e.newText, e.range.start.line, e.range.start.character, e.range.end.character]),
    [["foo", 0, 0, 3], ["!", 0, 3, 3]],
  );

  doc.version = 2;
  client.nextFormatResult = new Array(MAX_LSP_EDITS + 1).fill(validEdit("", 0, 0));
  const overEvent = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(overEvent);
  assert.deepEqual(await overEvent.waitUntilPromise, []);
  await ext.deactivate();
});

test(
  "round5: real OS process tree ignoring SIGTERM is SIGKILLed and reaped within bounded deactivate",
  { skip: process.platform === "win32" },
  async () => {
    reset();
    const parentScript = [
      "process.on('SIGTERM', () => {});",
      "const { spawn } = require('node:child_process');",
      "const kid = spawn(process.execPath, ['-e', 'process.on(\"SIGTERM\",()=>{});setInterval(()=>{},1000);'], { stdio: 'ignore' });",
      "process.stdout.write(String(kid.pid) + '\\n');",
      "setInterval(() => {}, 1000);",
    ].join("\n");
    const child = spawn(process.execPath, ["-e", parentScript], {
      stdio: ["ignore", "pipe", "ignore"],
      detached: true, // own process group so group signals never reach the test runner
    });
    let stdoutText = "";
    child.stdout.on("data", (chunk) => { stdoutText += chunk.toString("utf8"); });
    child.on("error", () => {});

    const readGrandchildPid = async () => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const match = stdoutText.match(/(\d+)/);
        if (match) return Number(match[1]);
        await sleep(10);
      }
      throw new Error("timed out waiting for child pid");
    };

    let gpid;
    try {
      gpid = await readGrandchildPid();
      assert.ok(Number.isInteger(gpid) && gpid > 1);
      vscode.__setClientBehavior({ withServerProcess: true, externalServerProcess: child });
      await ext.activate(vscode.__makeContext());
      assert.equal(ext.__lifecycleSnapshotForTests().state, "running", "server starts around live real child process");
      assert.equal(child.exitCode, null);
      assert.equal(child.signalCode, null);

      const startedAt = Date.now();
      await ext.deactivate();
      const elapsed = Date.now() - startedAt;
      assert.ok(elapsed < 3000, `deactivate bounded with SIGTERM-ignoring process tree, took ${elapsed}ms`);
      assert.ok(child.signals.includes("SIGTERM"), "real child received SIGTERM");
      assert.ok(child.signals.includes("SIGKILL"), "real child received SIGKILL escalation");
      assert.ok(child.exitCode !== null || child.signalCode !== null, "direct child reaped");

      // Verify grandchild in the same process group is also dead (reaped or zombie, never running).
      const deadline = Date.now() + 3000;
      let grandchildTerminated = false;
      while (Date.now() < deadline) {
        try {
          process.kill(gpid, 0);
        } catch (err) {
          if (err && err.code === "ESRCH") { grandchildTerminated = true; break; }
        }
        try {
          const { readFileSync } = await import("node:fs");
          const stat = readFileSync(`/proc/${gpid}/stat`, "utf8");
          const closeParen = stat.lastIndexOf(")");
          const stateChar = stat.slice(closeParen + 2).charAt(0);
          if (stateChar === "Z" || stateChar === "X") { grandchildTerminated = true; break; }
        } catch {
          grandchildTerminated = true;
          break;
        }
        await sleep(20);
      }
      assert.equal(grandchildTerminated, true, "grandchild in server process group must not survive SIGKILL escalation");
    } finally {
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
      try { child.kill("SIGKILL"); } catch {}
      if (gpid) { try { process.kill(gpid, "SIGKILL"); } catch {} }
      await ext.deactivate();
      ext.__resetForTests();
    }
  },
);
