import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { register } from "node:module";

import {
  BoundedStreamMessageReader,
  MAX_DOCUMENT_LINES,
  MAX_LSP_RESPONSE_BYTES,
  MAX_SERVER_ARGS,
  assertMachineScopedConfig,
  readMachineScopedConfigValue,
  validateDocumentBounds,
  validateServerConfig,
} from "../src/logic.ts";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");

const BASE_CONFIG = {
  "server.path": "rb",
  "server.args": ["lsp"],
  "startTimeoutMs": 100,
  "stopTimeoutMs": 20,
  "formatOnSave": true,
  "formatTimeoutMs": 100,
};

function reset(overrides = {}) {
  vscode.__reset();
  ext.__resetForTests();
  vscode.__setConfig({ ...BASE_CONFIG, ...overrides });
}

function fireSave(document, result) {
  const client = vscode.__state().createdClients.at(-1);
  assert.ok(client, "active client must exist");
  if (result !== undefined) client.nextFormatResult = result;
  const event = vscode.__makeSaveEvent(document);
  vscode.__fireWillSave(event);
  return event;
}

test("final slice hardening: running server hung stop cancels promptly and enforces SIGTERM -> SIGKILL order", async () => {
  reset({ stopTimeoutMs: 30000 });
  vscode.__setClientBehavior({
    withServerProcess: true,
    hangStop: true,
    ignoreSigterm: true,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1, "server must be running before stop fallback");
  assert.equal(client.stopCount, 0);

  // Prove the server is genuinely live and formatting before teardown.
  const before = fireSave(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
    [
      {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
        newText: "OK",
      },
    ],
  );
  const beforeEdits = await before.waitUntilPromise;
  assert.equal(beforeEdits.length, 1, "running server must apply one exact edit");
  assert.equal(beforeEdits[0].newText, "OK");
  assert.equal(beforeEdits[0].range.start.line, 0);
  assert.equal(beforeEdits[0].range.start.character, 0);
  assert.equal(beforeEdits[0].range.end.character, 2);

  const started = Date.now();
  await ext.deactivate();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, `deactivate must cancel hung stop promptly (took ${elapsed}ms)`);

  const signals = client._serverProcess.signals;
  assert.ok(signals.includes("SIGTERM"), "SIGTERM must be attempted first");
  assert.ok(signals.includes("SIGKILL"), "ignored SIGTERM must escalate to SIGKILL");
  assert.ok(
    signals.indexOf("SIGTERM") < signals.indexOf("SIGKILL"),
    "SIGTERM must precede SIGKILL escalation",
  );
  assert.equal(client.stopCount, 1, "stop must be attempted on the running server");
  assert.equal(client.disposeCount, 1);
  assert.equal(client._serverProcess.signalCode, "SIGKILL");
  assert.equal(vscode.__state().killedProcesses, 1);
  assert.deepEqual(ext.__lifecycleSnapshotForTests(), {
    state: "stopped",
    generation: 1,
    exits: 1,
  });

  const after = fireSave(
    vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hi"] }),
    [
      {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
        newText: "stale",
      },
    ],
  );
  assert.equal(after.waitUntilPromise, undefined, "torn-down server must not format");
});

test("final slice hardening: invalid stop timeout is rejected and is distinct from running stop fallback", async () => {
  reset({ stopTimeoutMs: -1 });
  const originalError = console.error;
  console.error = () => {};
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    console.error = originalError;
  }
  assert.equal(vscode.__state().createdClients.length, 0, "invalid stopTimeoutMs must reject before client creation");
  assert.equal(vscode.__state().startCalls, 0);
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");
});

test("final slice hardening: startup fails closed when all termination hook registrations throw", async () => {
  reset();
  vscode.__setClientBehavior({
    withServerProcess: true,
    throwOnOnceEvents: ["exit", "close"],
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
  assert.equal(client.disposeCount, 1, "unobservable exit hook must fail closed");
  assert.equal(vscode.__state().killedProcesses, 1, "unobservable child must be torn down");
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");
  const event = fireSave(vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }));
  assert.equal(event.waitUntilPromise, undefined, "unobservable dead server must not be running");
});

test("final slice hardening: startup TOCTOU detects client state transition during post-start hook registration", async () => {
  reset();
  vscode.__setClientBehavior({
    withServerProcess: true,
    deferServerProcess: true,
    mutateStateOnEventAttach: "error",
    mutateKind: "clientState",
    mutateClientStateValue: 4,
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
  assert.equal(client.disposeCount, 1, "client transitioning away from Running during attach must finalize");
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");
  const event = fireSave(vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }));
  assert.equal(event.waitUntilPromise, undefined);
});

