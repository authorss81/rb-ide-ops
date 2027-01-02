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

const oneEdit = [
  {
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
    newText: "ok",
  },
];

test("ide-004 final: disposal subscription cancels hanging stop, escalates SIGKILL, and clears formatting", async () => {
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
    hangStop: true,
    ignoreSigterm: true,
    killReturnsFalse: true,
    hostileMethodCallBind: true,
    withServerProcess: true,
  });
  const context = vscode.__makeContext();
  await ext.activate(context);
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1);
  assert.equal(client.stopCount, 0);

  client.nextFormatResult = oneEdit;
  const before = vscode.__makeSaveEvent(vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }));
  vscode.__fireWillSave(before);
  const beforeEdits = await before.waitUntilPromise;
  assert.equal(beforeEdits.length, 1);
  assert.equal(beforeEdits[0].newText, "ok");
  assert.equal(beforeEdits[0].range.end.character, 2);

  const started = Date.now();
  for (const disposable of context.subscriptions) {
    if (disposable && typeof disposable.dispose === "function") {
      try { disposable.dispose(); } catch {}
    }
  }
  await ext.deactivate();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1500, `disposal-driven shutdown must stay bounded (took ${elapsed}ms)`);
  assert.equal(client.disposeCount, 1);
  const signals = client._serverProcess.signals;
  assert.ok(signals.includes("SIGTERM"), "SIGTERM must be attempted");
  assert.ok(signals.includes("SIGKILL"), "ignored SIGTERM must escalate to SIGKILL");
  assert.equal(signals.indexOf("SIGTERM") < signals.indexOf("SIGKILL"), true);
  assert.equal(vscode.__state().unhandledProcessErrors, 0);

  const after = vscode.__makeSaveEvent(vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hi"] }));
  vscode.__fireWillSave(after);
  assert.equal(after.waitUntilPromise, undefined, "stopped server must not format");
});

test("ide-004 final: process exit raced during error-hook attach still fails startup closed", async () => {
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
    withServerProcess: true,
    mutateStateOnEventAttach: "error",
    mutateKind: "signalCode",
    mutateSignalValue: "SIGKILL",
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.disposeCount, 1, "client must be disposed when process exited during hook install");
  assert.equal(client.stopCount, 0, "never-started/running server must not take the start-stop fallback");
  const snapshot = ext.__lifecycleSnapshotForTests();
  assert.notEqual(snapshot?.state, "running", "dead child must never be marked running");
  const event = vscode.__makeSaveEvent(vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }));
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "dead server must not format");
  await ext.deactivate();
});
