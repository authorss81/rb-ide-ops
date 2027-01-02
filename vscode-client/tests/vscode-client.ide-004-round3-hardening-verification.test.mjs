import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { register } from "node:module";
import {
  BoundedStreamMessageReader,
  MAX_DOCUMENT_LINES,
  MAX_HARVESTED_DOCUMENT_LINE_LENGTH,
  MAX_HARVESTED_DOCUMENT_LINES,
  MAX_HARVESTED_DOCUMENT_TOTAL_CHARS,
  MAX_LSP_RESPONSE_BYTES,
  MAX_SERVER_ARGS,
  assertMachineScopedConfig,
  harvestDocumentLines,
  validateDocumentBounds,
  validateServerConfig,
} from "../src/logic.ts";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");

function reset(overrides = {}) {
  vscode.__reset();
  ext.__resetForTests();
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

/** Child handle that ignores SIGTERM and only exits on SIGKILL. */
function makeSigtermIgnoringProcess() {
  const listeners = new Map();
  const signals = [];
  const proc = {
    exitCode: null,
    signalCode: null,
    stdout: new PassThrough(),
    signals,
    on(event, cb) {
      const list = listeners.get(event) ?? [];
      list.push(cb);
      listeners.set(event, list);
      return this;
    },
    once(event, cb) {
      return this.on(event, cb);
    },
    removeListener(event, cb) {
      listeners.set(event, (listeners.get(event) ?? []).filter((entry) => entry !== cb));
      return this;
    },
    kill(signal = "SIGTERM") {
      signals.push(signal);
      if (signal !== "SIGKILL") return true;
      this.killed = true;
      this.signalCode = signal;
      vscode.__state().killedProcesses += 1;
      for (const cb of listeners.get("exit") ?? []) {
        try { cb(signal); } catch {}
      }
      return true;
    },
  };
  proc.stdout.on("error", () => {});
  return proc;
}

const exactEdit = [
  { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" },
];

test("round3 verification: harvested document bounds enforce hard line/length/total caps", () => {
  let lineAtCalls = 0;
  const hostiles = [
    MAX_HARVESTED_DOCUMENT_LINES + 1,
    Number.MAX_SAFE_INTEGER,
    Infinity,
    NaN,
    -1,
    1.5,
    "2",
  ];
  for (const lineCount of hostiles) {
    const doc = {
      lineAt() { lineAtCalls += 1; return { text: "x" }; },
    };
    assert.equal(harvestDocumentLines(doc, lineCount), undefined, `${String(lineCount)} must fail closed`);
  }
  assert.equal(lineAtCalls, 0, "must never call lineAt for out-of-bounds lineCount");

  const tiny = { lineAt(i) { return { text: ["ab", "cd"][i] }; } };
  assert.deepEqual(harvestDocumentLines(tiny, 2), {
    lineCount: 2,
    lineLengths: [2, 2],
    lineTexts: ["ab", "cd"],
  });
  assert.equal(validateDocumentBounds(harvestDocumentLines(tiny, 2)), true);

  const overPerLine = {
    lineAt() { return { text: "x".repeat(MAX_HARVESTED_DOCUMENT_LINE_LENGTH + 1) }; },
  };
  assert.equal(harvestDocumentLines(overPerLine, 1), undefined, "per-line length cap must reject");

  const chunkLength = Math.floor(MAX_HARVESTED_DOCUMENT_TOTAL_CHARS / 3) + 1;
  const chunk = "x".repeat(chunkLength);
  const overTotal = { lineAt() { return { text: chunk }; } };
  assert.equal(harvestDocumentLines(overTotal, 3), undefined, "total char cap must reject");

  // Hostile own `call` property on lineAt must not spoof the harvested text.
  const realLineAt = function (i) { return { text: `line-${i}` }; };
  Object.defineProperty(realLineAt, "call", {
    value: () => ({ text: "spoofed" }),
    configurable: true,
  });
  const spoofed = { lineAt: realLineAt };
  const harvested = harvestDocumentLines(spoofed, 2);
  assert.deepEqual(harvested?.lineTexts, ["line-0", "line-1"]);
  assert.equal(validateDocumentBounds(harvested), true);
});

test("round3 verification: strict formatting edit assertions and zero lineAt on oversized lineCount", async () => {
  reset();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);

  client.nextFormatResult = exactEdit;
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  const edits = await event.waitUntilPromise;
  assert.ok(Array.isArray(edits), "expected an array of applied TextEdits");
  assert.equal(edits.length, 1, "exactly one edit must be applied");
  assert.equal(edits[0].newText, "ok");
  assert.equal(edits[0].range.start.line, 0);
  assert.equal(edits[0].range.start.character, 0);
  assert.equal(edits[0].range.end.line, 0);
  assert.equal(edits[0].range.end.character, 2);

  let harvestCalls = 0;
  const hugeDoc = {
    uri: { toString() { return "file:///huge.rbl"; } },
    languageId: "redblue",
    version: 2,
    isClosed: false,
    lineCount: MAX_DOCUMENT_LINES + 1,
    lineAt() { harvestCalls += 1; return { text: "x" }; },
  };
  client.nextFormatResult = exactEdit;
  const hugeEvent = vscode.__makeSaveEvent(hugeDoc);
  vscode.__fireWillSave(hugeEvent);
  assert.deepEqual(await hugeEvent.waitUntilPromise, []);
  assert.equal(harvestCalls, 0, "hostile lineCount must be rejected before iteration");
});

test("round3 verification: oversized LSP frame is rejected before JSON.parse", () => {
  const stdout = new PassThrough();
  stdout.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stdout, 64);
  const messages = [];
  const errors = [];
  reader.listen((msg) => messages.push(msg));
  reader.onError((err) => errors.push(err));

  // Declared frame exceeds the 64-byte cap; reject from the header alone,
  // before any body bytes or JSON.parse are possible.
  stdout.write("Content-Length: 65\r\n\r\n");
  assert.deepEqual(messages, [], "no oversized payload may be deserialized");
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /exceeds 64 bytes/);

  const unknownLength = new PassThrough();
  unknownLength.on("error", () => {});
  const reader2 = new BoundedStreamMessageReader(unknownLength, MAX_LSP_RESPONSE_BYTES);
  const errors2 = [];
  reader2.onError((err) => errors2.push(err));
  reader2.listen(() => assert.fail("must not deliver a frame without Content-Length"));
  unknownLength.write("Content-Length: 0\r\n\r\n{}");
  assert.equal(errors2.length, 1);
  assert.match(errors2[0].message, /invalid or missing Content-Length/);
});

