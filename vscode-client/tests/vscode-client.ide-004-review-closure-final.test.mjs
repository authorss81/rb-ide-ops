import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { PassThrough } from "node:stream";
import {
  BoundedStreamMessageReader,
  MAX_LSP_RESPONSE_BYTES,
  MAX_DOCUMENT_LINES,
  assertMachineScopedConfig,
  validateDocumentBounds,
  validateServerConfig,
} from "../src/logic.ts";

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

function formatEvent(document) {
  const event = vscode.__makeSaveEvent(document);
  vscode.__fireWillSave(event);
  return event;
}

function silenceErrors(fn) {
  const original = console.error;
  console.error = () => {};
  try {
    return fn();
  } finally {
    console.error = original;
  }
}

test("review closure final: alternating hostile pid getter cannot redirect process-group signals", async () => {
  if (process.platform === "win32") return;
  reset();
  baseConfig({ stopTimeoutMs: 20 });
  const trustedPid = 424250;
  const rotatedPid = 424999;
  vscode.__setClientBehavior({
    withServerProcess: true,
    ignoreSigterm: true,
    serverProcessPid: trustedPid,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1, "server must be running before teardown");

  let pidReads = 0;
  Object.defineProperty(client._serverProcess, "pid", {
    configurable: true,
    get() {
      pidReads += 1;
      // Every read after the pre-dispose snapshot attempts to redirect teardown
      // at an unrelated PID. Only the snapshotted group may ever be signalled.
      return pidReads === 1 ? trustedPid : rotatedPid;
    },
  });

  const targets = [];
  const originalKill = process.kill;
  process.kill = function (target, signal) {
    targets.push({ target, signal });
    if (
      target === -trustedPid ||
      target === -rotatedPid ||
      target === trustedPid ||
      target === rotatedPid
    ) {
      return true;
    }
    return originalKill.call(this, target, signal);
  };
  try {
    await ext.deactivate();
  } finally {
    process.kill = originalKill;
  }

  assert.ok(
    pidReads <= 1,
    "teardown must rely on the trusted startup PID snapshot instead of repeated hostile pid reads",
  );
  assert.ok(
    targets.some((entry) => entry.target === -trustedPid && entry.signal === "SIGTERM"),
    "trusted process group must receive SIGTERM",
  );
  assert.ok(
    targets.some((entry) => entry.target === -trustedPid && entry.signal === "SIGKILL"),
    "SIGTERM-ignoring process group must receive SIGKILL",
  );
  assert.equal(
    targets.some(
      (entry) =>
        entry.target === rotatedPid ||
        entry.target === -rotatedPid ||
        entry.target === trustedPid,
    ),
    false,
    "teardown must never signal the rotated PID or the already-dead child PID directly",
  );
  assert.equal(client.disposeCount, 1);
  assert.deepEqual(ext.__lifecycleSnapshotForTests(), { state: "stopped", generation: 1, exits: 1 });
});

test("review closure final: cancellable shutdown aborts a 30s hanging stop and escalates to SIGKILL", async () => {
  reset();
  // Large stop timeout proves cancellation (not timeout expiration) bounds teardown.
  baseConfig({ stopTimeoutMs: 30000 });
  vscode.__setClientBehavior({
    hangStop: true,
    ignoreSigterm: true,
    withServerProcess: true,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1);

  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "formatted" },
  ];
  const before = formatEvent(vscode.__makeDocument({ languageId: "rbl", version: 1, lines: ["hi"] }));
  const beforeEdits = await before.waitUntilPromise;
  assert.equal(beforeEdits.length, 1, "running server must apply real formatting edits");
  assert.equal(beforeEdits[0].newText, "formatted");
  assert.equal(beforeEdits[0].range.start.character, 0);
  assert.equal(beforeEdits[0].range.end.character, 2);

  const started = Date.now();
  await ext.deactivate();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, `cancellable shutdown must not wait 30s, took ${elapsed}ms`);
  assert.equal(client.stopCount, 1, "running server stop must be attempted");
  assert.equal(client.disposeCount, 1);
  assert.deepEqual(client._serverProcess.signals, ["SIGTERM", "SIGKILL"]);
  assert.deepEqual(ext.__lifecycleSnapshotForTests(), { state: "stopped", generation: 1, exits: 1 });

  const after = formatEvent(vscode.__makeDocument({ languageId: "rbl", version: 2, lines: ["hi"] }));
  assert.equal(after.waitUntilPromise, undefined, "dead server must not accept formatting");
});

