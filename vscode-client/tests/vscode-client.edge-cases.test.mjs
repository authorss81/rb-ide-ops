import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const {
  BoundedStreamMessageReader,
  MAX_LSP_RESPONSE_BYTES,
} = await import("../src/logic.ts");

function reset() {
  vscode.__reset();
  ext.__resetForTests();
}

function baseConfig() {
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
}

test("edge: workspace overrides of every machine-scoped timeout key block spawn", async () => {
  const keys = [
    "server.startTimeoutMs",
    "server.stopTimeoutMs",
    "startTimeoutMs",
    "stopTimeoutMs",
  ];
  for (const key of keys) {
    reset();
    baseConfig();
    vscode.__setConfigInspections({ [key]: { workspaceValue: 1 } });
    await ext.activate(vscode.__makeContext());
    assert.equal(vscode.__state().createdClients.length, 0, `${key} workspace override must not spawn`);
    assert.equal(vscode.__state().startCalls, 0, `${key} workspace override must not start`);
  }
});

test("edge: machine-scoped timeout overrides in workspace-folder and language scopes also fail closed", async () => {
  const scopes = [
    ["server.startTimeoutMs", "workspaceFolderValue"],
    ["server.stopTimeoutMs", "workspaceLanguageValue"],
    ["startTimeoutMs", "workspaceFolderLanguageValue"],
  ];
  for (const [key, scope] of scopes) {
    reset();
    baseConfig();
    vscode.__setConfigInspections({ [key]: { [scope]: 1 } });
    await ext.activate(vscode.__makeContext());
    assert.equal(vscode.__state().createdClients.length, 0, `${key}/${scope} must not spawn`);
    assert.equal(vscode.__state().startCalls, 0, `${key}/${scope} must not start`);
  }
});

test("edge: bounded transport refuses invalid max-byte limits", () => {
  const readable = {
    on() {},
    removeListener() {},
    destroy() {},
  };
  for (const maxBytes of [0, -1, 1.5, NaN, Infinity, MAX_LSP_RESPONSE_BYTES + 1]) {
    assert.throws(
      () => new BoundedStreamMessageReader(readable, maxBytes),
      /invalid bounded message size limit/,
      `maxBytes=${String(maxBytes)} must be rejected`,
    );
  }
});

test("edge: stop failure plus ignored SIGTERM still escalates to SIGKILL on deactivate", async () => {
  reset();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 20,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
  vscode.__setClientBehavior({
    failStop: true,
    ignoreSigterm: true,
    withServerProcess: true,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1);
  assert.equal(client.stopCount, 0);

  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 1500, "teardown must remain bounded after sync stop failure");
  assert.equal(client.stopCount, 1);
  assert.equal(client.disposeCount, 1);
  assert.ok(client._serverProcess.signals.includes("SIGTERM"));
  assert.ok(client._serverProcess.signals.includes("SIGKILL"));
  assert.equal(client._serverProcess.signalCode, "SIGKILL");
  assert.equal(vscode.__state().killedProcesses, 1);

  const event = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "dead server must not format");
});
