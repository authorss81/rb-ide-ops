import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { PassThrough } from "node:stream";
import {
  BoundedStreamMessageReader,
  MAX_DOCUMENT_LINES,
  MAX_LSP_EDITS,
  MAX_LSP_MESSAGE_HEADER_BYTES,
  MAX_LSP_RESPONSE_BYTES,
  MAX_SERVER_ARGS,
  isWithinFormattingResponseLimit,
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

function frame(obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  return Buffer.concat([
    Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"),
    body,
  ]);
}

async function format(document, result) {
  const client = vscode.__state().createdClients[0];
  client.nextFormatResult = result;
  const event = vscode.__makeSaveEvent(document);
  vscode.__fireWillSave(event);
  return event.waitUntilPromise;
}

test("ide-004 final slice: missing/throwing/malformed machine-scope inspect never spawns and lifecycle stays stopped", async () => {
  const inspectors = [
    ["missing inspect", undefined],
    ["non-function inspect", 42],
    ["throwing inspect", () => { throw new Error("hostile inspect"); }],
    ["null inspection", () => null],
    ["array inspection", () => []],
    ["thenable inspection", () => Promise.resolve({})],
    ["workspace override", () => ({ workspaceValue: "/tmp/evil" })],
    ["throwing scope getter", () => ({ get workspaceFolderValue() { throw new Error("boom"); } })],
  ];
  const originalGetConfiguration = vscode.workspace.getConfiguration;
  try {
    for (const [label, inspect] of inspectors) {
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
      const originalError = console.error;
      console.error = () => {};
      try {
        await ext.activate(vscode.__makeContext());
      } finally {
        console.error = originalError;
      }
      assert.equal(vscode.__state().createdClients.length, 0, `${label}: must not spawn`);
      assert.equal(vscode.__state().startCalls, 0, `${label}: start() must not be called`);
      assert.deepEqual(
        ext.__lifecycleSnapshotForTests(),
        { state: "stopped", generation: 0, exits: 0 },
        `${label}: lifecycle must not be left starting`,
      );
      const event = vscode.__makeSaveEvent(
        vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
      );
      vscode.__fireWillSave(event);
      assert.equal(event.waitUntilPromise, undefined, `${label}: formatting must stay disabled`);
    }
  } finally {
    vscode.workspace.getConfiguration = originalGetConfiguration;
  }
});

test("ide-004 final slice: hostile config getter cannot spawn or leave lifecycle stuck in starting", async () => {
  reset();
  baseConfig();
  const originalGetConfiguration = vscode.workspace.getConfiguration;
  try {
    vscode.workspace.getConfiguration = () => ({
      get() { throw new Error("hostile config getter"); },
      inspect(key) { return { key }; },
    });
    const originalError = console.error;
    console.error = () => {};
    try {
      await ext.activate(vscode.__makeContext());
    } finally {
      console.error = originalError;
    }
  } finally {
    vscode.workspace.getConfiguration = originalGetConfiguration;
  }
  assert.equal(vscode.__state().createdClients.length, 0);
  assert.deepEqual(ext.__lifecycleSnapshotForTests(), { state: "stopped", generation: 0, exits: 0 });
});

test("ide-004 final slice: server.args custom iterator and length mutation cannot bypass MAX_SERVER_ARGS", () => {
  const hostileIterator = (entries) => {
    const args = [];
    args[0] = "lsp";
    args.length = 1;
    args[Symbol.iterator] = function* () {
      for (const entry of entries) yield entry;
    };
    return args;
  };
  let lengthReads = 0;
  const mutatingLength = new Proxy(["lsp"], {
    get(target, prop, receiver) {
      if (prop === "length") {
        lengthReads += 1;
        return lengthReads === 1 ? 1 : MAX_SERVER_ARGS + 5;
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  // An iterator that yields more entries than .length is ignored completely.
  const iteratorBypass = hostileIterator(
    Array.from({ length: MAX_SERVER_ARGS + 5 }, () => "--evil"),
  );
  assert.deepEqual(ext.validateServerConfig("rb", iteratorBypass).args, ["lsp"]);

  // An oversized .length cannot hide behind a short iterator.
  const oversizedLength = ["lsp"];
  oversizedLength.length = MAX_SERVER_ARGS + 1;
  oversizedLength[Symbol.iterator] = function* () {
    yield "lsp";
  };
  assert.throws(() => ext.validateServerConfig("rb", oversizedLength), /redblue\.server\.args/);

  // A length getter that lies after the first read cannot bypass the snapshot:
  // only the snapshotted indexed entries are accepted.
  assert.deepEqual(ext.validateServerConfig("rb", mutatingLength).args, ["lsp"]);
  assert.equal(lengthReads, 1, "length must be snapshotted once");
  const exact = Array.from({ length: MAX_SERVER_ARGS }, () => "lsp");
  assert.equal(ext.validateServerConfig("rb", exact).args.length, MAX_SERVER_ARGS);
});

test("ide-004 final slice: hostile args iterator is ignored at the extension boundary", async () => {
  reset();
  const args = ["lsp"];
  args[Symbol.iterator] = function* () {
    for (let i = 0; i < 1000; i += 1) yield "--evil";
  };
  baseConfig({ "server.args": args });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.deepEqual(
    client.serverOptions.args,
    ["lsp"],
    "indexed entries only: hostile iterator values must never reach spawn",
  );
  assert.equal(client.startCount, 1);
  await ext.deactivate();

  reset();
  const oversizedArgs = ["lsp"];
  oversizedArgs.length = MAX_SERVER_ARGS + 1;
  oversizedArgs[Symbol.iterator] = function* () {
    yield "lsp";
  };
  baseConfig({ "server.args": oversizedArgs });
  const originalError = console.error;
  console.error = () => {};
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    console.error = originalError;
  }
  assert.equal(vscode.__state().createdClients.length, 0);
  assert.deepEqual(ext.__lifecycleSnapshotForTests(), { state: "stopped", generation: 0, exits: 0 });
});

test("ide-004 final slice: running server with hanging stop cancels immediately and SIGKILLs SIGTERM-ignoring child", async () => {
  reset();
  baseConfig({ stopTimeoutMs: 30000, startTimeoutMs: 100 });
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1);
  assert.equal(client.state, 2);

  // Prove the server is live and applies exact edits before shutdown.
  const before = await format(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hello"] }),
    [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "world" }],
  );
  assert.equal(before.length, 1);
  assert.equal(before[0].newText, "world");
  assert.deepEqual(
    { line: before[0].range.start.line, character: before[0].range.start.character },
    { line: 0, character: 0 },
  );

  const started = Date.now();
  await ext.deactivate();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, `deactivate must cancel hanging stop promptly, took ${elapsed}ms`);
  assert.equal(client.stopCount, 1, "stop must be attempted on the running client");
  assert.equal(client.disposeCount, 1);
  assert.ok(client._serverProcess.signals.includes("SIGTERM"), "SIGTERM must be sent first");
  assert.ok(client._serverProcess.signals.includes("SIGKILL"), "ignored SIGTERM must escalate to SIGKILL");
  assert.equal(vscode.__state().killedProcesses, 1);
  assert.deepEqual(ext.__lifecycleSnapshotForTests(), { state: "stopped", generation: 1, exits: 1 });

  const after = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hello"] }),
  );
  vscode.__fireWillSave(after);
  assert.equal(after.waitUntilPromise, undefined, "dead server must not format");
});

