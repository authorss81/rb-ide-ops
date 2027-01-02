import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const { MAX_DOCUMENT_LINE_LENGTH, MAX_DOCUMENT_LINES, MAX_DOCUMENT_TOTAL_CHARS } =
  await import("../src/logic.ts");

function reset() {
  vscode.__reset();
  ext.__resetForTests();
}

function baseConfig(stopTimeoutMs = 20) {
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    stopTimeoutMs,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
}

async function format(document) {
  const event = vscode.__makeSaveEvent(document);
  vscode.__fireWillSave(event);
  return event.waitUntilPromise;
}

test("IDE-004: replacing the child process detaches stale exit hooks so an old exit cannot kill the new server", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({ withServerProcess: true, replaceProcessOnStart: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1, "server must be running");
  const oldProcess = client._previousServerProcess;
  assert.ok(oldProcess, "start must have replaced the initial process ref");
  assert.notEqual(client._serverProcess, oldProcess);
  assert.equal(oldProcess.__listenerCount("exit"), 0, "superseded child must not retain exit hooks");

  const document = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" },
  ];
  oldProcess.__emit("exit");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(client.disposeCount, 0, "old child exit must not finalize the live server");
  const edits = await format(document);
  assert.equal(edits.length, 1, "live server must still format after superseded child exits");
  assert.equal(edits[0].newText, "ok");
  await ext.deactivate();
});

test("IDE-004: bounded transport rejects an oversized frame before JSON.parse", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({ withServerProcess: true, withBoundedTransport: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1);
  const reader = client._lastTransports?.reader;
  assert.ok(reader instanceof ext.BoundedStreamMessageReader, "transport reader must be bounded");
  const errors = [];
  reader.onError((error) => errors.push(error));
  reader.listen(() => {
    throw new Error("oversized frame must never reach JSON.parse");
  });
  client._serverProcess.stdout.write(
    `Content-Length: ${ext.MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n`,
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(errors.length, 1, "oversized Content-Length must fail closed");
  assert.match(errors[0].message, /exceeds/);
  await ext.deactivate();
});

test("IDE-004: total document character cap bounds line harvesting before allocations", async () => {
  reset();
  baseConfig();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const validEdit = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: "x" },
  ];
  client.nextFormatResult = validEdit;

  let calls = 0;
  const hugeTotal = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["a"] });
  hugeTotal.lineCount = Math.min(MAX_DOCUMENT_LINES, 1000);
  const longLine = "x".repeat(20000);
  hugeTotal.lineAt = () => {
    calls += 1;
    return { text: longLine };
  };
  assert.deepEqual(await format(hugeTotal), []);
  assert.ok(calls > 0, "harvest must begin for a within-cap lineCount");
  assert.ok(
    calls <= Math.ceil(MAX_DOCUMENT_TOTAL_CHARS / longLine.length) + 1,
    `harvest must stop at the total character cap (saw ${calls} lineAt calls)`,
  );

  let overLengthCalls = 0;
  const overLength = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["a"] });
  overLength.lineCount = 1;
  overLength.lineAt = () => {
    overLengthCalls += 1;
    return { text: "x".repeat(MAX_DOCUMENT_LINE_LENGTH + 1) };
  };
  assert.deepEqual(await format(overLength), []);
  assert.equal(overLengthCalls, 1, "a single over-length line must be rejected immediately");
  await ext.deactivate();
});

test("IDE-004: hanging stop during restart escalates SIGKILL and cleanly starts the replacement server", async () => {
  if (process.platform === "win32") return;
  reset();
  baseConfig(20);
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const first = vscode.__state().createdClients[0];
  assert.equal(first.startCount, 1);

  const document = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  first.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "formatted!" },
  ];
  const before = await format(document);
  assert.equal(before.length, 1, "live server must produce non-empty edits before restart");
  assert.equal(before[0].newText, "formatted!");

  const started = Date.now();
  await vscode.__runCommand("redblue.restartServer");
  assert.ok(Date.now() - started < 2000, "hanging stop must be cancelled/bounded on restart");
  assert.equal(first.stopCount, 1, "stop must have been attempted on the running server");
  assert.equal(first.disposeCount, 1);
  assert.ok(first._serverProcess.signals.includes("SIGKILL"), "ignored SIGTERM must escalate to SIGKILL");
  assert.equal(vscode.__state().createdClients.length, 2, "restart must create a replacement server");

  const second = vscode.__state().createdClients[1];
  assert.equal(second.startCount, 1, "replacement server must start");
  second.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "after-restart" },
  ];
  document.version += 1;
  const after = await format(document);
  assert.equal(after.length, 1);
  assert.equal(after[0].newText, "after-restart");

  const stopped = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - stopped < 2000, "deactivate after hung-stop restart must remain bounded");
  assert.equal(second.disposeCount, 1);
  document.version += 1;
  assert.equal(await format(document), undefined, "dead server must not format after deactivate");
});

test("IDE-004: deactivate cancels an in-flight formatting request while stopping a hanging server", async () => {
  reset();
  baseConfig(30000);
  vscode.__setClientBehavior({
    hangStop: true,
    ignoreSigterm: true,
    withServerProcess: true,
    hangRequest: true,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1);
  const document = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const pending = format(document);
  await new Promise((resolve) => setTimeout(resolve, 10));

  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 2000, "deactivate must cancel pending work immediately");
  assert.deepEqual(await pending, [], "cancelled formatting must resolve to no edits");
  assert.equal(client.stopCount, 1);
  assert.ok(client._serverProcess.signals.includes("SIGKILL"));
});
