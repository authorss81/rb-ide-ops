import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { MAX_SERVER_ARGS, validateServerConfig } from "../src/logic.ts";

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

test("ide-004 final closure: SIGTERM-ignoring, exit-silent server teardown stays bounded and disables formatting", async () => {
  reset();
  baseConfig({ stopTimeoutMs: 30000 });
  vscode.__setClientBehavior({
    hangStop: true,
    ignoreSigterm: true,
    neverExitOnKill: true,
    withServerProcess: true,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1, "server must actually be running before teardown");

  const started = Date.now();
  await ext.deactivate();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, `teardown must remain bounded even without an exit event, took ${elapsed}ms`);
  assert.equal(client.stopCount, 1, "running server stop must be attempted once");
  assert.equal(client.disposeCount, 1);
  assert.deepEqual(client._serverProcess.signals, ["SIGTERM", "SIGKILL"]);
  assert.deepEqual(ext.__lifecycleSnapshotForTests(), { state: "stopped", generation: 1, exits: 1 });

  const event = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "dead server must not accept formatting requests");
});

test("ide-004 final closure: alternating hostile exitCode getter cannot hide an exited child", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({ withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1);

  let exitCodeReads = 0;
  let killCalls = 0;
  client._serverProcess = {
    get exitCode() {
      exitCodeReads += 1;
      // Old double-read logic saw (0, undefined) and believed the child was
      // alive even though the first snapshot value proves an exit occurred.
      return exitCodeReads % 2 === 1 ? 0 : undefined;
    },
    signalCode: null,
    kill() {
      killCalls += 1;
      return true;
    },
    once() {},
    removeListener() {},
  };

  await ext.deactivate();
  assert.ok(exitCodeReads >= 1, "exit state must be observed");
  assert.equal(killCalls, 0, "snapshot exit state must prevent signalling an already-exited child");
  assert.equal(client.disposeCount, 1);
});

test("ide-004 final closure: over-cap args is rejected before any hostile index access", () => {
  const args = new Array(MAX_SERVER_ARGS + 1);
  let touched = 0;
  Object.defineProperty(args, 0, {
    configurable: true,
    get() {
      touched += 1;
      return "lsp";
    },
  });
  assert.throws(
    () => validateServerConfig("rb", args),
    /server\.args must be an array of strings/,
  );
  assert.equal(touched, 0, "over-cap args must be rejected from the snapshotted length alone");
});
