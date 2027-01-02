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

test("extension: hostile transport factory apply spoof cannot bypass bounded reader install", async () => {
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
    withServerProcess: true,
    hostileTransportApply: true,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client, "client must be created");
  assert.equal(client.startCount, 1, "server must start through real transport creation");
  const transports = await client.createMessageTransports("utf8");
  assert.ok(
    transports.reader instanceof ext.BoundedStreamMessageReader,
    "bounded reader must be installed despite hostile factory apply spoof",
  );
  const errors = [];
  const messages = [];
  transports.reader.onError((error) => errors.push(error));
  transports.reader.listen((message) => messages.push(message));
  client._serverProcess.stdout.write(
    `Content-Length: ${ext.MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n`,
  );
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /exceeds/);
  assert.deepEqual(messages, []);
  await ext.deactivate();
});

test("extension: stop fallback with running server sends SIGTERM then SIGKILL and clears formatting", async () => {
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
    neverExitOnKill: true,
    withServerProcess: true,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1);
  assert.equal(client.stopCount, 0);
  assert.deepEqual(ext.__lifecycleSnapshotForTests(), {
    state: "running",
    generation: 1,
    exits: 0,
  });

  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 1000, "hanging stop must be bounded");
  assert.equal(client.stopCount, 1);
  assert.equal(client.disposeCount, 1);
  assert.ok(client._serverProcess.signals.includes("SIGTERM"));
  assert.ok(client._serverProcess.signals.includes("SIGKILL"));
  assert.deepEqual(ext.__lifecycleSnapshotForTests(), {
    state: "stopped",
    generation: 1,
    exits: 1,
  });
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "stopped server must not format");
});
