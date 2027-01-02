import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { PassThrough } from "node:stream";
import {
  BoundedStreamMessageReader,
  MAX_DOCUMENT_LINES,
  MAX_STRING_CHUNK_CHARS,
  MAX_LSP_RESPONSE_BYTES,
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
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
    ...overrides,
  });
}

function frame(obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  return Buffer.concat([
    Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"),
    body,
  ]);
}

test("review final: large string stream chunk is sliced without corrupting multi-byte UTF-8 across boundaries", async () => {
  // Pad the first frame so its emoji payload straddles a MAX_STRING_CHUNK_CHARS
  // slice boundary when delivered as one giant string event.
  const pad = " ".repeat(MAX_STRING_CHUNK_CHARS * 2 - 40);
  const first = { id: 1, result: [{ newText: pad + "😀".repeat(40) }] };
  const payload = frame(first).toString("utf8") + frame({ id: 2, result: [] }).toString("utf8");
  assert.ok(payload.length > MAX_STRING_CHUNK_CHARS * 2, "chunk must span several slices");

  const stream = new PassThrough();
  const reader = new BoundedStreamMessageReader(stream, MAX_LSP_RESPONSE_BYTES);
  const messages = [];
  const errors = [];
  reader.onError((error) => errors.push(error));
  reader.listen((msg) => messages.push(msg));
  stream.write(payload);

  assert.equal(errors.length, 0);
  assert.equal(messages.length, 2);
  assert.deepEqual(messages[0], first);
  assert.deepEqual(messages[1], { id: 2, result: [] });
  reader.dispose();
});

test("review final: huge string chunk with oversized declared frame rejects before body buffering", () => {
  const stream = new PassThrough();
  const reader = new BoundedStreamMessageReader(stream, 1024);
  const messages = [];
  const errors = [];
  let destroyed = false;
  stream.destroy = () => { destroyed = true; return stream; };
  reader.onError((error) => errors.push(error));
  reader.listen((msg) => messages.push(msg));
  const padding = frame({ id: 1 }).toString("utf8").repeat(400);
  stream.write(`${padding}Content-Length: 999999999\r\n\r\n`);

  assert.equal(messages.length, 400);
  assert.deepEqual(messages[0], { id: 1 });
  assert.equal(errors.length, 1, "oversized Content-Length must fail closed");
  assert.match(errors[0].message, /frame exceeds/);
  assert.equal(destroyed, true);
  reader.dispose();
});

test("review final: machine-scope inspector returning a thenable/revoked proxy never spawns", async () => {
  for (const makeInspection of [
    () => Proxy.revocable({}, {}),
    () => ({ then(resolve) { resolve({}); } }),
  ]) {
    reset();
    baseConfig();
    const entry = makeInspection();
    if (entry.revoke) entry.revoke();
    const originalGetConfiguration = vscode.workspace.getConfiguration;
    vscode.workspace.getConfiguration = () => ({
      get(key, fallback) {
        return vscode.__state().config[key] ?? fallback;
      },
      inspect() {
        return entry.proxy ?? entry;
      },
    });
    const originalError = console.error;
    console.error = () => {};
    try {
      await ext.activate(vscode.__makeContext());
    } finally {
      console.error = originalError;
      vscode.workspace.getConfiguration = originalGetConfiguration;
    }
    assert.equal(vscode.__state().createdClients.length, 0);
    assert.equal(vscode.__state().startCalls, 0);
  }
});

test("review final: exact MAX_DOCUMENT_LINES harvest applies valid edit and one extra line fails closed", async () => {
  reset();
  baseConfig();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  client.nextFormatResult = [
    {
      range: { start: { line: MAX_DOCUMENT_LINES - 1, character: 0 }, end: { line: MAX_DOCUMENT_LINES - 1, character: 0 } },
      newText: "ok",
    },
  ];
  const lines = new Array(MAX_DOCUMENT_LINES).fill("");
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  const edits = await event.waitUntilPromise;
  assert.equal(edits.length, 1, "exact line-count cap must be accepted");
  assert.equal(edits[0].newText, "ok");
  assert.equal(edits[0].range.start.line, MAX_DOCUMENT_LINES - 1);

  const overDoc = vscode.__makeDocument({
    languageId: "redblue",
    version: 2,
    lines: new Array(MAX_DOCUMENT_LINES + 1).fill(""),
  });
  const overEvent = vscode.__makeSaveEvent(overDoc);
  vscode.__fireWillSave(overEvent);
  assert.deepEqual(await overEvent.waitUntilPromise, [], "one line over cap must fail closed");
});

test("review final: hanging stop on running server is cancelled on deactivate with SIGKILL escalation", async () => {
  reset();
  baseConfig({ stopTimeoutMs: 30000 });
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1);

  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 1000, "dispose must cancel the hung stop immediately");
  assert.equal(client.stopCount, 1);
  assert.equal(client.disposeCount, 1);
  assert.ok(client._serverProcess.signals.includes("SIGTERM"));
  assert.ok(client._serverProcess.signals.includes("SIGKILL"));
  assert.equal(client._serverProcess.signalCode, "SIGKILL");

  const event = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "finalized server must not format");
});
