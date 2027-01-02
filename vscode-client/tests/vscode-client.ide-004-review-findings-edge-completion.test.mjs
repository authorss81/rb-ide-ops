import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { register } from "node:module";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const {
  BoundedStreamMessageReader,
  MAX_DOCUMENT_LINE_LENGTH,
  MAX_DOCUMENT_LINES,
  MAX_LSP_RESPONSE_BYTES,
  MAX_STOP_TIMEOUT_MS,
  harvestDocumentLines,
} = await import("../src/logic.ts");

const BASE_CONFIG = {
  "server.path": "rb",
  "server.args": ["lsp"],
  "startTimeoutMs": 100,
  "stopTimeoutMs": 100,
  "formatOnSave": true,
  "formatTimeoutMs": 100,
};

function reset(overrides = {}) {
  vscode.__reset();
  ext.__resetForTests();
  vscode.__setConfig({ ...BASE_CONFIG, ...overrides });
}

function makeFramed(payload) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  return Buffer.concat([
    Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"),
    body,
  ]);
}

test("review findings completion: deactivate cancels a max-stopTimeout hanging stop immediately and escalates SIGKILL", async () => {
  reset({ stopTimeoutMs: MAX_STOP_TIMEOUT_MS });
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client, "running client must exist");
  assert.equal(client.startCount, 1);
  assert.deepEqual(ext.__lifecycleSnapshotForTests(), { state: "running", generation: 1, exits: 0 });

  const started = Date.now();
  await ext.deactivate();
  const elapsed = Date.now() - started;
  assert.ok(
    elapsed < 1000,
    `deactivate must cancel a ${MAX_STOP_TIMEOUT_MS}ms stop immediately (took ${elapsed}ms)`,
  );
  assert.equal(client.stopCount, 1, "stop must be attempted on the running server");
  assert.equal(client.disposeCount, 1);
  assert.ok(client._serverProcess.signals.includes("SIGTERM"));
  assert.ok(client._serverProcess.signals.includes("SIGKILL"));
  assert.ok(
    client._serverProcess.signals.indexOf("SIGTERM") <
      client._serverProcess.signals.indexOf("SIGKILL"),
    "SIGKILL must follow SIGTERM",
  );
  assert.equal(vscode.__state().killedProcesses, 1);
  assert.equal(ext.__lifecycleSnapshotForTests().state, "stopped");

  const event = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hi"] }),
  );
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "stopped server must not format after deactivate");
});

test("review findings completion: startup TOCTOU catches process exit during a later error-hook registration", async () => {
  reset();
  vscode.__setClientBehavior({
    withServerProcess: true,
    mutateStateOnEventAttach: "error",
    mutateKind: "exitCode",
    mutateExitCodeValue: 23,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.disposeCount, 1, "exited-during-attach client must be disposed");
  assert.equal(ext.__lifecycleSnapshotForTests().state, "stopped");
  const event = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(event);
  assert.equal(
    event.waitUntilPromise,
    undefined,
    "process exit observed only by post-attach recheck must not be marked running",
  );
});

test("review findings completion: document harvesting stops at line/length caps before allocating remaining lines", () => {
  let calls = 0;
  const overCountDoc = {
    lineAt() {
      calls += 1;
      return { text: "x" };
    },
  };
  assert.equal(harvestDocumentLines(overCountDoc, MAX_DOCUMENT_LINES + 1), undefined);
  assert.equal(calls, 0, "lineAt must not be invoked above MAX_DOCUMENT_LINES");

  calls = 0;
  const oversizedLineDoc = {
    lineAt() {
      calls += 1;
      return { text: "a".repeat(MAX_DOCUMENT_LINE_LENGTH + 1) };
    },
  };
  assert.equal(harvestDocumentLines(oversizedLineDoc, 10), undefined);
  assert.equal(calls, 1, "harvest must stop on the first oversized line");

  // Exact cap boundary accepted without traversing beyond lineCount.
  calls = 0;
  const exactDoc = {
    lineAt(index) {
      calls += 1;
      return { text: index === 0 ? "a".repeat(MAX_DOCUMENT_LINE_LENGTH) : "" };
    },
  };
  const harvested = harvestDocumentLines(exactDoc, 2);
  assert.ok(harvested);
  assert.equal(harvested.lineCount, 2);
  assert.equal(calls, 2);
});

test("review findings completion: bounded transport rejects oversized and surrogate-split string chunks without parsing", () => {
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream, 128);
  const errors = [];
  const messages = [];
  reader.onError((err) => errors.push(err));
  reader.listen((msg) => messages.push(msg));

  // Oversized Content-Length declared via a large string chunk (string chunks
  // are sliced in bounded pieces, but the frame cap still rejects before body).
  stream.write(`Content-Length: ${MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n`);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /exceeds/);
  assert.deepEqual(messages, []);
  reader.dispose();

  // A string chunk whose slice boundary falls between a UTF-16 surrogate pair
  // must keep the pair together and decode the frame correctly.
  const stream2 = new PassThrough();
  stream2.on("error", () => {});
  const reader2 = new BoundedStreamMessageReader(stream2, 128 * 1024);
  const messages2 = [];
  const errors2 = [];
  reader2.onError((err) => errors2.push(err));
  reader2.listen((msg) => messages2.push(msg));
  const payload = { id: 1, result: [{ newText: "a" + "😀".repeat(5000) + "z" }] };
  const framed = makeFramed(payload).toString("utf8");
  // Deliver as a single string so the reader must slice it into bounded pieces.
  stream2.write(framed);
  assert.deepEqual(errors2, []);
  assert.equal(messages2.length, 1);
  assert.equal(messages2[0].result[0].newText, payload.result[0].newText);
  reader2.dispose();
});
