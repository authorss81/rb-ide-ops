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

function waitDead(pid, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const check = () => {
      try {
        process.kill(pid, 0);
      } catch (error) {
        if (error?.code === "ESRCH") return resolve(true);
      }
      if (Date.now() >= deadline) return resolve(false);
      setTimeout(check, 20);
    };
    check();
  });
}

test("edge hardening: parent exiting on SIGTERM still SIGKILLs SIGTERM-ignoring grandchild", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];

  const script = `
    const { spawn } = require("node:child_process");
    const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{}); setInterval(()=>{}, 1000);"], {
      stdio: "ignore",
    });
    process.stdout.write(JSON.stringify({ parent: process.pid, child: child.pid }) + "\\n");
    process.on("SIGTERM", () => process.exit(0));
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ["-e", script], {
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "ignore"],
  });
  let pids;
  try {
    pids = await new Promise((resolve, reject) => {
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

    client._serverProcess = child;
    const started = Date.now();
    await ext.deactivate();
    assert.ok(Date.now() - started < 1500, "teardown must stay bounded");
    assert.ok(await waitDead(pids.parent), "parent server process must be gone");
    assert.ok(
      await waitDead(pids.child),
      "grandchild in the server process group must not outlive teardown even when parent exits on SIGTERM",
    );
  } finally {
    try {
      if (pids && process.platform !== "win32") process.kill(-pids.parent, "SIGKILL");
    } catch {}
    try {
      if (pids) process.kill(pids.parent, "SIGKILL");
    } catch {}
    try {
      if (pids) process.kill(pids.child, "SIGKILL");
    } catch {}
  }
});

test("edge hardening: exit occurring while close listener attaches is caught by post-attach recheck", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  vscode.__setClientBehavior({
    deferServerProcess: true,
    withServerProcess: true,
    mutateStateOnEventAttach: "close",
    mutateKind: "exitCode",
    mutateExitCodeValue: 23,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1);
  assert.equal(client.disposeCount, 1, "client whose child exited during hook attach must be disposed");
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "dead server must never be used for formatting");
});

test("edge hardening: running restart with hanging stop and ignored SIGTERM replaces only after cleanup", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 20,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const first = vscode.__state().createdClients[0];
  assert.equal(first.startCount, 1);
  const started = Date.now();
  await vscode.__runCommand("redblue.restartServer");
  assert.ok(Date.now() - started < 2000, "restart must stay bounded despite ignored SIGTERM and hanging stop");
  assert.equal(first.stopCount, 1);
  assert.equal(first.disposeCount, 1);
  assert.ok(first._serverProcess.signals.includes("SIGTERM"));
  assert.ok(first._serverProcess.signals.includes("SIGKILL"));
  assert.equal(vscode.__state().killedProcesses, 1);
  assert.equal(vscode.__state().createdClients.length, 2, "replacement server must be started");
  const second = vscode.__state().createdClients[1];
  second.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" },
  ];
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  const edits = await event.waitUntilPromise;
  assert.equal(edits.length, 1);
  assert.equal(edits[0].newText, "ok");
  await ext.deactivate();
});

test("edge hardening: hostile args iterator is never invoked and non-string/symbol keys cannot widen argv", () => {
  return import("../src/logic.ts").then((logic) => {
    let iteratorAccessed = false;
    const args = ["lsp"];
    Object.defineProperty(args, Symbol.iterator, {
      configurable: true,
      get() {
        iteratorAccessed = true;
        return function* () {
          for (let i = 0; i < 100000; i += 1) yield "x";
        };
      },
    });
    const parsed = logic.validateServerConfig("rb", args, 100, 100);
    assert.deepEqual(parsed.args, ["lsp"]);
    assert.equal(iteratorAccessed, false, "validation must snapshot indexed entries without touching Symbol.iterator");

    const over = new Proxy(["ok"], {
      get(target, prop, receiver) {
        if (prop === "length") return logic.MAX_SERVER_ARGS + 1;
        return Reflect.get(target, prop, receiver);
      },
    });
    assert.throws(
      () => logic.validateServerConfig("rb", over, 100, 100),
      /server\.args must be an array of strings/,
    );
  });
});
