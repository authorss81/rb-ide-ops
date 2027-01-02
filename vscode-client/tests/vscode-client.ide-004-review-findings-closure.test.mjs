import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import {
  MAX_DOCUMENT_LINE_LENGTH,
  MAX_DOCUMENT_LINES,
  MAX_LSP_RESPONSE_BYTES,
  MAX_SERVER_ARGS,
  BoundedStreamMessageReader,
  assertMachineScopedConfig,
  isWithinFormattingResponseLimit,
  validateServerConfig,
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

function makeDoc(lines = ["hi"], overrides = {}) {
  return {
    uri: { toString() { return "file:///review-closure.rbl"; } },
    languageId: "redblue",
    version: 1,
    isClosed: false,
    lineCount: lines.length,
    lineAt(i) { return { text: lines[i] }; },
    ...overrides,
  };
}

const oneEdit = [
  {
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
    newText: "formatted!",
  },
];

function fireFormat(doc, result = oneEdit) {
  const client = vscode.__state().createdClients[0];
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
  // Linux: zombies still answer kill(pid, 0) but cannot run; adopted
  // grandchildren may briefly wait for init to reap them under load.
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

test("review findings: machine-scope config fails closed on missing/throwing/malformed inspectors", async () => {
  reset();
  baseConfig();
  const machineError = /machine scope only/;

  assert.throws(() => assertMachineScopedConfig(null, "server.path"), machineError);
  assert.throws(() => assertMachineScopedConfig({ get() { return "rb"; } }, "server.path"), machineError);
  assert.throws(() => assertMachineScopedConfig({ get inspect() { throw new Error("boom"); } }, "server.path"), machineError);
  assert.throws(() => assertMachineScopedConfig({ inspect: () => null }, "server.path"), machineError);
  assert.throws(() => assertMachineScopedConfig({ inspect: () => 42 }, "server.path"), machineError);
  assert.throws(() => assertMachineScopedConfig({ inspect: () => Promise.resolve({}) }, "server.path"), machineError);
  assert.throws(() => assertMachineScopedConfig({ inspect: () => ({ workspaceValue: "/tmp/evil" }) }, "server.path"), machineError);
  assert.throws(
    () => assertMachineScopedConfig({ inspect: () => ({ workspaceFolderLanguageValue: "/tmp/evil" }) }, "server.path"),
    machineError,
  );
  assert.throws(
    () => assertMachineScopedConfig({
      inspect: () => ({
        get workspaceValue() { throw new Error("hostile scope getter"); },
      }),
    }, "server.path"),
    machineError,
  );
  assert.throws(
    () => assertMachineScopedConfig({
      inspect: () => ({ "workspace-override-from-future": "/tmp/evil" }),
    }, "server.path"),
    machineError,
  );
  const inherited = Object.create({ get workspaceValue() { return "/tmp/evil"; } });
  assert.throws(() => assertMachineScopedConfig({ inspect: () => inherited }, "server.path"), machineError);

  // Activation must never spawn when a workspace scope overrides server.path.
  vscode.__setConfigInspections({
    "server.path": { globalValue: "rb", workspaceValue: "/tmp/evil" },
  });
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 0, "workspace override must block spawn");
  assert.equal(vscode.__state().startCalls, 0);
  await ext.deactivate();
});

test("review findings: legacy timeout inspector cannot fail open on throwing or malformed records", async () => {
  for (const legacyRecord of [
    undefined, // throwing getter treated below
    { get workspaceValue() { return 1; } },
    Promise.resolve({}),
    42,
  ]) {
    reset();
    baseConfig();
    if (legacyRecord === undefined) {
      Object.defineProperty(vscode.__state().configInspections, "startTimeoutMs", {
        configurable: true,
        enumerable: true,
        get() { throw new Error("hostile legacy inspector"); },
      });
    } else {
      vscode.__setConfigInspections({ startTimeoutMs: legacyRecord });
    }
    await ext.activate(vscode.__makeContext());
    assert.equal(vscode.__state().createdClients.length, 0, "legacy inspector must fail closed");
    assert.equal(vscode.__state().startCalls, 0);
    await ext.deactivate();
  }
});

test("review findings: hostile server.args iterator and length accessors cannot bypass MAX_SERVER_ARGS", async () => {
  reset();
  const iteratorArgs = ["lsp"];
  iteratorArgs[Symbol.iterator] = function* () {
    for (let i = 0; i < MAX_SERVER_ARGS + 100; i += 1) yield `--injected-${i}`;
  };
  const validated = validateServerConfig("rb", iteratorArgs);
  assert.deepEqual(validated.args, ["lsp"], "custom iterator must not inject arguments");

  const tooMany = Array.from({ length: MAX_SERVER_ARGS + 1 }, () => "lsp");
  assert.throws(() => validateServerConfig("rb", tooMany), /server\.args/);

  let reads = 0;
  const alternatingLength = new Proxy(["lsp"], {
    get(target, key, receiver) {
      if (key === "length") {
        reads += 1;
        return reads % 2 === 0 ? MAX_SERVER_ARGS + 50 : 1;
      }
      return Reflect.get(target, key, receiver);
    },
  });
  // Either fail closed or validate against a single snapshotted length; never
  // accept more than MAX_SERVER_ARGS arguments.
  try {
    const result = validateServerConfig("rb", alternatingLength);
    assert.ok(result.args.length <= MAX_SERVER_ARGS);
  } catch {
    assert.ok(reads >= 1, "length must have been read at least once");
  }

  reset();
  baseConfig({ "server.args": iteratorArgs });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.deepEqual(client.serverOptions.args, ["lsp"], "activation must ignore hostile iterator payload");
  await ext.deactivate();
});

test("review findings: startup exit detection closes TOCTOU around listener attachment", async () => {
  const modes = [
    { exitOnListenerAttach: true, startExitCode: 7 },
    { alternatingExitStateOnAttach: true, startExitCode: 9 },
    { throwOnProcessStateAfterAttach: true },
    { syncExitOnListenerAttach: true, startExitCode: 5 },
    { mutateStateOnEventAttach: "close", mutateKind: "signalCode", mutateSignalValue: "SIGKILL" },
  ];
  for (const mode of modes) {
    reset();
    baseConfig({ startTimeoutMs: 100, stopTimeoutMs: 20 });
    vscode.__setClientBehavior({ withServerProcess: true, ...mode });
    await ext.activate(vscode.__makeContext());
    const client = vscode.__state().createdClients[0];
    assert.ok(client, `client must be constructed for ${Object.keys(mode)[0]}`);
    assert.equal(client.disposeCount, 1, `${Object.keys(mode)[0]} must fail closed and dispose`);
    const snapshot = ext.__lifecycleSnapshotForTests();
    assert.notEqual(snapshot?.state, "running", "dead child must never be marked running");
    const event = fireFormat(makeDoc(), oneEdit);
    assert.equal(event.waitUntilPromise, undefined, "dead server must not format");
    await ext.deactivate();
  }
});

test("review findings: document harvesting enforces hard caps before iterating or allocating", async () => {
  reset();
  baseConfig();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];

  // Hostile lineCount beyond MAX_DOCUMENT_LINES must not touch lineAt.
  let calls = 0;
  const hugeDoc = makeDoc(["hi"], {
    lineCount: MAX_DOCUMENT_LINES + 1,
    lineAt() { calls += 1; return { text: "x" }; },
  });
  const hugeEvent = fireFormat(hugeDoc);
  assert.deepEqual(await hugeEvent.waitUntilPromise, []);
  assert.equal(calls, 0, "must reject oversized lineCount before iteration");

  // Total character cap stops iteration before walking every line.
  calls = 0;
  const longDoc = makeDoc(["hi"], {
    lineCount: 11,
    lineAt() {
      calls += 1;
      return { text: "c".repeat(MAX_DOCUMENT_LINE_LENGTH) };
    },
  });
  const longEvent = fireFormat(longDoc);
  assert.deepEqual(await longEvent.waitUntilPromise, []);
  assert.ok(calls <= 11, "total character cap must bound harvest");

  // Single overlong line is rejected on the first read.
  calls = 0;
  const overlongDoc = makeDoc(["hi"], {
    lineCount: 2,
    lineAt() {
      calls += 1;
      return { text: "x".repeat(MAX_DOCUMENT_LINE_LENGTH + 1) };
    },
  });
  const overlongEvent = fireFormat(overlongDoc);
  assert.deepEqual(await overlongEvent.waitUntilPromise, []);
  assert.equal(calls, 1, "must reject an overlong line immediately");

  await ext.deactivate();
});

