import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const {
  MAX_DOCUMENT_LINES,
  MAX_SERVER_ARGS,
  assertMachineScopedConfig,
  validateDocumentBounds,
  validateServerConfig,
  validateServerPositionEncoding,
} = await import("../src/logic.ts");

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

test("ide-004 closure: revoked proxy inputs fail closed in validation helpers", () => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();

  assert.equal(validateServerPositionEncoding(proxy), undefined);
  assert.equal(validateDocumentBounds(proxy), false);
  assert.throws(() => assertMachineScopedConfig(proxy, "server.path"));
  assert.throws(() => assertMachineScopedConfig({ get() {}, inspect: () => proxy }, "server.path"));
  assert.throws(() => validateServerConfig("rb", proxy));
});

test("ide-004 closure: startup rejects revoked capabilities proxy and does not leak child", async () => {
  reset();
  baseConfig();
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  vscode.__setClientBehavior({
    withServerProcess: true,
    initializeResult: { capabilities: proxy },
  });
  const originalError = console.error;
  console.error = () => {};
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    console.error = originalError;
  }
  const client = vscode.__state().createdClients[0];
  assert.ok(client, "client must be constructed");
  assert.equal(client.startCount, 1, "start must have resolved before capability validation");
  assert.equal(client.disposeCount, 1, "capability rejection must finalize the client");
  assert.equal(vscode.__state().killedProcesses, 1, "spawned child must be terminated");
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "rejected server must not format");
});

test("ide-004 closure: exact MAX_SERVER_ARGS boundary still starts and applies formatting", async () => {
  reset();
  const args = new Array(MAX_SERVER_ARGS).fill("x");
  baseConfig({ "server.args": args });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.serverOptions.args.length, MAX_SERVER_ARGS);
  client.nextFormatResult = [{
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
    newText: "ok",
  }];
  const event = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(event);
  const edits = await event.waitUntilPromise;
  assert.equal(edits.length, 1, "valid edits must still apply");
  assert.equal(edits[0].newText, "ok");

  reset();
  const tooMany = new Array(MAX_SERVER_ARGS + 1).fill("x");
  baseConfig({ "server.args": tooMany });
  const originalError = console.error;
  console.error = () => {};
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    console.error = originalError;
  }
  assert.equal(vscode.__state().createdClients.length, 0, "over-cap args must fail closed");
  assert.equal(vscode.__state().startCalls, 0);
});

test("ide-004 closure: exact MAX_DOCUMENT_LINES boundary harvests and applies while over-cap rejects before lineAt", async () => {
  reset();
  baseConfig();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  client.nextFormatResult = [{
    range: {
      start: { line: MAX_DOCUMENT_LINES - 1, character: 0 },
      end: { line: MAX_DOCUMENT_LINES - 1, character: 0 },
    },
    newText: "ok",
  }];
  const exactDoc = vscode.__makeDocument({
    languageId: "redblue",
    version: 1,
    lines: new Array(MAX_DOCUMENT_LINES).fill(""),
  });
  const exactEvent = vscode.__makeSaveEvent(exactDoc);
  vscode.__fireWillSave(exactEvent);
  const edits = await exactEvent.waitUntilPromise;
  assert.equal(edits.length, 1, "exact line cap must be accepted");
  assert.equal(edits[0].newText, "ok");

  const overDoc = vscode.__makeDocument({
    languageId: "redblue",
    version: 2,
    lines: ["hi"],
  });
  overDoc.lineCount = MAX_DOCUMENT_LINES + 1;
  let lineAtCalls = 0;
  overDoc.lineAt = () => {
    lineAtCalls += 1;
    throw new Error("must not harvest over-cap document");
  };
  const overEvent = vscode.__makeSaveEvent(overDoc);
  vscode.__fireWillSave(overEvent);
  assert.deepEqual(await overEvent.waitUntilPromise, []);
  assert.equal(lineAtCalls, 0, "over-cap lineCount must reject before lineAt");
  await ext.deactivate();
});

test("ide-004 closure: teardown escalates SIGTERM-ignoring process and stays bounded when kill fails", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({
    withServerProcess: true,
    ignoreSigterm: true,
    killThrowsOnSigterm: true,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 1000, "teardown must stay bounded");
  assert.ok(client._serverProcess.signals.includes("SIGTERM"));
  assert.ok(client._serverProcess.signals.includes("SIGKILL"));
  assert.equal(client._serverProcess.signalCode, "SIGKILL", "SIGKILL must actually take effect");
  assert.equal(client.disposeCount, 1);
  assert.equal(vscode.__state().killedProcesses, 1);
});
