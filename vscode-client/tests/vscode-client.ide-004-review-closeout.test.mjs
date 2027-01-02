import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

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
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
}

for (const [label, behavior] of [
  ["throwing initial reader getter", { hostileTransportReaderGetter: true }],
  ["throwing post-assignment reader verification", { hostileTransportReaderVerification: true }],
]) {
  test(`extension: fail-closed bounded transport cleans up when ${label} throws`, async () => {
    reset();
    baseConfig();
    vscode.__setClientBehavior({ withServerProcess: true, ...behavior });
    const originalError = console.error;
    console.error = () => {};
    try {
      await ext.activate(vscode.__makeContext());
    } finally {
      console.error = originalError;
    }
    const client = vscode.__state().createdClients[0];
    assert.ok(client, "client must have been constructed");
    assert.equal(client.disposeCount, 1, "client must be disposed after transport cap failure");
    assert.equal(client.startCount, 0, "server start must not complete without a bounded reader");
    const lifecycle = ext.__lifecycleSnapshotForTests();
    assert.equal(lifecycle.state, "stopped");
    assert.equal(lifecycle.generation, 0);
    const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
    const event = vscode.__makeSaveEvent(doc);
    vscode.__fireWillSave(event);
    assert.equal(event.waitUntilPromise, undefined, "failed server must not format");
    await ext.deactivate();
    assert.equal(vscode.__state().createdClients.length, 1);
  });
}