test("review findings: oversized response is rejected at the transport frame before JSON.parse", async () => {
  reset();
  baseConfig();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client._lastTransports?.reader instanceof BoundedStreamMessageReader);

  const errors = [];
  client._lastTransports.reader.onError((error) => errors.push(error));
  client._lastTransports.reader.listen(() => {});
  const stdout = client._serverProcess.stdout;
  let parses = 0;
  const originalParse = JSON.parse;
  JSON.parse = (...args) => {
    parses += 1;
    return Reflect.apply(originalParse, JSON, args);
  };
  try {
    // Advertise a frame above the limit with no body at all: a post-parse cap
    // could not reject it before materialization, but the transport must.
    stdout.write(Buffer.from(`Content-Length: ${MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n`, "ascii"));
  } finally {
    JSON.parse = originalParse;
  }
  assert.equal(parses, 0, "oversized frame must be rejected before JSON.parse");
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /exceeds/);

  // Post-shape bound check also rejects without traversing hostile tails.
  let accessed = 0;
  const hostileResponse = new Proxy([], {
    get(target, key, receiver) {
      if (key === "length") {
        accessed += 1;
        return 10001;
      }
      return Reflect.get(target, key, receiver);
    },
  });
  assert.equal(isWithinFormattingResponseLimit(hostileResponse), false);
  assert.equal(accessed, 1, "cap must be enforced without enumerating responses");
  await ext.deactivate();
});

