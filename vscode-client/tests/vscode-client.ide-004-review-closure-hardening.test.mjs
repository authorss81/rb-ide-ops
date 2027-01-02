import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { register } from "node:module";
import {
  BoundedStreamMessageReader,
  MAX_DOCUMENT_LINES,
  MAX_LSP_MESSAGE_HEADER_BYTES,
  MAX_LSP_RESPONSE_BYTES,
  MAX_SERVER_ARGS,
  assertMachineScopedConfig,
  assertMachineScopedInspectionRecord,
  validateServerConfig,
} from "../src/logic.ts";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");

const machineScopeError = /machine scope only/;

function reset(overrides = {}) {
  vscode.__reset();
  ext.__resetForTests();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 40,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
    ...overrides,
  });
}

function makeDoc(lines = ["hi"], overrides = {}) {
  return {
    uri: { toString() { return "file:///ide-004-hardening.rbl"; } },
    languageId: "redblue",
    version: 1,
    isClosed: false,
    lineCount: lines.length,
    lineAt(i) {
      if (i < 0 || i >= lines.length) throw new Error("line out of range");
      return { text: lines[i] };
    },
    ...overrides,
  };
}

function fireFormat(doc, result) {
  const client = vscode.__state().createdClients.at(-1);
  assert.ok(client, "an active client must exist to exercise formatting");
  client.nextFormatResult = result;
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  return event;
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    return Boolean(error && error.code === "EPERM");
  }
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const state = stat.slice(stat.lastIndexOf(")") + 2).trimStart()[0];
      if (state === "Z" || state === "X") return false;
    } catch {
      return false;
    }
  }
  return true;
}

async function waitForProcessExit(pid, timeoutMs = 300) {
  const deadline = Date.now() + timeoutMs;
  while (isProcessAlive(pid) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  return !isProcessAlive(pid);
}

test("ide-004 hardening: machine-scope inspection fails closed on missing, throwing, and hostile records", async () => {
  reset();
  assert.throws(() => assertMachineScopedConfig(null, "server.path"), machineScopeError);
  assert.throws(() => assertMachineScopedConfig({ get: () => "rb" }, "server.path"), machineScopeError);
  assert.throws(
    () => assertMachineScopedConfig({ get inspect() { throw new Error("denied"); } }, "server.path"),
    machineScopeError,
  );
  assert.throws(() => assertMachineScopedConfig({ inspect: () => null }, "server.path"), machineScopeError);
  assert.throws(
    () => assertMachineScopedInspectionRecord("server.path", { then: () => {} }),
    machineScopeError,
  );

  const hostileConfig = {
    get: () => "rb",
    inspect(key) {
      if (key === "server.args") return { workspaceValue: ["--evil"] };
      return { key };
    },
  };
  assert.throws(() => assertMachineScopedConfig(hostileConfig, "server.args"), machineScopeError);

  // An accessor named like a workspace scope must fail closed even while
  // returning undefined (TOCTOU between inspection and spawn).
  const accessor = {};
  Object.defineProperty(accessor, "workspaceFolderValue", {
    enumerable: true,
    configurable: true,
    get() { return undefined; },
  });
  assert.throws(() => assertMachineScopedInspectionRecord("server.path", accessor), machineScopeError);

  const originalError = console.error;
  console.error = () => {};
  try {
    vscode.__setConfigInspections({ "server.path": accessor });
    await ext.activate(vscode.__makeContext());
    assert.equal(vscode.__state().createdClients.length, 0, "hostile scope must block spawn");
    assert.equal(vscode.__state().startCalls, 0);
  } finally {
    console.error = originalError;
  }
});

test("ide-004 hardening: legacy timeout inspection snapshotted once cannot hide a workspace override", async () => {
  reset();
  let stopInspections = 0;
  const originalError = console.error;
  const originalGetConfiguration = vscode.workspace.getConfiguration;
  console.error = () => {};
  vscode.workspace.getConfiguration = () => ({
    get(key, def) {
      const cfg = vscode.__state().config;
      return Object.prototype.hasOwnProperty.call(cfg, key) ? cfg[key] : def;
    },
    inspect(key) {
      if (key === "stopTimeoutMs") {
        stopInspections += 1;
        return stopInspections === 1 ? { workspaceValue: 10 } : { key };
      }
      return { key };
    },
  });
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    console.error = originalError;
    vscode.workspace.getConfiguration = originalGetConfiguration;
  }
  assert.ok(stopInspections >= 1);
  assert.equal(vscode.__state().createdClients.length, 0, "first legacy snapshot must fail closed");
});