test("review closure final: startup exit TOCTOU re-read never marks a dead child running", async () => {
  for (const behavior of [
    { exitOnListenerAttach: true, startExitCode: 7 },
    { syncExitOnListenerAttach: true, startExitCode: 9 },
  ]) {
    reset();
    baseConfig();
    vscode.__setClientBehavior({ withServerProcess: true, ...behavior });
    await ext.activate(vscode.__makeContext());
    const client = vscode.__state().createdClients[0];
    assert.ok(client);
    assert.equal(client.disposeCount, 1, "exited child must be disposed");
    assert.deepEqual(ext.__lifecycleSnapshotForTests(), { state: "stopped", generation: 0, exits: 1 });
    const event = formatEvent(
      vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
    );
    assert.equal(event.waitUntilPromise, undefined, "dead child must not format");
  }
});

test("review closure final: mutating lineCount and hostile machine-scope config fail closed", async () => {
  // Machine-scope config (including workspace-override boundaries) must fail
  // closed before any spawn even if inspect is missing or hostile.
  const inspectors = [
    undefined,
    42,
    () => {
      throw new Error("hostile inspect");
    },
    () => null,
    () => Promise.resolve({}),
    () => ({ workspaceValue: "/tmp/evil" }),
    () => ({ get workspaceFolderValue() { throw new Error("boom"); } }),
  ];
  const originalGetConfiguration = vscode.workspace.getConfiguration;
  try {
    for (const inspect of inspectors) {
      assert.throws(
        () =>
          assertMachineScopedConfig(
            {
              get(key, def) {
                return key === "server.path" ? "rb" : def;
              },
              inspect,
            },
            "server.path",
          ),
        /machine scope only/,
      );
      reset();
      baseConfig();
      vscode.workspace.getConfiguration = () => ({
        get(key, def) {
          return Object.prototype.hasOwnProperty.call(vscode.__state().config, key)
            ? vscode.__state().config[key]
            : def;
        },
        inspect,
      });
      await silenceErrors(() => ext.activate(vscode.__makeContext()));
      assert.equal(vscode.__state().createdClients.length, 0, "uninspectable config must not spawn");
      assert.equal(vscode.__state().startCalls, 0);
      assert.deepEqual(ext.__lifecycleSnapshotForTests(), { state: "stopped", generation: 0, exits: 0 });
    }
  } finally {
    vscode.workspace.getConfiguration = originalGetConfiguration;
  }

  // Custom iterator must not bypass the indexed MAX_SERVER_ARGS cap.
  const args = ["lsp"];
  args[Symbol.iterator] = function* () {
    for (let i = 0; i < MAX_DOCUMENT_LINES; i += 1) yield "arg";
  };
  assert.deepEqual(validateServerConfig("rb", args).args, ["lsp"]);
  assert.throws(() => validateServerConfig("rb", [...Array(257).fill("x")]), /server\.args/);

  // Document bounds cannot be smuggled past hard line caps.
  assert.equal(validateDocumentBounds({ lineCount: -1 }), false);
  assert.equal(validateDocumentBounds({ lineCount: MAX_DOCUMENT_LINES + 1 }), false);
  assert.equal(
    validateDocumentBounds({
      lineCount: 2,
      lineLengths: [1, 1],
      lineTexts: ["a", "b"],
    }),
    true,
  );
});

test("review closure final: mutating document.lineCount is rejected before unbounded harvesting", async () => {
  reset();
  baseConfig();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "x" },
  ];
  let lineCountReads = 0;
  let lineAtCalls = 0;
  const doc = {
    uri: { toString() { return "file:///mutating.rbl"; } },
    languageId: "redblue",
    version: 1,
    isClosed: false,
    get lineCount() {
      lineCountReads += 1;
      // Pass the initial bound check, then blow up on the post-harvest recheck.
      return lineCountReads === 1 ? 1 : Number.MAX_SAFE_INTEGER;
    },
    lineAt() {
      lineAtCalls += 1;
      return { text: "hi" };
    },
  };
  const event = formatEvent(doc);
  const edits = await event.waitUntilPromise;
  assert.deepEqual(edits, []);
  assert.equal(lineCountReads, 2);
  assert.equal(lineAtCalls, 1, "must not iterate a hostile grown lineCount");
});

test("review closure final: frame-size cap rejects oversized LSP messages before JSON.parse", async () => {
  const stream = new PassThrough();
  const reader = new BoundedStreamMessageReader(stream, MAX_LSP_RESPONSE_BYTES);
  const errors = [];
  const messages = [];
  const errorSub = reader.onError((error) => errors.push(error));
  const listenSub = reader.listen((message) => messages.push(message));

  const cap = MAX_LSP_RESPONSE_BYTES;
  stream.write(`Content-Length: ${cap + 1}\r\n\r\n`);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(messages.length, 0, "oversized frame must never be parsed");
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /exceeds/);
  assert.equal(stream.destroyed, true, "stream must be destroyed after a cap violation");

  errorSub.dispose();
  listenSub.dispose();
});
