import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import { register } from "node:module";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const {
  BoundedStreamMessageReader,
  MAX_DOCUMENT_LINES,
  MAX_LSP_RESPONSE_BYTES,
  harvestDocumentLines,
  validateDocumentBounds,
} = await import("../src/logic.ts");

function reset() {
  vscode.__reset();
  ext.__resetForTests();
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function frame(obj, eol = "\r\n") {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  return Buffer.concat([
    Buffer.from(`Content-Length: ${body.length}${eol}${eol}`, "ascii"),
    body,
  ]);
}

const baseConfig = {
  "server.path": "rb",
  "server.args": ["lsp"],
  "startTimeoutMs": 100,
  "stopTimeoutMs": 30,
  "formatOnSave": true,
  "formatTimeoutMs": 100,
};

function edit(sl, sc, el, ec, newText) {
  return {
    range: {
      start: { line: sl, character: sc },
      end: { line: el, character: ec },
    },
    newText,
  };
}

test("ide-004 final slice: body buffer grows only with delivered bytes and never allocates declared length", async () => {
  const stream = new PassThrough();
  const reader = new BoundedStreamMessageReader(stream, MAX_LSP_RESPONSE_BYTES);
  const messages = [];
  let errors = 0;
  reader.onError(() => { errors += 1; });
  reader.listen((message) => messages.push(message));

  // Declare the maximum allowed frame size but deliver only a tiny prefix.
  // The reader must not allocate the 4 MiB declared length up front.
  stream.write(`Content-Length: ${MAX_LSP_RESPONSE_BYTES}\r\n\r\n`);
  stream.write('{"jsonrpc":');
  assert.ok(
    reader.body.length <= 65536,
    `stalled frame must not allocate declared length (allocated ${reader.body.length})`,
  );
  assert.equal(errors, 0);
  assert.deepEqual(messages, []);
  reader.dispose();
  stream.destroy();

  // Now exercise genuine growth across the initial capacity boundary and
  // confirm no trailing zero padding leaks into JSON.parse.
  const payload = { jsonrpc: "2.0", id: 1, result: "x".repeat(200000) };
  const all = frame(payload);
  assert.ok(all.length > 65536, "test payload must exceed initial body capacity");
  const stream2 = new PassThrough();
  const reader2 = new BoundedStreamMessageReader(stream2, MAX_LSP_RESPONSE_BYTES);
  const received = [];
  const errors2 = [];
  const closed = new Promise((resolve) => reader2.onClose(resolve));
  reader2.onError((error) => errors2.push(error));
  reader2.listen((message) => received.push(message));
  for (let i = 0; i < all.length; i += 997) {
    stream2.write(all.subarray(i, i + 997));
  }
  stream2.end();
  await closed;
  assert.deepEqual(errors2, []);
  assert.deepEqual(received, [payload]);
});

test("ide-004 final slice: hostile document lineCount is capped before iteration or allocation", () => {
  let lineAtCalls = 0;
  const hostileDocument = {
    lineAt() {
      lineAtCalls += 1;
      return { text: "hello" };
    },
  };
  for (const lineCount of [
    Number.MAX_SAFE_INTEGER,
    MAX_DOCUMENT_LINES + 1,
    -1,
    Number.NaN,
    "3",
  ]) {
    assert.equal(harvestDocumentLines(hostileDocument, lineCount), undefined);
  }
  assert.equal(lineAtCalls, 0, "lineAt must never be called for out-of-bounds lineCount");

  const hugeLengths = Array.from({ length: MAX_DOCUMENT_LINES + 1 }, () => 1);
  assert.equal(
    validateDocumentBounds({ lineCount: MAX_DOCUMENT_LINES + 1, lineLengths: hugeLengths }),
    false,
  );
  assert.equal(
    validateDocumentBounds({ lineCount: 2, lineLengths: [1, 1000001] }),
    false,
  );
  assert.equal(
    validateDocumentBounds({ lineCount: 11, lineLengths: Array(11).fill(1000000) }),
    false,
    "total character cap must reject oversized bounds",
  );
  assert.equal(
    validateDocumentBounds({ lineCount: 1, lineLengths: [5], lineTexts: ["hello"] }),
    true,
  );
});

test("ide-004 final slice: startup fails closed when exit and client state race listener attachment", async () => {
  reset();
  vscode.__setConfig(baseConfig);
  vscode.__setClientBehavior({
    withServerProcess: true,
    exitClientStateOnListenerAttach: true,
    exitClientStateValue: 1,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client, "client must be created");
  assert.equal(client.disposeCount, 1, "client with raced exit/state must be disposed");
  assert.equal(client.startCount, 1);

  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(
    event.waitUntilPromise,
    undefined,
    "a server whose exit raced startup must never format",
  );
  assert.equal(vscode.__state().killedProcesses, 1);
});

test("ide-004 final slice: running-server hanging stop escalates SIGTERM->SIGKILL and blocks stale edits", async () => {
  reset();
  vscode.__setConfig(baseConfig);
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1, "server must be running before stop fallback");
  assert.equal(client.stopCount, 0);

  client.nextFormatResult = [edit(0, 0, 0, 2, "verified")];
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const before = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(before);
  const beforeEdits = await before.waitUntilPromise;
  assert.equal(beforeEdits.length, 1);
  assert.equal(beforeEdits[0].newText, "verified");
  assert.equal(beforeEdits[0].range.start.character, 0);
  assert.equal(beforeEdits[0].range.end.character, 2);

  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 2000, "hanging stop must remain bounded");
  await wait(120);
  assert.equal(client.stopCount, 1, "client.stop() must be attempted on running server");
  assert.equal(client.disposeCount, 1);
  assert.ok(client._serverProcess.signals.includes("SIGTERM"), "SIGTERM must be sent first");
  assert.ok(client._serverProcess.signals.includes("SIGKILL"), "ignored SIGTERM must escalate to SIGKILL");
  assert.equal(vscode.__state().killedProcesses, 1);

  client.nextFormatResult = [edit(0, 0, 0, 2, "stale")];
  const after = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hi"] }),
  );
  vscode.__fireWillSave(after);
  assert.equal(after.waitUntilPromise, undefined, "dead server must not format after stop");
});