test("ide-004 hardening: args iterator and unsafe length are never consulted", () => {
  const iteratorArgs = [];
  Object.defineProperty(iteratorArgs, Symbol.iterator, {
    configurable: true,
    value: function* () {
      for (let i = 0; i < 10000; i += 1) yield "--injected";
    },
  });
  iteratorArgs.length = 2;
  iteratorArgs[0] = "lsp";
  iteratorArgs[1] = "--stdio";
  assert.deepEqual(validateServerConfig("rb", iteratorArgs).args, ["lsp", "--stdio"]);

  const oversized = [];
  oversized.length = MAX_SERVER_ARGS + 1;
  oversized[Symbol.iterator] = function* () { yield "lsp"; };
  assert.throws(() => validateServerConfig("rb", oversized), /server\.args/);

  const withControlChar = ["lsp", "--flag\n--injected"];
  assert.throws(() => validateServerConfig("rb", withControlChar), /server\.args/);
});

test("ide-004 hardening: startup exit TOCTOU variants never mark a dead child running", async () => {
  const variants = [
    { exitOnListenerAttach: true, startExitCode: 9 },
    { syncExitOnListenerAttach: true, startExitCode: 5 },
    { alternatingExitStateOnAttach: true, startExitCode: 11 },
    { exitClientStateOnListenerAttach: true, exitClientStateValue: 1 },
    { mutateStateOnEventAttach: "exit", mutateKind: "signalCode", mutateSignalValue: "SIGKILL" },
    { throwOnProcessStateAfterAttach: true },
  ];
  for (const behavior of variants) {
    reset();
    vscode.__setClientBehavior({ withServerProcess: true, ...behavior });
    const originalError = console.error;
    console.error = () => {};
    try {
      await ext.activate(vscode.__makeContext());
    } finally {
      console.error = originalError;
    }
    const client = vscode.__state().createdClients[0];
    assert.ok(client, `client must be created for ${JSON.stringify(behavior)}`);
    assert.equal(
      client.disposeCount,
      1,
      `dead child must be disposed: ${JSON.stringify(behavior)} (startCount=${client.startCount})`,
    );
    assert.ok(client.startCount <= 1, "failed startup must not retry spawning");
    const event = fireFormat(makeDoc(["abc"]), [
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText: "BAD" },
    ]);
    assert.equal(event.waitUntilPromise, undefined, `dead server must not format: ${JSON.stringify(behavior)}`);
  }
});

test("ide-004 hardening: running server hanging stop escalates SIGTERM to SIGKILL and formats replacements strictly", async () => {
  reset();
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const first = vscode.__state().createdClients[0];
  assert.ok(first);
  assert.equal(first.startCount, 1, "server must be running before stop fallback");
  assert.equal(first.stopCount, 0);

  const before = fireFormat(makeDoc(["old"]), [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText: "new" },
  ]);
  const beforeEdits = await before.waitUntilPromise;
  assert.equal(beforeEdits.length, 1);
  assert.equal(beforeEdits[0].newText, "new");
  assert.deepEqual(
    [beforeEdits[0].range.start.line, beforeEdits[0].range.start.character,
      beforeEdits[0].range.end.line, beforeEdits[0].range.end.character],
    [0, 0, 0, 3],
  );

  const started = Date.now();
  await vscode.__runCommand("redblue.restartServer");
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 30, `restart must exercise configured stop timeout (${elapsed}ms)`);
  assert.ok(elapsed < 1500, `restart teardown must stay bounded (${elapsed}ms)`);
  assert.equal(first.stopCount, 1, "hanging stop must be attempted");
  assert.equal(first.disposeCount, 1, "old client must be disposed");
  const signals = first._serverProcess.signals.filter((s) => s === "SIGTERM" || s === "SIGKILL");
  assert.ok(signals.includes("SIGTERM"), "SIGTERM must be sent first");
  assert.ok(signals.includes("SIGKILL"), "ignored SIGTERM must escalate to SIGKILL");
  assert.ok(signals.indexOf("SIGTERM") < signals.indexOf("SIGKILL"), "SIGKILL must follow SIGTERM");

  const second = vscode.__state().createdClients[1];
  assert.ok(second, "replacement server must start");
  assert.equal(second.startCount, 1);
  const after = fireFormat(makeDoc(["abc"]), [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText: "done" },
  ]);
  const afterEdits = await after.waitUntilPromise;
  assert.equal(afterEdits.length, 1);
  assert.equal(afterEdits[0].newText, "done", "replacement server must apply real edits");

  vscode.__setClientBehavior({ withServerProcess: true });
  await ext.deactivate();
  assert.equal(second.disposeCount, 1);
});

