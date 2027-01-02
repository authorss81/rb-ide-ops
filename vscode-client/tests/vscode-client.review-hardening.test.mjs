import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { spawn } from "node:child_process";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");

function reset() {
  vscode.__reset();
  ext.__resetForTests();
}

function baseConfig() {
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 20,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
}

function isGone(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error?.code === "ESRCH";
  }
}

async function waitGone(pid, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isGone(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return isGone(pid);
}

test("extension: machine-scope inspector failures never spawn a server", async () => {
  const inspectors = [
    ["missing inspect", () => undefined],
    ["non-function inspect", () => ({ inspect: 42 })],
    ["non-record inspect result", () => ({ inspect: () => null })],
    ["thenable inspect result", () => ({ inspect: () => ({ then() {} }) })],
    ["workspace override", () => ({ inspect: (key) => ({ [key]: "rb", workspaceValue: "/tmp/evil" }) })],
    ["workspaceFolder override", () => ({ inspect: () => ({ workspaceFolderValue: "/tmp/evil" }) })],
  ];
  for (const [label, makeConfig] of inspectors) {
    reset();
    baseConfig();
    const original = vscode.workspace.getConfiguration;
    vscode.workspace.getConfiguration = () => {
      const custom = makeConfig();
      return {
        get(key, def) {
          const cfg = vscode.__state().config;
          return Object.prototype.hasOwnProperty.call(cfg, key) ? cfg[key] : def;
        },
        inspect: custom.inspect,
      };
    };
    try {
      await ext.activate(vscode.__makeContext());
    } finally {
      vscode.workspace.getConfiguration = original;
    }
    assert.equal(vscode.__state().createdClients.length, 0, `${label} must not create a client`);
    assert.equal(vscode.__state().startCalls, 0, `${label} must not spawn`);
    const event = vscode.__makeSaveEvent(
      vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
    );
    vscode.__fireWillSave(event);
    assert.equal(event.waitUntilPromise, undefined, `${label} must not enable formatting`);
  }
});

test("extension: server.args custom iterator cannot bypass MAX_SERVER_ARGS or inject entries", async () => {
  // Declared length is in-bounds, but the iterator yields a huge argument list.
  const iteratorArgs = ["lsp"];
  iteratorArgs[Symbol.iterator] = function* () {
    for (let i = 0; i < 5000; i += 1) yield `--injected-${i}`;
  };
  reset();
  baseConfig();
  vscode.__setConfig({ ...vscode.__state().config, "server.args": iteratorArgs });
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().startCalls, 1, "bounded indexed args must still start");
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.deepEqual(client.serverOptions.args, ["lsp"], "custom iterator payload must be ignored");
  assert.equal(client.serverOptions.options.shell, false);
  await ext.deactivate();

  // Declared length above the cap fails closed without spawning, even when the
  // iterator would yield only a single benign argument.
  const shortIteratorArgs = Object.assign(new Array(257), {
    [Symbol.iterator]: function* () { yield "lsp"; },
  });
  reset();
  baseConfig();
  vscode.__setConfig({ ...vscode.__state().config, "server.args": shortIteratorArgs });
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 0, "over-cap args length must not spawn");
  assert.equal(vscode.__state().startCalls, 0);
});

