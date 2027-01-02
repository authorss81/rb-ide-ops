import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const {
  assertMachineScopedConfig,
  assertMachineScopedInspectionRecord,
} = await import("../src/logic.ts");

function reset() {
  vscode.__reset();
  ext.__resetForTests();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
}

test("review fixes: alternating legacy evaluator cannot hide a workspace override", async () => {
  reset();
  let legacyInspections = 0;
  const originalGetConfiguration = vscode.workspace.getConfiguration;
  vscode.workspace.getConfiguration = () => ({
    get(key, def) {
      const cfg = vscode.__state().config;
      return Object.prototype.hasOwnProperty.call(cfg, key) ? cfg[key] : def;
    },
    inspect(key) {
      if (key === "stopTimeoutMs") {
        legacyInspections += 1;
        // First snapshot exposes the workspace override, later calls clean:
        // validating a re-inspected record would fail open.
        return legacyInspections === 1 ? { workspaceValue: 50 } : { key };
      }
      return { key };
    },
  });
  const originalError = console.error;
  console.error = () => {};
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    console.error = originalError;
    vscode.workspace.getConfiguration = originalGetConfiguration;
  }
  assert.ok(legacyInspections >= 1);
  assert.equal(vscode.__state().createdClients.length, 0, "workspace override must block spawn");
  assert.equal(vscode.__state().startCalls, 0);
});

test("review fixes: workspace-named accessors fail closed even when they currently return undefined", () => {
  const inspected = {};
  Object.defineProperty(inspected, "workspaceValue", {
    configurable: true,
    enumerable: true,
    get() {
      return undefined;
    },
  });
  assert.throws(
    () => assertMachineScopedInspectionRecord("server.path", inspected),
    /machine scope only/,
  );
  assert.throws(
    () => assertMachineScopedConfig({ inspect: () => inspected }, "server.path"),
    /machine scope only/,
  );
});

test("review fixes: running server hanging stop exercises real timeout path via restart and SIGKILL", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 40,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const first = vscode.__state().createdClients[0];
  assert.ok(first);
  assert.equal(first.startCount, 1, "server must be running before stop timeout fallback");
  assert.equal(first.stopCount, 0);

  const started = Date.now();
  await vscode.__runCommand("redblue.restartServer");
  const elapsed = Date.now() - started;
  // Restart does not mark the extension disposed, so stopServer must actually
  // wait for stopTimeoutMs before force-finalizing and escalating SIGKILL.
  assert.ok(elapsed >= 30, `restart must exercise the configured stop timeout (${elapsed}ms)`);
  assert.ok(elapsed < 2000, `restart teardown must stay bounded (${elapsed}ms)`);
  assert.equal(first.stopCount, 1, "stop must be attempted on the hanging server");
  assert.equal(first.disposeCount, 1);
  assert.ok(first._serverProcess.signals.includes("SIGTERM"));
  assert.ok(first._serverProcess.signals.includes("SIGKILL"));
  assert.equal(first._serverProcess.signalCode, "SIGKILL");
  assert.equal(vscode.__state().killedProcesses, 1);

  const second = vscode.__state().createdClients[1];
  assert.ok(second, "replacement server must start after forced teardown");
  assert.equal(second.startCount, 1);
  second.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" },
  ];
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  const edits = await event.waitUntilPromise;
  assert.equal(edits.length, 1);
  assert.equal(edits[0].newText, "ok");

  // Leave the replacement in a clean non-hanging behavior for final teardown.
  vscode.__setClientBehavior({ withServerProcess: true });
  await ext.deactivate();
  assert.equal(second.disposeCount, 1);
  assert.equal(vscode.__state().killedProcesses, 2);
});