test("ide-004 hardening: deactivate cancels pending stop immediately on a running SIGTERM-ignoring server", async () => {
  reset({ stopTimeoutMs: 5000 });
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);

  const started = Date.now();
  await ext.deactivate();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, `deactivate must cancel hung stop promptly (took ${elapsed}ms)`);
  assert.equal(client.stopCount, 1);
  assert.equal(client.disposeCount, 1);
  assert.ok(client._serverProcess.signals.includes("SIGKILL"), "ignored SIGTERM must escalate");
  assert.equal(
    ext.__lifecycleSnapshotForTests()?.state,
    "stopped",
    "lifecycle must be stopped after deactivate",
  );
});

test("ide-004 hardening: document line harvesting is capped before hostile iteration", async () => {
  reset();
  await ext.activate(vscode.__makeContext());
  const oneEdit = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "!" },
  ];

  for (const lineCount of [MAX_DOCUMENT_LINES + 1, Number.MAX_SAFE_INTEGER, -1, 1.5]) {
    let calls = 0;
    const doc = makeDoc(["ok"], {
      lineCount,
      lineAt() { calls += 1; return { text: "ok" }; },
    });
    assert.deepEqual(await fireFormat(doc, oneEdit).waitUntilPromise, []);
    assert.equal(calls, 0, `no lineAt calls allowed for lineCount=${lineCount}`);
  }

  let growingCalls = 0;
  const growing = makeDoc(["ok"], {
    lineAt() { growingCalls += 1; return { text: "ok" }; },
  });
  Object.defineProperty(growing, "lineCount", {
    configurable: true,
    get() { return 1 + growingCalls; },
  });
  assert.deepEqual(await fireFormat(growing, oneEdit).waitUntilPromise, []);
  assert.ok(growingCalls <= 4, `growing lineCount must stay bounded (observed ${growingCalls})`);

  let oversizedCalls = 0;
  const oversized = makeDoc(["ok"], {
    lineAt() { oversizedCalls += 1; return { text: "x".repeat(1000001) }; },
  });
  assert.deepEqual(await fireFormat(oversized, oneEdit).waitUntilPromise, []);
  assert.equal(oversizedCalls, 1, "first oversized line must abort harvesting immediately");
});

test("ide-004 hardening: response frame cap rejects oversized and smuggled frames before JSON.parse", async () => {
  const originalParse = JSON.parse;
  let parseCalls = 0;
  JSON.parse = (...args) => {
    parseCalls += 1;
    return Reflect.apply(originalParse, JSON, args);
  };
  try {
    const stdout = new PassThrough();
    stdout.on("error", () => {});
    const reader = new BoundedStreamMessageReader(stdout, MAX_LSP_RESPONSE_BYTES);
    const errors = [];
    reader.onError((e) => errors.push(e));
    reader.listen(() => assert.fail("oversized frame must never be delivered"));

    stdout.write(`Content-Length: ${MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n`);
    assert.equal(parseCalls, 0, "oversized Content-Length must be rejected before JSON.parse");
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /exceeds/);
  } finally {
    JSON.parse = originalParse;
  }

  const malformedHeaders = [
    "Content-Length: 2\r\nContent-Length: 2\r\n\r\n{}",
    "Content-Length: 2\r\n Content-Length: 2\r\n\r\n{}",
    "Content-Length: 2\r\nContent-Type: application/json; charset=utf-16\r\n\r\n{}",
    `Content-Length: 2\r\nX-Pad: ${"a".repeat(MAX_LSP_MESSAGE_HEADER_BYTES + 1)}\r\n\r\n{}`,
    "Content-Length: 0002\r\n\r\n{}",
    "X-Only: 1\r\n\r\n{}",
  ];
  for (const frame of malformedHeaders) {
    const stdout = new PassThrough();
    stdout.on("error", () => {});
    const reader = new BoundedStreamMessageReader(stdout, MAX_LSP_RESPONSE_BYTES);
    const errors = [];
    reader.onError((e) => errors.push(e));
    reader.listen(() => assert.fail(`malformed frame must not be delivered: ${frame.slice(0, 40)}`));
    stdout.write(frame);
    assert.equal(errors.length, 1, `malformed header must fail closed: ${frame.slice(0, 40)}`);
  }
});

