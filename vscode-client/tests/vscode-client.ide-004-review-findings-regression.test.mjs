import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { register } from "node:module";
import {
  BoundedStreamMessageReader,
  MAX_DOCUMENT_LINES,
  MAX_LSP_RESPONSE_BYTES,
  validateDocumentBounds,
  validateLspTextEdits,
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

test("ide-004 review: running server hanging stop falls back to bounded SIGKILL teardown", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1, "server must actually be running (not a start-validation failure)");
  assert.equal(client.stopCount, 0);

  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" },
  ];
  const before = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(before);
  const beforeEdits = await before.waitUntilPromise;
  assert.equal(beforeEdits.length, 1);
  assert.equal(beforeEdits[0].newText, "ok");

  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 2000, "deactivate must stay bounded when stop hangs");
  assert.equal(client.stopCount, 1, "stop must be attempted on the running server");
  assert.equal(client.disposeCount, 1);
  const signals = client._serverProcess.signals;
  assert.ok(signals.includes("SIGTERM"), "SIGTERM must be sent first");
  assert.ok(signals.includes("SIGKILL"), "SIGTERM-ignoring child must escalate to SIGKILL");
  assert.ok(signals.indexOf("SIGTERM") < signals.indexOf("SIGKILL"));
  assert.equal(vscode.__state().killedProcesses, 1);

  const after = vscode.__makeSaveEvent(vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hi"] }));
  vscode.__fireWillSave(after);
  assert.equal(after.waitUntilPromise, undefined, "stopped server must not format");
});

test("ide-004 review: startup exit TOCTOU after listener registration fails closed", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({ withServerProcess: true, exitOnListenerAttach: true, startExitCode: 9 });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.disposeCount, 1, "process that exited during attach must be finalized");
  const event = vscode.__makeSaveEvent(vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }));
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "dead child must never be marked running");
});

test("ide-004 review: hostile alternating exit state cannot hide a dead startup child", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({
    withServerProcess: true,
    alternatingExitStateOnAttach: true,
    startExitCode: 13,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.disposeCount, 1);
  const event = vscode.__makeSaveEvent(vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }));
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
});

test("ide-004 review: unbounded document line counts are rejected before iteration", async () => {
  reset();
  baseConfig();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  let lineAtCalls = 0;
  const doc = {
    uri: { toString() { return "file:///huge.rbl"; } },
    languageId: "redblue",
    version: 1,
    lineCount: MAX_DOCUMENT_LINES + 1,
    isClosed: false,
    lineAt() { lineAtCalls += 1; return { text: "x" }; },
  };
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "x" },
  ];
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.deepEqual(await event.waitUntilPromise, []);
  assert.equal(lineAtCalls, 0, "oversized lineCount must be rejected before harvesting lines");

  // Logic-level helpers also bound arbitrary line counts before touching arrays.
  assert.equal(validateDocumentBounds({ lineCount: MAX_DOCUMENT_LINES + 1 }), false);
  let boundArrayReads = 0;
  const hostileBound = {
    lineCount: MAX_DOCUMENT_LINES + 1,
    get lineLengths() { boundArrayReads += 1; throw new Error("must not inspect lineLengths"); },
    get lineTexts() { boundArrayReads += 1; throw new Error("must not inspect lineTexts"); },
  };
  const rejected = validateLspTextEdits([], hostileBound);
  assert.equal(rejected.rejected, true);
  assert.deepEqual(rejected.edits, []);
  assert.equal(boundArrayReads, 0);
});

test("ide-004 review: transport rejects oversized LSP frames before JSON.parse", () => {
  const stdout = new PassThrough();
  stdout.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stdout, MAX_LSP_RESPONSE_BYTES);
  const errors = [];
  reader.onError((error) => errors.push(error));
  reader.listen(() => assert.fail("oversized frame must not be delivered"));

  const originalParse = JSON.parse;
  let parseCalls = 0;
  JSON.parse = (...args) => {
    parseCalls += 1;
    return Reflect.apply(originalParse, JSON, args);
  };
  try {
    stdout.write(`Content-Length: ${MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n`);
  } finally {
    JSON.parse = originalParse;
  }
  assert.equal(parseCalls, 0, "frame cap must reject before JSON.parse materializes payload");
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /exceeds/);
});

test("ide-004 review: SIGTERM-ignoring server is killed on restart with bounded escalation", async () => {
  reset();
  baseConfig({ stopTimeoutMs: 20 });
  vscode.__setClientBehavior({ ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const first = vscode.__state().createdClients[0];
  assert.ok(first);
  const started = Date.now();
  await vscode.__runCommand("redblue.restartServer");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(Date.now() - started < 2000, "restart teardown must stay bounded");
  const signals = first._serverProcess.signals;
  assert.ok(signals.includes("SIGTERM"));
  assert.ok(signals.includes("SIGKILL"));
  assert.equal(first._serverProcess.signalCode, "SIGKILL");
  assert.equal(first.disposeCount, 1);
  assert.ok(vscode.__state().createdClients.length >= 2, "replacement server should start after teardown");
  await ext.deactivate();
});
