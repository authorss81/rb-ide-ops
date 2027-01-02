import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { spawn } from "node:child_process";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");

const BASE_CONFIG = {
  "server.path": "rb",
  "server.args": ["lsp"],
  "startTimeoutMs": 100,
  "stopTimeoutMs": 30,
  "formatOnSave": true,
  "formatTimeoutMs": 100,
};

function reset() {
  vscode.__reset();
  ext.__resetForTests();
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  return predicate();
}

function spawnSigtermIgnoringTree(marker) {
  const script = `
    const { spawn } = require("node:child_process");
    const grand = spawn(
      process.execPath,
      ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
      { stdio: "ignore" },
    );
    process.on("SIGTERM", () => {});
    process.on("SIGINT", () => {});
    if (typeof process.send === "function") {
      process.send({ marker: ${JSON.stringify(marker)}, pid: process.pid, grandPid: grand.pid });
    }
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ["-e", script], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore", "ipc"],
  });
  child.stdout?.resume();
  assert.ok(Number.isSafeInteger(child.pid) && child.pid > 1, "real child pid must be available");
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for process tree ready")), 5000);
    child.once("message", (message) => {
      clearTimeout(timer);
      resolve(message);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`child exited before ready: ${code} ${signal}`));
    });
  });
  return { child, ready };
}

function killTreeBestEffort(child, grandPid) {
  if (Number.isSafeInteger(child?.pid) && child.pid > 1) {
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
    try { process.kill(child.pid, "SIGKILL"); } catch {}
  }
  if (Number.isSafeInteger(grandPid) && grandPid > 1) {
    try { process.kill(grandPid, "SIGKILL"); } catch {}
  }
}

test(
  "ide-004 process-tree: restart escalates a real SIGTERM-ignoring server tree to SIGKILL and keeps replacement running",
  { skip: process.platform === "win32" ? "POSIX process groups" : false },
  async () => {
    reset();
    vscode.__setConfig({ ...BASE_CONFIG });
    const first = spawnSigtermIgnoringTree("first");
    const second = spawnSigtermIgnoringTree("second");
    const firstMeta = await first.ready;
    const secondMeta = await second.ready;
    try {
      assert.equal(firstMeta.pid, first.child.pid);
      assert.equal(secondMeta.pid, second.child.pid);
      assert.ok(isProcessAlive(firstMeta.pid), "first child must be alive before restart");
      assert.ok(isProcessAlive(firstMeta.grandPid), "first grandchild must be alive before restart");
      assert.ok(isProcessAlive(secondMeta.pid), "replacement child must be alive before restart");
      assert.ok(isProcessAlive(secondMeta.grandPid), "replacement grandchild must be alive before restart");

      vscode.__setClientBehavior({
        withServerProcess: true,
        externalServerProcess: [first.child, second.child],
        hangStop: true,
      });

      await ext.activate(vscode.__makeContext());
      const firstClient = vscode.__state().createdClients[0];
      assert.ok(firstClient);
      assert.equal(firstClient.startCount, 1, "first server must be running before restart");
      assert.deepEqual(ext.__lifecycleSnapshotForTests(), { state: "running", generation: 1, exits: 0 });

      // Prove formatting works against the first server before restarting.
      firstClient.nextFormatResult = [
        { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" },
      ];
      const before = vscode.__makeSaveEvent(
        vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
      );
      vscode.__fireWillSave(before);
      const beforeEdits = await before.waitUntilPromise;
      assert.equal(beforeEdits.length, 1);
      assert.equal(beforeEdits[0].newText, "ok");

      const started = Date.now();
      await vscode.__runCommand("redblue.restartServer");
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 2000, `restart must not wait out a hanging stop (took ${elapsed}ms)`);
      assert.equal(firstClient.stopCount, 1, "stop must be attempted on the running server");
      assert.equal(firstClient.disposeCount, 1);
      assert.ok(first.child.signals.includes("SIGTERM"), "SIGTERM must be attempted first");
      assert.ok(first.child.signals.includes("SIGKILL"), "ignored SIGTERM must escalate to SIGKILL");
      assert.ok(
        first.child.signals.indexOf("SIGTERM") < first.child.signals.indexOf("SIGKILL"),
        "SIGKILL escalation must follow SIGTERM",
      );

      assert.equal(
        await waitFor(() => !isProcessAlive(firstMeta.pid) && !isProcessAlive(firstMeta.grandPid)),
        true,
        "first server process tree must be gone after restart",
      );

      assert.equal(vscode.__state().createdClients.length, 2, "restart must create a replacement client");
      const secondClient = vscode.__state().createdClients[1];
      assert.equal(secondClient.startCount, 1, "replacement server must start");
      assert.ok(isProcessAlive(secondMeta.pid), "replacement child must remain alive");
      assert.ok(isProcessAlive(secondMeta.grandPid), "replacement grandchild must remain alive");
      assert.deepEqual(ext.__lifecycleSnapshotForTests(), { state: "running", generation: 2, exits: 1 });

      secondClient.nextFormatResult = [
        { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "bye" },
      ];
      const after = vscode.__makeSaveEvent(
        vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hi"] }),
      );
      vscode.__fireWillSave(after);
      const afterEdits = await after.waitUntilPromise;
      assert.equal(afterEdits.length, 1);
      assert.equal(afterEdits[0].newText, "bye");

      await ext.deactivate();
      assert.equal(secondClient.stopCount, 1);
      assert.equal(secondClient.disposeCount, 1);
      assert.equal(
        await waitFor(() => !isProcessAlive(secondMeta.pid) && !isProcessAlive(secondMeta.grandPid)),
        true,
        "replacement server process tree must be torn down on deactivate",
      );
      assert.equal(ext.__lifecycleSnapshotForTests().state, "stopped");
      assert.equal(vscode.__state().unhandledProcessErrors, 0);
    } finally {
      killTreeBestEffort(first.child, firstMeta.grandPid);
      killTreeBestEffort(second.child, secondMeta.grandPid);
      try { first.child.disconnect?.(); } catch {}
      try { second.child.disconnect?.(); } catch {}
    }
  },
);
