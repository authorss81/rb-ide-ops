import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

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
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
    ...overrides,
  });
}

async function requestFormat(document) {
  const event = vscode.__makeSaveEvent(document);
  vscode.__fireWillSave(event);
  return event.waitUntilPromise;
}

test("IDE-004 final: teardown TOCTOU rechecks process state after listener installation", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({ withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1, "server must be running before teardown");

  // Arm the raced exit only after startup observation has completed so the
  // missed exit happens between teardown's pre-check and listener attach.
  vscode.__state().clientBehavior.teardownExitOnListenerAttach = true;
  const started = Date.now();
  await ext.deactivate();
  const elapsed = Date.now() - started;

  assert.equal(client.disposeCount, 1, "client must be disposed");
  assert.ok(elapsed < 45, `raced teardown exit must skip escalation wait, took ${elapsed}ms`);
  assert.deepEqual(client._serverProcess.signals, [], "must not signal an already-exited child");
  const event = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "dead server must not format after teardown");
});

test("IDE-004 final: unreadable post-SIGTERM state escalates to SIGKILL within bound", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({ withServerProcess: true, poisonStateOnFirstKill: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1);

  const started = Date.now();
  await ext.deactivate();
  const elapsed = Date.now() - started;

  assert.ok(elapsed < 200, `teardown must remain bounded, took ${elapsed}ms`);
  assert.deepEqual(client._serverProcess.signals, ["SIGTERM", "SIGKILL"]);
  assert.equal(client.disposeCount, 1);
});

test("IDE-004 final: running server with late-resolving hung stop cancels stop and kills process tree", async () => {
  reset();
  baseConfig({ stopTimeoutMs: 20 });
  vscode.__setClientBehavior({
    withServerProcess: true,
    hangStop: true,
    ignoreSigterm: true,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1, "stop fallback requires a running server");

  const valid = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "formatted" },
  ];
  client.nextFormatResult = valid;
  const before = await requestFormat(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  assert.equal(before.length, 1, "running server must produce real edits before stop");
  assert.equal(before[0].newText, "formatted");

  // Let stop() resolve only after the bounded stop timeout has already fired,
  // verifying late resolution cannot resurrect a finalized server.
  vscode.__state().clientBehavior.lateStopMs = 120;
  delete vscode.__state().clientBehavior.hangStop;
  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 1000, "hanging stop must be bounded");
  await new Promise((resolve) => setTimeout(resolve, 180));

  assert.equal(client.stopCount, 1, "stop must be attempted exactly once");
  assert.equal(client.disposeCount, 1, "client must be disposed exactly once");
  assert.ok(client._serverProcess.signals.includes("SIGTERM"));
  assert.ok(client._serverProcess.signals.includes("SIGKILL"));
  assert.equal(client._serverProcess.killed, true);
  assert.equal(vscode.__state().killedProcesses, 1);
  const after = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(after);
  assert.equal(after.waitUntilPromise, undefined, "late stop resolution must not revive formatting");
});

test("IDE-004 final: bounded transport rejects oversized frames and headers before JSON.parse", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({ withServerProcess: true, withBoundedTransport: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const reader = client._lastTransports?.reader;
  assert.ok(reader instanceof ext.BoundedStreamMessageReader);

  let delivered = 0;
  const errors = [];
  reader.onError((error) => errors.push(error));
  reader.listen(() => {
    delivered += 1;
  });

  client._serverProcess.stdout.write(
    `Content-Length: ${ext.MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n`,
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(errors.length, 1, "oversized Content-Length must fail closed");
  assert.match(errors[0].message, /exceeds/);
  assert.equal(delivered, 0, "oversized frame must never reach JSON.parse");
  await ext.deactivate();

  reset();
  baseConfig();
  vscode.__setClientBehavior({ withServerProcess: true, withBoundedTransport: true });
  await ext.activate(vscode.__makeContext());
  const second = vscode.__state().createdClients[0];
  const headerReader = second._lastTransports?.reader;
  let headerDelivered = 0;
  const headerErrors = [];
  headerReader.onError((error) => headerErrors.push(error));
  headerReader.listen(() => {
    headerDelivered += 1;
  });
  second._serverProcess.stdout.write(
    `X-Padding: ${"a".repeat(ext.MAX_LSP_MESSAGE_HEADER_BYTES + 64)}\r\nContent-Length: 2\r\n\r\n{}`,
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(headerErrors.length >= 1, true, "oversized header block must fail closed");
  assert.match(headerErrors[0].message, /header exceeds limit/);
  assert.equal(headerDelivered, 0, "oversized header must never reach JSON.parse");
  await ext.deactivate();
});

test("IDE-004 final: hostile lineCount cannot bypass cap and valid edits are still applied", async () => {
  reset();
  baseConfig();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const validEdit = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "yes" },
  ];
  client.nextFormatResult = validEdit;

  let lineAtCalls = 0;
  const hostile = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  hostile.lineCount = ext.MAX_DOCUMENT_LINES + 1;
  hostile.lineAt = () => {
    lineAtCalls += 1;
    throw new Error("lineAt must not be called for over-cap documents");
  };
  assert.deepEqual(await requestFormat(hostile), []);
  assert.equal(lineAtCalls, 0, "harvest must not iterate when lineCount exceeds hard cap");

  const doc = vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hi"] });
  const edits = await requestFormat(doc);
  assert.equal(edits.length, 1, "valid edits must still be applied (no-op regression guard)");
  assert.equal(edits[0].newText, "yes");
  assert.equal(edits[0].range.start.line, 0);
  assert.equal(edits[0].range.end.character, 2);
  await ext.deactivate();
});