test("round3 verification: startup exit TOCTOU fails closed on missed exit", async () => {
  for (const behavior of [
    { exitOnListenerAttach: true, startExitCode: 9 },
    { alternatingExitStateOnAttach: true, startExitCode: 11 },
    { mutateStateOnEventAttach: "exit", mutateKind: "signalCode", mutateSignalValue: "SIGKILL" },
  ]) {
    reset();
    vscode.__setClientBehavior({ withServerProcess: true, ...behavior });
    await ext.activate(vscode.__makeContext());
    assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped", "dead child must not be running");
    const client = vscode.__state().createdClients[0];
    assert.equal(client.disposeCount, 1);
    client.nextFormatResult = exactEdit;
    const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
    const event = vscode.__makeSaveEvent(doc);
    vscode.__fireWillSave(event);
    assert.equal(event.waitUntilPromise, undefined, "no formatting after failed startup");
  }
});

test("round3 verification: machine-scope config fail-closed and args iterator cap", () => {
  assert.throws(() => assertMachineScopedConfig({}, "server.path"), /machine scope only/);
  assert.throws(
    () => assertMachineScopedConfig({ inspect() { throw new Error("hostile"); } }, "server.path"),
    /machine scope only/,
  );
  assert.throws(
    () => assertMachineScopedConfig({ inspect: () => "not-a-record" }, "server.path"),
    /machine scope only/,
  );
  assert.throws(
    () => assertMachineScopedConfig({ inspect: () => ({ workspaceValue: "rb" }) }, "server.path"),
    /machine scope only/,
  );
  assert.doesNotThrow(() =>
    assertMachineScopedConfig({ inspect: () => ({ key: "server.path", globalValue: "rb" }) }, "server.path"),
  );

  assert.throws(() => validateServerConfig("rb", { length: MAX_SERVER_ARGS + 1 }), /array of strings/);

  let iteratorYields = 0;
  const hostileArgs = ["lsp", "--stdio"];
  Object.defineProperty(hostileArgs, Symbol.iterator, {
    configurable: true,
    value: function* () {
      for (let i = 0; i < 100000; i += 1) {
        iteratorYields += 1;
        yield "--injected";
      }
    },
  });
  assert.deepEqual(validateServerConfig("rb", hostileArgs).args, ["lsp", "--stdio"]);
  assert.equal(iteratorYields, 0, "custom iterator must never be used for args validation");
});

test("round3 verification: running server with hung stop and ignored SIGTERM escalates to SIGKILL", async () => {
  reset({ stopTimeoutMs: 20 });
  const child = makeSigtermIgnoringProcess();
  vscode.__setClientBehavior({
    hangStop: true,
    ignoreSigterm: true,
    externalServerProcess: () => child,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1);
  assert.equal(client.stopCount, 0);

  // Prove the server is actually running and applying edits before deactivate.
  client.nextFormatResult = exactEdit;
  const before = vscode.__makeSaveEvent(vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }));
  vscode.__fireWillSave(before);
  const beforeEdits = await before.waitUntilPromise;
  assert.equal(beforeEdits.length, 1);
  assert.equal(beforeEdits[0].newText, "ok");

  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 1500, "hung stop must be cancelled and bounded");
  assert.equal(client.stopCount, 1, "stop must have been invoked on the running server");
  assert.equal(client.disposeCount, 1);
  assert.ok(child.signals.includes("SIGTERM"), "SIGTERM must be attempted first");
  assert.ok(child.signals.includes("SIGKILL"), "ignored SIGTERM must escalate to SIGKILL");
  assert.equal(vscode.__state().killedProcesses, 1);
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");

  client.nextFormatResult = exactEdit;
  const after = vscode.__makeSaveEvent(vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hi"] }));
  vscode.__fireWillSave(after);
  assert.equal(after.waitUntilPromise, undefined, "no formatting after deactivate");
});