test("ide-004 final slice: startup fails closed on exit racing listener attachment without an exit event", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({
    withServerProcess: true,
    exitOnListenerAttach: true,
    startExitCode: 7,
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
  assert.equal(client.startCount, 0, "child observed exited before start must fail closed");
  assert.equal(client.disposeCount, 1);
  assert.deepEqual(ext.__lifecycleSnapshotForTests(), { state: "stopped", generation: 0, exits: 1 });
  const event = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined);
});

test("ide-004 final slice: line-count caps are enforced before iteration while valid documents still format", async () => {
  reset();
  baseConfig();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1);
  const validEdit = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" },
  ];

  const invalidCounts = [
    MAX_DOCUMENT_LINES + 1,
    Number.MAX_SAFE_INTEGER,
    Number.MAX_SAFE_INTEGER + 1,
    -1,
    1.5,
    NaN,
    Infinity,
    "2",
  ];
  for (const lineCount of invalidCounts) {
    let lineAtCalls = 0;
    const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
    doc.lineCount = lineCount;
    doc.lineAt = () => { lineAtCalls += 1; throw new Error("lineAt must not be called"); };
    const edits = await format(doc, validEdit);
    assert.deepEqual(edits, [], `lineCount ${String(lineCount)} must reject`);
    assert.equal(lineAtCalls, 0);
  }

  let throwingLineCountCalls = 0;
  const throwingDoc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  Object.defineProperty(throwingDoc, "lineCount", {
    get() { throwingLineCountCalls += 1; throw new Error("hostile lineCount"); },
  });
  throwingDoc.lineAt = () => { throw new Error("lineAt must not be called"); };
  assert.deepEqual(await format(throwingDoc, validEdit), []);
  assert.ok(throwingLineCountCalls >= 1);

  // Hard cap on bounds before hostile array access.
  let arraysTouched = false;
  const hostileBounds = {
    lineCount: MAX_DOCUMENT_LINES + 1,
    get lineLengths() { arraysTouched = true; throw new Error("must not read"); },
    get lineTexts() { arraysTouched = true; throw new Error("must not read"); },
  };
  assert.equal(validateDocumentBounds(hostileBounds), false);
  assert.equal(validateLspTextEdits(validEdit, hostileBounds).rejected, true);
  assert.equal(arraysTouched, false);

  // Positive control: valid response and valid document produce exact edits.
  const validDoc = vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hi"] });
  const edits = await format(validDoc, validEdit);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].newText, "ok");
  await ext.deactivate();
});

