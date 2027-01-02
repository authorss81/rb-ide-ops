import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { register } from "node:module";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const {
  BoundedStreamMessageReader,
  MAX_DOCUMENT_LINES,
  MAX_LSP_RESPONSE_BYTES,
  assertMachineScopedConfig,
  validateServerConfig,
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
    "stopTimeoutMs": 20,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
    ...overrides,
  });
}

function frame(obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  return Buffer.concat([
    Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"),
    body,
  ]);
}

async function format(doc) {
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  return event.waitUntilPromise;
}

test("closure: machine-scope guard rejects every workspace/folder/language override and hostile inspectors", () => {
  const overrideKeys = [
    "workspaceValue",
    "workspaceFolderValue",
    "workspaceLanguageValue",
    "workspaceFolderLanguageValue",
  ];
  for (const key of overrideKeys) {
    assert.throws(
      () => assertMachineScopedConfig({ inspect: () => ({ [key]: "/tmp/evil" }) }, "server.path"),
      /machine scope only/,
      `${key} override must fail closed`,
    );
    // Inherited override properties must also be rejected.
    const inherited = Object.create({ [key]: "/tmp/evil" });
    assert.throws(
      () => assertMachineScopedConfig({ inspect: () => inherited }, "server.path"),
      /machine scope only/,
      `inherited ${key} override must fail closed`,
    );
  }
  const hostile = [
    { inspect: () => Object.defineProperty({}, "then", { get() { throw new Error("hostile then getter"); } }) },
    { inspect: () => new Proxy({}, { get() { throw new Error("hostile scope getter"); } }) },
    { inspect: () => ({ workspaceValue: undefined, get workspaceFolderValue() { throw new Error("boom"); } }) },
  ];
  for (const config of hostile) {
    assert.throws(() => assertMachineScopedConfig(config, "server.args"));
  }
  assert.doesNotThrow(() =>
    assertMachineScopedConfig({ inspect: () => ({ globalValue: "rb", workspaceValue: undefined }) }, "server.path"),
  );
});

test("closure: args length getter failures and hostile iterators fail closed or stay capped", () => {
  const badLength = new Proxy([], {
    get(target, property, receiver) {
      if (property === "length") throw new Error("hostile length");
      return Reflect.get(target, property, receiver);
    },
  });
  assert.throws(() => validateServerConfig("rb", badLength));

  const revoked = Proxy.revocable([], {});
  revoked.revoke();
  assert.throws(() => validateServerConfig("rb", revoked.proxy));

  // Huge custom iterator with a small declared length only consumes indexed data.
  const capped = ["a", "b"];
  capped[Symbol.iterator] = function* () {
    for (let i = 0; i < 100000; i += 1) yield "x";
  };
  assert.deepEqual(validateServerConfig("rb", capped).args, ["a", "b"]);

  // A sparse/hostile entry is rejected rather than coerced.
  const sparse = new Array(2);
  sparse[0] = "a";
  assert.throws(() => validateServerConfig("rb", sparse));
});

test("closure: startup TOCTOU with signal exit and unreadable process state fails closed", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({
    withServerProcess: true,
    exitOnListenerAttach: true,
    exitSignalOnListenerAttach: true,
    startSignalCode: "SIGKILL",
  });
  const originalError = console.error;
  console.error = () => {};
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    console.error = originalError;
  }
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.disposeCount, 1, "dead child must be finalized before becoming ready");

  reset();
  baseConfig();
  vscode.__setClientBehavior({
    withServerProcess: true,
    throwOnProcessStateAfterAttach: true,
  });
  console.error = () => {};
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    console.error = originalError;
  }
  const unreadable = vscode.__state().createdClients[0];
  assert.ok(unreadable);
  assert.equal(unreadable.disposeCount, 1, "unreadable post-attach process state must fail closed");
  assert.equal(
    await format(vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] })),
    undefined,
  );
});

test("closure: running server with rejected stop still finalizes and kills child", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({ failStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1);

  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" },
  ];
  const before = await format(vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }));
  assert.equal(before.length, 1);
  assert.equal(before[0].newText, "ok");

  const originalError = console.error;
  console.error = () => {};
  try {
    await ext.deactivate();
  } finally {
    console.error = originalError;
  }
  assert.equal(client.stopCount, 1);
  assert.equal(client.disposeCount, 1);
  assert.ok(client._serverProcess.signals.includes("SIGKILL"));
  assert.equal(vscode.__state().killedProcesses, 1);
  assert.equal(
    await format(vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hi"] })),
    undefined,
  );
});

test("closure: late stop rejection after timeout does not cause unhandled rejection or revive server", async () => {
  reset();
  baseConfig({ stopTimeoutMs: 15 });
  vscode.__setClientBehavior({ lateStopMs: 12, failStop: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];

  const originalError = console.error;
  console.error = () => {};
  try {
    await ext.deactivate();
  } finally {
    console.error = originalError;
  }
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(client.disposeCount, 1);
  assert.equal(
    await format(vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] })),
    undefined,
  );
});

test("closure: oversized response array-like getter is rejected before any document harvest", async () => {
  reset();
  baseConfig();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  let lineAtCalls = 0;
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  doc.lineCount = 1;
  doc.lineAt = () => {
    lineAtCalls += 1;
    return { text: "hi" };
  };
  client.nextFormatResult = {
    get length() {
      throw new Error("hostile response length");
    },
  };
  assert.deepEqual(await format(doc), []);
  assert.equal(lineAtCalls, 0, "malformed response must be rejected before harvesting document lines");

  // Exact line cap boundary still accepted for a valid response.
  let boundaryCalls = 0;
  const atCap = vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hi"] });
  atCap.lineCount = MAX_DOCUMENT_LINES;
  atCap.lineAt = () => {
    boundaryCalls += 1;
    return { text: "hi" };
  };
  assert.deepEqual(await format(atCap), []);
  assert.ok(boundaryCalls <= MAX_DOCUMENT_LINES);
  await ext.deactivate();
});

test("closure: bounded transport rejects split oversized frames byte-by-byte without buffering or parsing", () => {
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream, 32);
  const errors = [];
  const messages = [];
  reader.onError((error) => errors.push(error));
  reader.listen((message) => messages.push(message));

  const declared = `Content-Length: ${MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n`;
  for (const byte of Buffer.from(declared, "ascii")) {
    stream.write(Buffer.from([byte]));
    if (errors.length > 0) break;
  }
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /exceeds/);
  assert.deepEqual(messages, []);

  // A valid tiny frame written after a fresh reader is still delivered.
  const okStream = new PassThrough();
  okStream.on("error", () => {});
  const okReader = new BoundedStreamMessageReader(okStream, 1024);
  const okMessages = [];
  okReader.onError((error) => assert.fail(`unexpected error: ${error.message}`));
  okReader.listen((message) => okMessages.push(message));
  okStream.write(frame({ id: 1, result: [] }));
  assert.deepEqual(okMessages, [{ id: 1, result: [] }]);
  okReader.dispose();
});
