import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const {
  MAX_DOCUMENT_LINES,
  MAX_LSP_EDITS,
  MAX_LSP_RESPONSE_BYTES,
  validateDocumentBounds,
  validateLspTextEdits,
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

test("review edge: teardown still sends SIGKILL when process state turns unreadable before escalation timer", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({
    withServerProcess: true,
    ignoreSigterm: true,
    poisonStateAfterSigtermDelay: 10,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1);

  const started = Date.now();
  await ext.deactivate();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 500, `teardown must stay bounded, took ${elapsed}ms`);
  assert.deepEqual(client._serverProcess.signals, ["SIGTERM", "SIGKILL"]);
  assert.equal(client.disposeCount, 1);
});

test("review edge: document bounds reject over-cap lineCount before touching hostile arrays", () => {
  const throwing = new Proxy([], {
    get() {
      throw new Error("array must not be read for over-cap lineCount");
    },
  });
  assert.equal(
    validateDocumentBounds({
      lineCount: MAX_DOCUMENT_LINES + 1,
      lineLengths: throwing,
      lineTexts: throwing,
    }),
    false,
  );
  const overLength = [1];
  assert.equal(
    validateDocumentBounds({
      lineCount: 1,
      lineLengths: new Proxy(overLength, {
        get(target, property, receiver) {
          if (property === "length") return 2;
          return Reflect.get(target, property, receiver);
        },
      }),
      lineTexts: ["x"],
    }),
    false,
  );
});

test("review edge: edit validation rejects over-cap edit array before reading hostile entries", () => {
  let indexReads = 0;
  const hostile = new Proxy([], {
    get(_target, property) {
      if (property === "length") return MAX_LSP_EDITS + 1;
      indexReads += 1;
      throw new Error("entries must not be read for over-cap edit list");
    },
  });
  const result = validateLspTextEdits(hostile, undefined);
  assert.equal(result.rejected, true);
  assert.deepEqual(result.edits, []);
  assert.equal(indexReads, 0);
});

test("review edge: bounded transport rejects split oversized frame before callback or buffering", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({ withServerProcess: true, withBoundedTransport: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const reader = client._lastTransports?.reader;
  assert.ok(reader instanceof ext.BoundedStreamMessageReader);

  const errors = [];
  let delivered = 0;
  reader.onError((error) => errors.push(error));
  reader.listen(() => {
    delivered += 1;
  });
  const stream = client._serverProcess.stdout;
  const payload =
    `Content-Length: ${MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n` + "x".repeat(64);
  stream.write(payload.slice(0, 5));
  stream.write(payload.slice(5, 24));
  stream.write(payload.slice(24));
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(errors.length, 1, "oversized split frame must fail closed");
  assert.match(errors[0].message, /exceeds/);
  assert.equal(delivered, 0, "oversized frame must never reach the message callback");
  assert.equal(stream.destroyed, true, "hostile stream must be destroyed on fail-closed path");
  await ext.deactivate();
});

test("review edge: stopTimeout workspace override is ignored and bounded default teardown still kills", async () => {
  reset();
  baseConfig({ stopTimeoutMs: 20 });
  vscode.__setConfigInspections({
    "server.stopTimeoutMs": { workspaceValue: 30000 },
  });
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  const originalError = console.error;
  console.error = () => {};
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    console.error = originalError;
  }
  assert.equal(vscode.__state().createdClients.length, 0, "workspace stop override must block startup");
});

test("review edge: legacy stop timeout workspace override also fails closed at startup", async () => {
  reset();
  baseConfig();
  vscode.__setConfigInspections({
    stopTimeoutMs: { workspaceFolderValue: 30000 },
  });
  const originalError = console.error;
  console.error = () => {};
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    console.error = originalError;
  }
  assert.equal(vscode.__state().createdClients.length, 0);
});

test("review edge: formatting still works normally after hardening paths run", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({ withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" },
  ];
  const event = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(event);
  const edits = await event.waitUntilPromise;
  assert.equal(edits.length, 1);
  assert.equal(edits[0].newText, "ok");
  await ext.deactivate();
});