test("ide-004 hardening: transport without enforceable frame cap fails closed at startup", async () => {
  reset();
  vscode.__setClientBehavior({ noTransportPlumbing: true });
  const originalError = console.error;
  console.error = () => {};
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    console.error = originalError;
  }
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 0, "client must not start without a bounded transport");
  assert.equal(client.disposeCount, 1);
});

test("ide-004 hardening: edit validation strictness applies exact edits and rejects malformed ones", async () => {
  reset();
  await ext.activate(vscode.__makeContext());
  const doc = makeDoc(["hello 😀"]);

  // "hello 😀" is 8 UTF-16 code units; the surrogate pair spans 6..8, so
  // character 7 is an invalid (splitting) boundary.
  const valid = await fireFormat(doc, [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "world" },
    { range: { start: { line: 0, character: 8 }, end: { line: 0, character: 8 } }, newText: "!" },
  ]).waitUntilPromise;
  assert.equal(valid.length, 2, "valid multi-edit response must be applied in full");
  assert.deepEqual(valid.map((e) => e.newText), ["world", "!"]);
  assert.deepEqual(
    valid.map((e) => [e.range.start.character, e.range.end.character]),
    [[0, 5], [8, 8]],
  );

  const malformed = [
    // Splits the surrogate pair of the emoji at UTF-16 index 7.
    [{ range: { start: { line: 0, character: 7 }, end: { line: 0, character: 7 } }, newText: "X" }],
    // Unsorted / overlapping ranges.
    [
      { range: { start: { line: 0, character: 3 }, end: { line: 0, character: 5 } }, newText: "A" },
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "B" },
    ],
    // Oversized newText.
    [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "x".repeat(300000) }],
    // Out-of-document line.
    [{ range: { start: { line: 99, character: 0 }, end: { line: 99, character: 0 } }, newText: "x" }],
  ];
  for (const edits of malformed) {
    assert.deepEqual(
      await fireFormat(doc, edits).waitUntilPromise,
      [],
      "malformed response must be rejected as a whole",
    );
  }
});

test(
  "ide-004 hardening: real SIGTERM-ignoring process tree is cleaned up on deactivate",
  { skip: process.platform === "win32" },
  async () => {
    reset();
    await ext.activate(vscode.__makeContext());
    const client = vscode.__state().createdClients[0];
    assert.ok(client);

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
      const timer = setTimeout(() => reject(new Error("timed out waiting for grandchild PID")), 3000);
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
      client._serverProcess = child;
      vscode.__setClientBehavior({ hangStop: true });
      const started = Date.now();
      await ext.deactivate();
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 2000, `real SIGTERM->SIGKILL escalation must be bounded (took ${elapsed}ms)`);
      assert.equal(child.signalCode, "SIGKILL", "ignored SIGTERM must escalate to SIGKILL");
      assert.equal(await waitForProcessExit(child.pid), true, "child must not leak after deactivate");
      assert.equal(await waitForProcessExit(grandPid), true, "grandchild in process group must not leak");
    } finally {
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
      try { process.kill(child.pid, "SIGKILL"); } catch {}
      try { process.kill(grandPid, "SIGKILL"); } catch {}
    }
  },
);