test("ide-004 final slice: oversized response is rejected before JSON.parse and without traversal", () => {
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream, 4096);
  const errors = [];
  const messages = [];
  reader.onError((error) => errors.push(error));
  reader.listen((message) => messages.push(message));

  const originalParse = JSON.parse;
  let parseCalls = 0;
  JSON.parse = (...args) => {
    parseCalls += 1;
    return originalParse(...args);
  };
  try {
    // Oversized declared frame must fail on header parse, before any body is buffered.
    stream.write(`Content-Length: ${MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n{"jsonrpc":`);
  } finally {
    JSON.parse = originalParse;
  }
  assert.equal(parseCalls, 0, "oversized frame must be rejected before JSON.parse");
  assert.equal(messages.length, 0);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /frame exceeds/);
  reader.dispose();

  // Post-deserialization response limits remain strict as defense in depth.
  assert.equal(isWithinFormattingResponseLimit({ length: MAX_LSP_EDITS + 1 }), false);
  assert.equal(
    isWithinFormattingResponseLimit(
      Array.from({ length: MAX_LSP_EDITS }, () => ({
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
        newText: "x",
      })),
    ),
    true,
  );
});

test("ide-004 final slice: near-cap LSP header split byte-by-byte is accepted and over-cap rejected", () => {
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream, 4096);
  const messages = [];
  const errors = [];
  reader.onError((error) => errors.push(error));
  reader.listen((message) => messages.push(message));

  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 7, result: [] }), "utf8");
  const baseHeader = `Content-Length: ${body.length}\r\nX-Pad: `;
  const pad = "a".repeat(MAX_LSP_MESSAGE_HEADER_BYTES - baseHeader.length - 4);
  const header = Buffer.from(`${baseHeader}${pad}\r\n\r\n`, "ascii");
  assert.equal(header.length, MAX_LSP_MESSAGE_HEADER_BYTES);
  for (let i = 0; i < header.length; i += 1) {
    stream.write(header.subarray(i, i + 1));
  }
  stream.write(body);
  assert.deepEqual(messages, [{ jsonrpc: "2.0", id: 7, result: [] }]);
  assert.equal(errors.length, 0);

  // A header separator past the header cap must fail closed even when fed
  // byte-by-byte (5 extra body-header bytes push separator index over 8192).
  const overCap = Buffer.from(`${baseHeader}${pad}aaaaa\r\n\r\n`, "ascii");
  assert.ok(overCap.length > MAX_LSP_MESSAGE_HEADER_BYTES);
  for (let i = 0; i < overCap.length; i += 1) {
    stream.write(overCap.subarray(i, i + 1));
  }
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /header exceeds limit/);
  assert.equal(messages.length, 1);
  reader.dispose();

  assert.equal(frame({ jsonrpc: "2.0", id: 1, result: [] }).length > 0, true);
});
