import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { PassThrough } from "node:stream";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const {
  BoundedStreamMessageReader,
  MAX_DOCUMENT_LINES,
  MAX_LSP_RESPONSE_BYTES,
  MAX_SERVER_ARGS,
  assertMachineScopedValueMatchesInspection,
  harvestDocumentLines,
  readMachineScopedConfigValue,
  validateDocumentBounds,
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

const machineScopeError = /machine scope only/;

test("review findings hardening: machine-scope helper rejects workspace/thenable snapshots even with matching machine value", () => {
  assert.throws(
    () =>
      assertMachineScopedValueMatchesInspection(
        "server.path",
        { globalValue: "rb", defaultValue: "rb", workspaceValue: "rb" },
        "rb",
      ),
    machineScopeError,
  );
  assert.throws(
    () =>
      assertMachineScopedValueMatchesInspection(
        "server.path",
        { globalValue: "rb", then() {} },
        "rb",
      ),
    machineScopeError,
  );
  assert.doesNotThrow(() =>
    assertMachineScopedValueMatchesInspection(
      "server.path",
      { key: "server.path", defaultValue: "rb" },
      "rb",
    ),
  );
  // Minimal host shims with no machine candidate remain supported when the
  // record itself exposes no workspace override.
  assert.equal(
    readMachineScopedConfigValue(
      { get: () => "rb", inspect: () => ({ key: "server.path" }) },
      "server.path",
      "rb",
    ),
    "rb",
  );
});

test("review findings hardening: args iterator never bypasses indexed cap and validated argv is dense plain array", () => {
  const args = ["lsp", "--stdio"];
  let iteratorReads = 0;
  Object.defineProperty(args, Symbol.iterator, {
    configurable: true,
    get() {
      iteratorReads += 1;
      throw new Error("iterator must not be consulted");
    },
  });
  const validated = validateServerConfig("rb", args);
  assert.equal(iteratorReads, 0);
  assert.deepEqual(validated.args, ["lsp", "--stdio"]);
  assert.equal(validated.args[Symbol.iterator], Array.prototype[Symbol.iterator]);

  const overCap = new Array(MAX_SERVER_ARGS + 1).fill("lsp");
  overCap[Symbol.iterator] = function* () {
    yield "lsp";
  };
  assert.throws(() => validateServerConfig("rb", overCap), /server\.args/);
});

test("review findings hardening: running server with hanging stop and ignored SIGTERM is SIGKILLed boundedly and cleared", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1, "server must actually be running before stop is exercised");
  assert.equal(client.stopCount, 0);

  const edit = {
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
    newText: "ok",
  };
  client.nextFormatResult = [edit];
  const before = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(before);
  const beforeEdits = await before.waitUntilPromise;
  assert.equal(beforeEdits.length, 1);
  assert.equal(beforeEdits[0].newText, "ok");

  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 1500, "deactivate must not wait out a hanging stop");
  assert.equal(client.stopCount, 1, "stop must be attempted on the running server");
  assert.equal(client.disposeCount, 1);
  const signals = client._serverProcess.signals;
  assert.ok(signals.includes("SIGTERM"), "SIGTERM must be attempted first");
  assert.ok(signals.includes("SIGKILL"), "ignored SIGTERM must escalate to SIGKILL");
  assert.ok(signals.indexOf("SIGTERM") < signals.indexOf("SIGKILL"));
  assert.equal(vscode.__state().killedProcesses, 1);
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");

  const after = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hi"] }),
  );
  vscode.__fireWillSave(after);
  assert.equal(after.waitUntilPromise, undefined, "dead server must not handle saves");
});

test("review findings hardening: startup TOCTOU fails closed when exit state becomes unreadable after hook attach", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({
    withServerProcess: true,
    throwOnProcessStateAfterAttach: true,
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
  assert.equal(client.disposeCount, 1, "unreadable post-attach process state must be torn down");
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");
  const event = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "dead server must never be marked running");
});

test("review findings hardening: document line caps stop iteration before lineAt or bounds-array access", () => {
  for (const lineCount of [MAX_DOCUMENT_LINES + 1, Number.MAX_SAFE_INTEGER, -1, 1.5, NaN]) {
    let lineAtCalls = 0;
    const doc = {
      lineAt() {
        lineAtCalls += 1;
        return { text: "x" };
      },
    };
    assert.equal(harvestDocumentLines(doc, lineCount), undefined);
    assert.equal(lineAtCalls, 0, `lineAt must not be called for lineCount=${String(lineCount)}`);

    let boundsReads = 0;
    const bounds = {
      lineCount,
      get lineLengths() {
        boundsReads += 1;
        throw new Error("must not read lineLengths");
      },
      get lineTexts() {
        boundsReads += 1;
        throw new Error("must not read lineTexts");
      },
    };
    assert.equal(validateDocumentBounds(bounds), false);
    assert.equal(boundsReads, 0, `bounds arrays must not be read for lineCount=${String(lineCount)}`);
  }
});

test("review findings hardening: oversized response frame rejected before JSON.parse and extension reader is bounded", async () => {
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream, MAX_LSP_RESPONSE_BYTES);
  const errors = [];
  reader.onError((error) => errors.push(error));
  reader.listen(() => assert.fail("oversized frame must never be delivered"));

  const originalParse = JSON.parse;
  let parseCalls = 0;
  JSON.parse = (...args) => {
    parseCalls += 1;
    return Reflect.apply(originalParse, JSON, args);
  };
  try {
    stream.write(`Content-Length: ${MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n`);
  } finally {
    JSON.parse = originalParse;
  }
  assert.equal(parseCalls, 0, "frame cap must reject before payload deserialization");
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /exceeds/);

  reset();
  baseConfig();
  vscode.__setClientBehavior({ withServerProcess: true, withBoundedTransport: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  const transports = await client.createMessageTransports("utf8");
  assert.ok(transports.reader instanceof BoundedStreamMessageReader);
  await ext.deactivate();
});
