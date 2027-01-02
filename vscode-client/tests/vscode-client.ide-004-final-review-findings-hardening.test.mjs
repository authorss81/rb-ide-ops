import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { register } from "node:module";
import {
  BoundedStreamMessageReader,
  MAX_DOCUMENT_LINES,
  MAX_LSP_EDITS,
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

test("ide-004 final review: running server ignoring SIGTERM is SIGKILLed within bounded deactivate", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1, "server must be running before teardown");
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" },
  ];
  const before = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(before);
  const edits = await before.waitUntilPromise;
  assert.equal(edits.length, 1);
  assert.equal(edits[0].newText, "ok");

  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 2000, "deactivate must be bounded even with a hung stop");
  const signals = client._serverProcess.signals;
  assert.ok(signals.includes("SIGTERM"), "SIGTERM must be attempted first");
  assert.ok(signals.includes("SIGKILL"), "SIGTERM-ignoring child must escalate to SIGKILL");
  assert.ok(signals.indexOf("SIGTERM") < signals.indexOf("SIGKILL"));
  assert.equal(client.stopCount, 1);
  assert.equal(client.disposeCount, 1);
  assert.equal(vscode.__state().killedProcesses, 1);

  const afterDoc = vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hi"] });
  const after = vscode.__makeSaveEvent(afterDoc);
  vscode.__fireWillSave(after);
  assert.equal(after.waitUntilPromise, undefined, "stopped server must not accept formatting");
});

test("ide-004 final review: alternating process exit getters cannot hide a dead startup child", async () => {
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
  assert.equal(client.disposeCount, 1, "dead child with alternating state must be finalized");
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "dead server must not be marked running");
});

test("ide-004 final review: document bounds over line cap fail before touching hostile arrays", () => {
  let lengthReads = 0;
  const hostileLengths = {
    get length() {
      lengthReads += 1;
      throw new Error("must not inspect oversized document arrays");
    },
    get 0() {
      throw new Error("must not index oversized document arrays");
    },
  };
  const bounds = {
    lineCount: MAX_DOCUMENT_LINES + 1,
    lineLengths: hostileLengths,
    lineTexts: hostileLengths,
  };
  assert.equal(validateDocumentBounds(bounds), false);
  assert.equal(lengthReads, 0, "lineCount cap must be checked before array lengths");

  let editTouches = 0;
  const hostileEdits = {
    get length() {
      editTouches += 1;
      throw new Error("must not inspect oversized edit arrays");
    },
    get 0() {
      editTouches += 1;
      throw new Error("must not index oversized edit arrays");
    },
  };
  const result = validateLspTextEdits(hostileEdits, {
    lineCount: MAX_DOCUMENT_LINES + 1,
    lineLengths: [],
    lineTexts: [],
  });
  assert.equal(result.rejected, true);
  assert.deepEqual(result.edits, []);
  assert.equal(editTouches, 0, "bounds line cap must reject before edit array access");

  // A valid-shaped over-cap edit array is rejected by the edit-count cap.
  const overCapEdits = [];
  overCapEdits.length = MAX_LSP_EDITS + 1;
  assert.equal(validateLspTextEdits(overCapEdits, { lineCount: 1, lineLengths: [0], lineTexts: [""] }).rejected, true);
});

test("ide-004 final review: bounded reader rejects duplicate/oversized headers before JSON.parse", () => {
  const stdout = new PassThrough();
  stdout.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stdout, MAX_LSP_RESPONSE_BYTES);
  const errors = [];
  reader.listen(() => assert.fail("invalid frame must not be delivered"));
  reader.onError((error) => errors.push(error));

  const originalParse = JSON.parse;
  let parseCalls = 0;
  JSON.parse = (...args) => {
    parseCalls += 1;
    return Reflect.apply(originalParse, JSON, args);
  };
  try {
    stdout.write(
      `Content-Length: 2\r\nContent-Length: 2\r\nContent-Type: application/vscode-jsonrpc; charset=utf-8\r\n\r\n{}`,
    );
  } finally {
    JSON.parse = originalParse;
  }
  assert.equal(parseCalls, 0, "duplicate Content-Length must fail before JSON.parse");
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /Content-Length/);

  const stdout2 = new PassThrough();
  stdout2.on("error", () => {});
  const reader2 = new BoundedStreamMessageReader(stdout2, MAX_LSP_RESPONSE_BYTES);
  const errors2 = [];
  reader2.listen(() => assert.fail("oversized declared frame must not be delivered"));
  reader2.onError((error) => errors2.push(error));
  stdout2.write(`Content-Length: ${MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n`);
  assert.equal(errors2.length, 1);
  assert.match(errors2[0].message, /exceeds/);
});
