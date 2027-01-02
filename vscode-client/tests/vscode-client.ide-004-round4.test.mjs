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

function baseConfig(overrides = {}) {
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
    ...overrides,
  });
}

test("round4: post-start client states other than Running fail closed", async () => {
  for (const runningStateValue of [0, 3, 5, -1]) {
    reset();
    baseConfig();
    vscode.__setClientBehavior({ withServerProcess: true, runningStateValue });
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
      `client state ${runningStateValue} is not Running and must be finalized`,
    );
    const event = vscode.__makeSaveEvent(
      vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
    );
    vscode.__fireWillSave(event);
    assert.equal(event.waitUntilPromise, undefined);
  }
});

test("round4: startup fails closed when only the process error hook cannot attach", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({ withServerProcess: true, throwOnOnceEvent: "error" });
  const originalError = console.error;
  console.error = () => {};
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    console.error = originalError;
  }
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 0, "missing error hook must prevent spawn");
  assert.equal(client.disposeCount, 1);
  assert.equal(vscode.__state().killedProcesses, 1);
  const event = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
});

test("round4: stop fallback cancels on hung stop and still applies valid formatting beforehand", async () => {
  reset();
  baseConfig({ stopTimeoutMs: 30000 });
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  const context = vscode.__makeContext();
  await ext.activate(context);
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1);
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" },
  ];
  const event = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(event);
  const edits = await event.waitUntilPromise;
  assert.equal(edits.length, 1, "running server must apply valid edits");
  assert.equal(edits[0].newText, "ok");
  assert.equal(edits[0].range.start.character, 0);
  assert.equal(edits[0].range.end.character, 2);

  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 1000, "hanging stop must be cancelled promptly on deactivate");
  assert.equal(client.stopCount, 1);
  assert.equal(client.disposeCount, 1);
  assert.ok(client._serverProcess.signals.includes("SIGTERM"));
  assert.ok(client._serverProcess.signals.includes("SIGKILL"));
  assert.equal(client._serverProcess.signalCode, "SIGKILL");
});

test("round4: revoked machine-config proxy and throwing args getter block spawn", async () => {
  reset();
  baseConfig();
  const originalGetConfiguration = vscode.workspace.getConfiguration;
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  vscode.workspace.getConfiguration = () => revoked.proxy;
  const originalError = console.error;
  console.error = () => {};
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    console.error = originalError;
    vscode.workspace.getConfiguration = originalGetConfiguration;
  }
  assert.equal(vscode.__state().createdClients.length, 0);
  assert.equal(vscode.__state().startCalls, 0);

  reset();
  baseConfig();
  const args = ["lsp"];
  Object.defineProperty(args, "0", {
    configurable: true,
    get() {
      throw new Error("hostile args getter");
    },
  });
  vscode.__setConfig({ ...vscode.__state().config, "server.args": args });
  console.error = () => {};
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    console.error = originalError;
  }
  assert.equal(vscode.__state().createdClients.length, 0);
  assert.equal(vscode.__state().startCalls, 0);
});
