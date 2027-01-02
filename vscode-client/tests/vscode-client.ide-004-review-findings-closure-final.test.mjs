import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { register } from "node:module";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const {
  BoundedStreamMessageReader,
  MAX_CONFIG_INSPECTION_KEYS,
  MAX_DOCUMENT_LINES,
  MAX_DOCUMENT_LINE_LENGTH,
  MAX_DOCUMENT_TOTAL_CHARS,
  MAX_LSP_RESPONSE_BYTES,
  assertMachineScopedConfig,
  harvestDocumentLines,
  validateServerPositionEncoding,
} = await import("../src/logic.ts");

const BASE_CONFIG = {
  "server.path": "rb",
  "server.args": ["lsp"],
  "startTimeoutMs": 100,
  "stopTimeoutMs": 25,
  formatOnSave: true,
  formatTimeoutMs: 100,
};

function reset() {
  vscode.__reset();
  ext.__resetForTests();
}

test("review closure final: symbol-only inspection key flood fails closed instead of bypassing key cap", () => {
  const flooded = {};
  for (let i = 0; i < MAX_CONFIG_INSPECTION_KEYS + 8; i += 1) {
    flooded[Symbol(`field-${i}`)] = i;
  }
  assert.throws(
    () => assertMachineScopedConfig({ inspect: () => flooded }, "server.path"),
    /machine scope only/,
  );

  // A minimal clean record with a normal control key still works.
  assert.doesNotThrow(() =>
    assertMachineScopedConfig(
      { inspect: () => ({ key: "server.path", globalValue: "rb", defaultValue: "rb" }) },
      "server.path",
    ),
  );
});

test("review closure final: position encoding array length mutation mid-scan fails closed", () => {
  let lengthReads = 0;
  const encodings = new Proxy(["utf-16"], {
    get(target, prop, receiver) {
      if (prop === "length") {
        lengthReads += 1;
        return lengthReads === 1 ? 1 : 2;
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.equal(
    validateServerPositionEncoding({
      general: { positionEncodings: encodings },
    }),
    undefined,
  );
  assert.equal(validateServerPositionEncoding({ positionEncodings: ["utf-16"] }), "utf-16");
});

test("review closure final: document harvesting rejects over-cap line counts and oversized lines before allocation", () => {
  let calls = 0;
  const doc = {
    lineAt() {
      calls += 1;
      return { text: "x" };
    },
  };
  for (const bad of [MAX_DOCUMENT_LINES + 1, Number.MAX_SAFE_INTEGER, -1, 1.5, NaN]) {
    assert.equal(harvestDocumentLines(doc, bad), undefined);
  }
  assert.equal(calls, 0, "hostile line counts must be rejected before lineAt iteration");

  const hugeTextDoc = {
    lineAt() {
      return { text: "a".repeat(MAX_DOCUMENT_LINE_LENGTH + 1) };
    },
  };
  assert.equal(harvestDocumentLines(hugeTextDoc, 1), undefined);

  let totalCalls = 0;
  const totalDoc = {
    lineAt() {
      totalCalls += 1;
      return { text: "b".repeat(MAX_DOCUMENT_LINE_LENGTH) };
    },
  };
  const maxLinesWithinTotal = Math.floor(MAX_DOCUMENT_TOTAL_CHARS / MAX_DOCUMENT_LINE_LENGTH) + 1;
  assert.equal(harvestDocumentLines(totalDoc, maxLinesWithinTotal), undefined);
  assert.ok(totalCalls <= maxLinesWithinTotal);
});

test("review closure final: bounded transport rejects oversized frame before body materialization", () => {
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream, 64);
  const errors = [];
  const messages = [];
  reader.onError((err) => errors.push(err));
  reader.listen((msg) => messages.push(msg));

  stream.write(`Content-Length: ${MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n`);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /exceeds/);
  assert.deepEqual(messages, []);
});

test("review closure final: running server hanging stop ignores SIGTERM and still escalates bounded", async () => {
  reset();
  vscode.__setConfig(BASE_CONFIG);
  vscode.__setClientBehavior({
    hangStop: true,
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
  assert.ok(Date.now() - started < 2000, "hanging stop teardown must be bounded");
  assert.equal(client.stopCount, 1, "stop must run against a live server");
  assert.equal(client.disposeCount, 1);
  assert.ok(client._serverProcess.signals.includes("SIGTERM"));
  assert.ok(client._serverProcess.signals.includes("SIGKILL"));
  assert.equal(client._serverProcess.signalCode, "SIGKILL");
  assert.equal(vscode.__state().killedProcesses, 1);
});

test("review closure final: missed exit during listener attach cannot mark a dead server running", async () => {
  reset();
  vscode.__setConfig(BASE_CONFIG);
  vscode.__setClientBehavior({
    withServerProcess: true,
    exitOnListenerAttach: true,
    startExitCode: 7,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.disposeCount, 1);
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "dead server must not be asked to format");
});