test("final slice hardening: machine-scope guard rejects inherited language accessors and preserves indexed args", () => {
  const inherited = Object.create({});
  Object.defineProperty(inherited, "workspaceFolderLanguageValue", {
    configurable: true,
    get() {
      throw new Error("hostile inherited language override");
    },
  });
  assert.throws(
    () => assertMachineScopedConfig({ inspect: () => inherited }, "server.path"),
    /machine scope only/,
  );

  const args = ["lsp"];
  Object.defineProperty(args, Symbol.iterator, {
    configurable: true,
    get() {
      throw new Error("iterator must never be consulted");
    },
  });
  const validated = validateServerConfig("rb", args);
  assert.deepEqual(validated.args, ["lsp"]);

  const mismatched = {
    get: () => "rb",
    inspect: (key) => ({ key, globalValue: "rb", workspaceLanguageValue: ["--evil"] }),
  };
  assert.throws(
    () => readMachineScopedConfigValue(mismatched, "server.path", "rb"),
    /machine scope only/,
  );
});

test("final slice hardening: args length is snapshotted once and hostile index mutation cannot widen argv", () => {
  const backing = ["lsp", "--evil-1", "--evil-2", "--evil-3"];
  let lengthReads = 0;
  let indexReads = 0;
  const args = new Proxy(backing, {
    get(target, prop, receiver) {
      if (prop === "length") {
        lengthReads += 1;
        return lengthReads === 1 ? 1 : MAX_SERVER_ARGS;
      }
      if (prop === "0") {
        indexReads += 1;
        return indexReads === 1 ? "lsp" : "--mutated";
      }
      if (prop === Symbol.iterator) {
        return function* () {
          for (let i = 0; i < MAX_SERVER_ARGS * 2; i += 1) yield "--iterator-smuggled";
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const validated = validateServerConfig("rb", args);
  assert.equal(lengthReads, 1, "args length must be snapshotted exactly once");
  assert.equal(indexReads, 1, "each indexed arg must be read at most once");
  assert.deepEqual(validated.args, ["lsp"]);
});

test("final slice hardening: oversized document line count rejects before any lineAt call or bounds array access", async () => {
  reset();
  await ext.activate(vscode.__makeContext());

  let lineAtCalls = 0;
  const doc = {
    uri: { toString() { return "file:///hostile.rbl"; } },
    languageId: "redblue",
    version: 1,
    isClosed: false,
    get lineCount() {
      return MAX_DOCUMENT_LINES + 1;
    },
    lineAt() {
      lineAtCalls += 1;
      throw new Error("lineAt must never be called");
    },
  };
  const event = fireSave(doc, [
    {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
      newText: "x",
    },
  ]);
  assert.deepEqual(await event.waitUntilPromise, []);
  assert.equal(lineAtCalls, 0, "over-cap lineCount must be rejected before iteration");

  let arrayTouches = 0;
  const hostileArrays = {
    get length() {
      arrayTouches += 1;
      throw new Error("oversized bounds must not touch arrays");
    },
    get 0() {
      arrayTouches += 1;
      throw new Error("oversized bounds must not touch array elements");
    },
  };
  assert.equal(
    validateDocumentBounds({
      lineCount: MAX_DOCUMENT_LINES + 1,
      lineLengths: hostileArrays,
      lineTexts: hostileArrays,
    }),
    false,
  );
  assert.equal(arrayTouches, 0, "line cap must be enforced before reading bounds arrays");
  await ext.deactivate();
});

test("final slice hardening: bounded reader rejects an oversized split header before allocating body or parsing JSON", () => {
  const stream = new PassThrough();
  stream.on("error", () => {});
  let destroyed = false;
  const originalDestroy = stream.destroy.bind(stream);
  stream.destroy = (...args) => {
    destroyed = true;
    return originalDestroy(...args);
  };

  const reader = new BoundedStreamMessageReader(stream, 64);
  const errors = [];
  const messages = [];
  reader.onError((error) => errors.push(error));
  reader.listen((message) => messages.push(message));

  const originalParse = JSON.parse;
  let parseCalls = 0;
  JSON.parse = (...args) => {
    parseCalls += 1;
    return Reflect.apply(originalParse, JSON, args);
  };
  try {
    const header = `Content-Length: ${65}\r\n\r\n`;
    for (const byte of Buffer.from(header, "ascii")) {
      stream.write(Buffer.from([byte]));
    }
  } finally {
    JSON.parse = originalParse;
  }

  assert.equal(parseCalls, 0, "oversized frame must be rejected before JSON.parse");
  assert.equal(messages.length, 0, "oversized frame must not deliver a message");
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /exceeds 64 bytes/);
  assert.equal(reader.body?.length ?? 0, 0, "no body buffer may be allocated for oversized frame");
  assert.equal(destroyed, true, "failed bounded reader must destroy the stream");

  const defaultReader = new BoundedStreamMessageReader(new PassThrough(), MAX_LSP_RESPONSE_BYTES);
  defaultReader.dispose();
});
