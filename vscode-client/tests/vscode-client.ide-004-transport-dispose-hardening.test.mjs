import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const { BoundedStreamMessageReader } = await import("../src/logic.ts");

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

function lspFrame(obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  return Buffer.concat([
    Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"),
    body,
  ]);
}

test("ide-004 edge: hostile original-reader dispose getter cannot break bounded startup", async () => {
  reset();
  vscode.__setConfig(BASE_CONFIG);
  vscode.__setClientBehavior({
    withServerProcess: true,
    withBoundedTransport: true,
    hostileReaderDisposeGetter: true,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client, "client must be constructed");
  assert.equal(client.startCount, 1, "bounded transport must still start the server");
  assert.equal(client.disposeCount, 0, "healthy server must not be torn down");

  const transports = await client.createMessageTransports("utf8");
  assert.ok(
    transports.reader instanceof BoundedStreamMessageReader,
    "bounded reader must replace the hostile original reader",
  );
  const messages = [];
  transports.reader.onError((error) => assert.fail(`unexpected transport error: ${error.message}`));
  transports.reader.listen((message) => messages.push(message));
  client._serverProcess.stdout.write(lspFrame({ id: 1, result: [] }));
  assert.deepEqual(messages, [{ id: 1, result: [] }]);
  await ext.deactivate();
});

test("ide-004 edge: hostile dispose.call spoof cannot skip bounded reader cleanup", async () => {
  reset();
  vscode.__setConfig(BASE_CONFIG);
  vscode.__setClientBehavior({
    withServerProcess: true,
    withBoundedTransport: true,
    hostileReaderDisposeCall: true,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1);
  assert.ok(client._rawTransports.reader instanceof BoundedStreamMessageReader);
  assert.equal(
    client._originalReaderDisposeCount,
    1,
    "real original reader dispose must run via Reflect.apply",
  );
  assert.notEqual(
    client.__spoofedReaderDisposeCall,
    true,
    "spoofed dispose.call must not be invoked",
  );
  await ext.deactivate();
  assert.equal(client._originalReaderDisposeCount, 1, "cleanup must be idempotent");
});
