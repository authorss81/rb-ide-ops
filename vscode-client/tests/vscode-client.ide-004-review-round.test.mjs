import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { PassThrough } from "node:stream";
import { BoundedStreamMessageReader, MAX_LSP_RESPONSE_BYTES } from "../src/logic.ts";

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
    ...overrides,
  });
}

test("ide-004 review round: teardown uses captured child handle when _serverProcess becomes unreadable after start", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({ withServerProcess: true, ignoreSigterm: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1);
  const proc = client._serverProcess;
  assert.ok(proc);
  // A hostile client can turn its process getter unreadable after startup;
  // teardown must still target the handle captured while it was healthy.
  Object.defineProperty(client, "_serverProcess", {
    configurable: true,
    enumerable: true,
    get() {
      throw new Error("hostile late process getter");
    },
  });
  await ext.deactivate();
  assert.equal(client.disposeCount, 1);
  assert.ok(proc.signals.includes("SIGTERM"), "captured child must receive SIGTERM");
  assert.ok(proc.signals.includes("SIGKILL"), "captured child must escalate to SIGKILL");
  assert.equal(vscode.__state().killedProcesses, 1);
});

test("ide-004 review round: teardown uses captured PID when pid getter becomes hostile after start", async () => {
  if (process.platform === "win32") return;
  reset();
  baseConfig();
  const pid = 424246;
  vscode.__setClientBehavior({
    withServerProcess: true,
    ignoreSigterm: true,
    serverProcessPid: pid,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  const proc = client._serverProcess;
  assert.ok(proc);
  Object.defineProperty(proc, "pid", {
    configurable: true,
    get() {
      throw new Error("hostile late pid getter");
    },
  });
  const groupSignals = [];
  const originalKill = process.kill;
  process.kill = function (target, signal) {
    if (target === -pid) {
      groupSignals.push(signal);
      return true;
    }
    return originalKill.call(this, target, signal);
  };
  try {
    await ext.deactivate();
  } finally {
    process.kill = originalKill;
  }
  assert.equal(client.disposeCount, 1);
  assert.ok(proc.signals.includes("SIGTERM"));
  assert.ok(proc.signals.includes("SIGKILL"));
  assert.ok(groupSignals.includes("SIGTERM"), "captured PID must receive process-group SIGTERM");
  assert.ok(groupSignals.includes("SIGKILL"), "captured PID must receive process-group SIGKILL");
});

test("ide-004 review round: post-SIGKILL readable exit retries process-group cleanup", async () => {
  if (process.platform === "win32") return;
  reset();
  baseConfig();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);

  const pid = 424247;
  let exitCode = null;
  let signalCode = null;
  const proc = {
    pid,
    get exitCode() {
      return exitCode;
    },
    get signalCode() {
      return signalCode;
    },
    killed: false,
    kill(signal = "SIGTERM") {
      this.signals.push(signal);
      if (signal === "SIGKILL") {
        exitCode = 0;
        signalCode = "SIGKILL";
      }
      return true;
    },
    signals: [],
    once() {},
    removeListener() {},
  };
  client._serverProcess = proc;

  const groupSignals = [];
  let sigkillAttempts = 0;
  const originalKill = process.kill;
  process.kill = function (target, signal) {
    if (target === -pid) {
      if (signal === "SIGKILL") {
        sigkillAttempts += 1;
        if (sigkillAttempts === 1) throw new Error("transient group signal failure");
      }
      groupSignals.push(signal);
      return true;
    }
    return originalKill.call(this, target, signal);
  };
  try {
    const started = Date.now();
    await ext.deactivate();
    assert.ok(Date.now() - started < 1000, "teardown must stay bounded");
  } finally {
    process.kill = originalKill;
  }
  assert.equal(sigkillAttempts, 2, "missed process group must be retried after readable SIGKILL exit");
  assert.deepEqual(groupSignals, ["SIGTERM", "SIGKILL"]);
  assert.equal(client.disposeCount, 1);
});

test("ide-004 review round: bounded reader constructor rejects invalid frame caps", () => {
  const stream = new PassThrough();
  for (const bad of [0, -1, 1.5, NaN, Infinity, MAX_LSP_RESPONSE_BYTES + 1]) {
    assert.throws(
      () => new BoundedStreamMessageReader(stream, bad),
      /invalid bounded message size limit/,
      `maxBytes ${String(bad)} must be rejected`,
    );
  }
});