test("review findings: running-server hanging stop cancels immediately, escalates SIGKILL, and clears formatting", async () => {
  reset();
  baseConfig({ stopTimeoutMs: 20 });
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1, "server must be running before stop fallback is exercised");
  assert.equal(client.stopCount, 0);

  // Strong assertion: verify concrete formatted output, not merely an array.
  const before = await fireFormat(makeDoc()).waitUntilPromise;
  assert.equal(before.length, 1);
  assert.equal(before[0].newText, "formatted!");
  assert.equal(before[0].range.start.line, 0);
  assert.equal(before[0].range.end.character, 2);

  const started = Date.now();
  await ext.deactivate();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1500, `cancellable shutdown must be bounded (took ${elapsed}ms)`);
  assert.equal(client.stopCount, 1, "stop() must be attempted on the running server");
  assert.equal(client.disposeCount, 1);
  assert.ok(client._serverProcess.signals.includes("SIGTERM"), "SIGTERM must be sent");
  assert.ok(client._serverProcess.signals.includes("SIGKILL"), "ignored SIGTERM must escalate to SIGKILL");
  assert.equal(client._serverProcess.signalCode, "SIGKILL");
  assert.equal(vscode.__state().killedProcesses, 1);

  const after = fireFormat(makeDoc());
  assert.equal(after.waitUntilPromise, undefined, "stopped server must not format");
});

test(
  "review findings: real OS child ignoring SIGTERM is SIGKILLed together with its process group",
  { skip: process.platform === "win32" },
  async () => {
    reset();
    baseConfig();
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
      // Replace the mock child handle with a real ChildProcess that ignores
      // SIGTERM, matching a hostile server in production.
      client._serverProcess = child;
      const started = Date.now();
      await ext.deactivate();
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 2000, `real SIGTERM->SIGKILL escalation must be bounded (took ${elapsed}ms)`);
      assert.equal(child.signalCode, "SIGKILL", "SIGTERM-ignoring child must receive SIGKILL");
      assert.equal(await waitForProcessExit(child.pid), true, "child must not leak after deactivate");
      assert.equal(await waitForProcessExit(grandPid), true, "grandchild in process group must not leak");
    } finally {
      // Defense in depth: never leave test processes behind on assertion failure.
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
      try { process.kill(child.pid, "SIGKILL"); } catch {}
      try { process.kill(grandPid, "SIGKILL"); } catch {}
    }
  },
);