test("extension: running server with hanging stop and real SIGTERM-ignoring child is SIGKILLed", async () => {
  if (process.platform === "win32") return;
  reset();
  baseConfig();
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1, "server must be running before hanging stop");
  assert.equal(client.stopCount, 0);

  // Prove formatting works while the server is alive (no-op regressions fail).
  client.nextFormatResult = [{
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
    newText: "formatted!",
  }];
  const before = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(before);
  const beforeEdits = await before.waitUntilPromise;
  assert.equal(beforeEdits.length, 1, "live server must return formatting edits");
  assert.equal(beforeEdits[0].newText, "formatted!");

  const script = `
    const { spawn } = require("node:child_process");
    process.on("SIGTERM", () => {});
    const grandchild = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{}); setInterval(()=>{}, 1000);"], {
      stdio: "ignore",
    });
    process.stdout.write(JSON.stringify({ parent: process.pid, child: grandchild.pid }) + "\\n");
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ["-e", script], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const pids = await new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => reject(new Error("child did not report pids")), 5000);
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline >= 0) {
        clearTimeout(timer);
        try {
          resolve(JSON.parse(buffer.slice(0, newline)));
        } catch (error) {
          reject(error);
        }
      }
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  const exited = new Promise((resolve) => child.once("exit", resolve));

  try {
    client._serverProcess = child;
    const started = Date.now();
    await ext.deactivate();
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1500, `hanging stop must be bounded, took ${elapsed}ms`);
    assert.equal(client.stopCount, 1, "stop must be attempted on the running server");
    assert.equal(client.disposeCount, 1);
    await Promise.race([
      exited,
      new Promise((_, reject) => setTimeout(() => reject(new Error("child survived SIGKILL escalation")), 3000)),
    ]);
    assert.equal(child.signalCode, "SIGKILL", "ignored SIGTERM must escalate to SIGKILL");
    assert.ok(await waitGone(pids.child), "SIGTERM-ignoring grandchild must not outlive teardown");

    const after = vscode.__makeSaveEvent(
      vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
    );
    vscode.__fireWillSave(after);
    assert.equal(after.waitUntilPromise, undefined, "dead server must not format after stop fallback");
  } finally {
    try { process.kill(-pids.parent, "SIGKILL"); } catch {}
    try { process.kill(pids.parent, "SIGKILL"); } catch {}
    try { process.kill(pids.child, "SIGKILL"); } catch {}
  }
});

test("extension: malformed response shape is rejected before document line harvesting", async () => {
  reset();
  baseConfig();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  let lineAtCalls = 0;
  const originalLineAt = doc.lineAt.bind(doc);
  doc.lineAt = (line) => {
    lineAtCalls += 1;
    return originalLineAt(line);
  };
  const malformed = [
    [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } } }],
    [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: 42 }],
    [{ range: null, newText: "x" }],
    [{ range: { start: { line: -1, character: 0 }, end: { line: 0, character: 0 } }, newText: "x" }],
    [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "x".repeat(262145) }],
  ];
  for (const bad of malformed) {
    doc.version += 1;
    client.nextFormatResult = bad;
    const event = vscode.__makeSaveEvent(doc);
    vscode.__fireWillSave(event);
    assert.deepEqual(await event.waitUntilPromise, []);
  }
  assert.equal(lineAtCalls, 0, "malformed/oversized response must not trigger document harvest");
  await ext.deactivate();
});

test("extension: empty or null formatting responses skip document harvesting", async () => {
  reset();
  baseConfig();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  for (const response of [[], null, undefined]) {
    const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
    let lineAtCalls = 0;
    doc.lineAt = () => {
      lineAtCalls += 1;
      return { text: "hi" };
    };
    client.nextFormatResult = response;
    const event = vscode.__makeSaveEvent(doc);
    vscode.__fireWillSave(event);
    assert.deepEqual(await event.waitUntilPromise, []);
    assert.equal(lineAtCalls, 0, "empty response must not trigger line harvesting");
  }
  await ext.deactivate();
});

test("extension: machine-scope inspector with throwing scope getter fails closed", async () => {
  reset();
  baseConfig();
  const original = vscode.workspace.getConfiguration;
  vscode.workspace.getConfiguration = () => ({
    get(key, def) {
      const cfg = vscode.__state().config;
      return Object.prototype.hasOwnProperty.call(cfg, key) ? cfg[key] : def;
    },
    inspect() {
      return {
        get workspaceValue() {
          throw new Error("hostile workspaceValue getter");
        },
      };
    },
  });
  const originalError = console.error;
  console.error = () => {};
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    console.error = originalError;
    vscode.workspace.getConfiguration = original;
  }
  assert.equal(vscode.__state().createdClients.length, 0);
  assert.equal(vscode.__state().startCalls, 0);
});

test("extension: finalize detaches all observed child listeners after teardown", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({ withServerProcess: true, ignoreSigterm: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  const proc = client._serverProcess;
  assert.equal(proc.__listenerCount("exit"), 1, "running server must observe exit");
  assert.equal(proc.__listenerCount("error"), 1, "running server must observe error");
  assert.equal(proc.__listenerCount("close"), 1, "running server must observe close");
  await ext.deactivate();
  assert.equal(proc.__listenerCount("exit"), 0, "teardown must remove exit observation listeners");
  assert.equal(proc.__listenerCount("error"), 0, "teardown must remove error observation listeners");
  assert.equal(proc.__listenerCount("close"), 0, "teardown must remove close observation listeners");
});

test("extension: startup TOCTOU where exit races post-start listener attach fails closed", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({
    deferServerProcess: true,
    withServerProcess: true,
    exitOnListenerAttach: true,
    exitSignalOnListenerAttach: true,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1, "start resolved before the post-start race");
  assert.equal(client.disposeCount, 1, "post-start exit race must finalize the client");
  const event = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "dead server must never be marked running");
});

test("extension: synchronous exit during listener registration leaves no stale process hooks", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({
    withServerProcess: true,
    syncExitOnListenerAttach: true,
    startExitCode: 9,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  const proc = client._serverProcess;
  assert.equal(client.startCount, 0, "pre-start sync exit must abort before spawning");
  assert.equal(client.disposeCount, 1, "synchronously exited server must be finalized");
  assert.equal(proc.__listenerCount("exit"), 0, "fired exit hook must not remain attached");
  assert.equal(proc.__listenerCount("error"), 0, "no error hook may be attached after finalize");
  assert.equal(proc.__listenerCount("close"), 0, "no close hook may be attached after finalize");
  const event = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "dead server must not format");
});

test("extension: non-numeric client state after start fails closed", async () => {
  for (const stateValue of ["running", null, undefined, NaN, 1.5]) {
    reset();
    baseConfig();
    vscode.__setClientBehavior({ withServerProcess: true, runningStateValue: stateValue });
    const originalError = console.error;
    console.error = () => {};
    try {
      await ext.activate(vscode.__makeContext());
    } finally {
      console.error = originalError;
    }
    const client = vscode.__state().createdClients[0];
    assert.ok(client);
    assert.equal(client.startCount, 1);
    assert.equal(
      client.disposeCount,
      1,
      `non-numeric client state ${String(stateValue)} must fail closed and dispose`,
    );
    const event = vscode.__makeSaveEvent(
      vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
    );
    vscode.__fireWillSave(event);
    assert.equal(event.waitUntilPromise, undefined, "unverifiable state must not format");
  }
});