test("ide-004 final slice: detached child ignoring SIGTERM has its process tree force-killed", async () => {
  reset();
  vscode.__setConfig(baseConfig);
  vscode.__setClientBehavior({ hangStop: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1);

  // Spawn a detached child (own process group) that ignores SIGTERM and spawns
  // an equally stubborn grandchild. Report the grandchild PID on stdout.
  const grandScript =
    "process.on('SIGTERM', () => {}); process.stdout.write(String(process.pid) + '\\n'); setInterval(() => {}, 1000);";
  const childScript = `
    const { spawn } = require('node:child_process');
    process.on('SIGTERM', () => {});
    const grand = spawn(process.execPath, ['-e', ${JSON.stringify(grandScript)}], { stdio: ['ignore', 'pipe', 'ignore'] });
    grand.stdout.once('data', (data) => process.stdout.write('GRAND:' + data.toString() + '\\n'));
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ["-e", childScript], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  let grandPid;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("process tree did not become ready")), 5000);
    child.stdout.on("data", (data) => {
      const match = /GRAND:(\d+)/.exec(String(data));
      if (match) {
        grandPid = Number(match[1]);
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
  });
  assert.ok(typeof grandPid === "number" && grandPid > 1);
  assert.ok(typeof child.pid === "number" && child.pid > 1);
  // Simulate a client whose kill() is a silent no-op so only the process-group
  // fallback can terminate the stubborn tree.
  let killCalls = 0;
  child.kill = () => { killCalls += 1; return undefined; };
  client._serverProcess = child;

  const childExited = new Promise((resolve) => child.once("exit", resolve));
  try {
    const started = Date.now();
    await ext.deactivate();
    assert.ok(Date.now() - started < 2000, "process-tree teardown must remain bounded");
    await Promise.race([childExited, wait(1000)]);
    assert.ok(killCalls >= 2, "SIGTERM must escalate to SIGKILL");
    const isAlive = (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return error.code === "EPERM";
      }
    };
    await wait(60);
    assert.equal(isAlive(child.pid), false, "stubborn child must not survive teardown");
    assert.equal(isAlive(grandPid), false, "stubborn grandchild must not survive teardown");
  } finally {
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
    try { process.kill(child.pid, "SIGKILL"); } catch {}
    try { process.kill(grandPid, "SIGKILL"); } catch {}
  }
});
