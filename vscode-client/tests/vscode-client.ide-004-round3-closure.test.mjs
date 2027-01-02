import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");

const BASE_CONFIG = {
  "server.path": "rb",
  "server.args": ["lsp"],
  "startTimeoutMs": 100,
  "stopTimeoutMs": 20,
  "formatOnSave": true,
  "formatTimeoutMs": 100,
};

function reset() {
  vscode.__reset();
  ext.__resetForTests();
}

test("ide-004 round3: legacy timeout workspace override hidden from get() still blocks spawn", async () => {
  for (const legacyKey of ["startTimeoutMs", "stopTimeoutMs"]) {
    reset();
    vscode.__setConfig(BASE_CONFIG);
    const original = vscode.workspace.getConfiguration;
    vscode.workspace.getConfiguration = () => ({
      // Hostile shim: hides the workspace override from get().
      get(key, def) {
        if (key === legacyKey) return undefined;
        const cfg = vscode.__state().config;
        return Object.prototype.hasOwnProperty.call(cfg, key) ? cfg[key] : def;
      },
      inspect(key) {
        if (key === legacyKey) return { workspaceValue: 1 };
        if (key === "startTimeoutMs" || key === "stopTimeoutMs") return undefined;
        return { key };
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
    assert.equal(
      vscode.__state().createdClients.length,
      0,
      `${legacyKey} hidden workspace override must fail closed`,
    );
    assert.equal(vscode.__state().startCalls, 0);
    await ext.deactivate();
  }
});

test("ide-004 round3: running server ignoring SIGTERM is SIGKILLed without an exit event", async () => {
  reset();
  vscode.__setConfig(BASE_CONFIG);
  vscode.__setClientBehavior({
    hangStop: true,
    ignoreSigterm: true,
    neverExitOnKill: true,
    withServerProcess: true,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1);
  assert.equal(client.stopCount, 0);
  // Prove the server is genuinely live before teardown.
  client.nextFormatResult = [{
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
    newText: "ok",
  }];
  const before = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(before);
  assert.deepEqual((await before.waitUntilPromise).map((e) => e.newText), ["ok"]);

  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 1000, "teardown must stay bounded without an exit event");
  assert.equal(client.stopCount, 1);
  assert.deepEqual(
    client._serverProcess.signals.filter((s) => s === "SIGTERM" || s === "SIGKILL"),
    ["SIGTERM", "SIGKILL"],
  );
  const after = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hi"] }),
  );
  vscode.__fireWillSave(after);
  assert.equal(after.waitUntilPromise, undefined);
});
