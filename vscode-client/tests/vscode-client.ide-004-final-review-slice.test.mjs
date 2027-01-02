import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { PassThrough } from "node:stream";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const {
  BoundedStreamMessageReader,
  MAX_DOCUMENT_LINES,
  MAX_DOCUMENT_LINE_LENGTH,
  MAX_SERVER_ARGS,
  assertMachineScopedConfig,
  isWithinFormattingResponseLimit,
  validateServerConfig,
} = await import("../src/logic.ts");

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

test("final review slice: inherited non-enumerable workspace scope cannot fail open", () => {
  const proto = {};
  Object.defineProperty(proto, "workspaceHidden", {
    value: "/tmp/evil",
    enumerable: false,
  });
  const inspected = Object.create(proto);
  assert.throws(
    () => assertMachineScopedConfig({ inspect: () => inspected }, "server.path"),
    /machine scope only/,
  );
  // Same check for a standard scope field inherited non-enumerably.
  const proto2 = {};
  Object.defineProperty(proto2, "workspaceFolderValue", {
    value: "/tmp/evil",
    enumerable: false,
  });
  assert.throws(
    () => assertMachineScopedConfig({ inspect: () => Object.create(proto2) }, "server.path"),
    /machine scope only/,
  );
  assert.doesNotThrow(() =>
    assertMachineScopedConfig({ inspect: () => ({ globalValue: "rb" }) }, "server.path"),
  );
});

test("final review slice: activation rejects inherited workspace scope before spawning", async () => {
  reset();
  const proto = {};
  Object.defineProperty(proto, "workspaceValue", {
    value: "/tmp/evil",
    enumerable: false,
  });
  vscode.__setConfigInspections({ "server.path": Object.create(proto) });
  const originalError = console.error;
  console.error = () => {};
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    console.error = originalError;
  }
  assert.equal(vscode.__state().createdClients.length, 0);
  assert.equal(vscode.__state().startCalls, 0);
  await ext.deactivate();
});

test("final review slice: args length mutation and custom iterator cannot bypass cap or hide entries", () => {
  let lengthReads = 0;
  let iteratorReads = 0;
  const args = new Proxy(["lsp"], {
    get(target, prop, receiver) {
      if (prop === "length") {
        lengthReads += 1;
        return lengthReads === 1 ? 1 : MAX_SERVER_ARGS + 100;
      }
      if (prop === Symbol.iterator) {
        iteratorReads += 1;
        return function* () {
          for (let i = 0; i < MAX_SERVER_ARGS + 100; i += 1) yield `--hidden-${i}`;
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.deepEqual(validateServerConfig("rb", args).args, ["lsp"]);
  assert.equal(iteratorReads, 0, "custom iterator must never be consulted");

  const bound = [...Array(MAX_SERVER_ARGS).keys()].map((i) => `--a${i}`);
  bound[Symbol.iterator] = function* () {
    yield "smuggled";
  };
  assert.equal(validateServerConfig("rb", bound).args.length, MAX_SERVER_ARGS);
  assert.notEqual(validateServerConfig("rb", bound).args[0], "smuggled");
  assert.throws(
    () => validateServerConfig("rb", Array.from({ length: MAX_SERVER_ARGS + 1 }, () => "x")),
    /server\.args/,
  );
});

test("final review slice: running server hanging stop times out on restart, escalates SIGKILL, and replaces server", async () => {
  reset();
  vscode.__setClientBehavior({
    withServerProcess: true,
    hangStop: true,
    ignoreSigterm: true,
    neverExitOnKill: true,
  });
  await ext.activate(vscode.__makeContext());
  const first = vscode.__state().createdClients[0];
  assert.ok(first);
  assert.equal(first.startCount, 1);

  // Prove the first server is genuinely running and applies exact edits.
  first.nextFormatResult = [
    {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
      newText: "ok",
    },
  ];
  const before = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(before);
  const beforeEdits = await before.waitUntilPromise;
  assert.equal(beforeEdits.length, 1);
  assert.equal(beforeEdits[0].newText, "ok");
  assert.equal(beforeEdits[0].range.start.line, 0);
  assert.equal(beforeEdits[0].range.end.character, 2);

  const started = Date.now();
  await vscode.__runCommand("redblue.restartServer");
  assert.ok(Date.now() - started < 1500, "stop timeout fallback must remain bounded");
  assert.equal(first.stopCount, 1, "restart must attempt stop on the running server");
  assert.equal(first.disposeCount, 1);
  assert.deepEqual(
    first._serverProcess.signals.filter((s) => s === "SIGTERM" || s === "SIGKILL"),
    ["SIGTERM", "SIGKILL"],
    "ignored SIGTERM must escalate to SIGKILL even without an exit event",
  );
  const second = vscode.__state().createdClients[1];
  assert.ok(second && second !== first, "replacement server must be created after teardown");
  assert.equal(second.startCount, 1);
  second.nextFormatResult = [
    {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
      newText: "next",
    },
  ];
  const after = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hi"] }),
  );
  vscode.__fireWillSave(after);
  const afterEdits = await after.waitUntilPromise;
  assert.equal(afterEdits.length, 1);
  assert.equal(afterEdits[0].newText, "next");
  await ext.deactivate();
});

test("final review slice: startup TOCTOU detects signal exit and client stop racing hook registration", async () => {
  for (const behavior of [
    {
      withServerProcess: true,
      mutateStateOnEventAttach: "close",
      mutateKind: "signalCode",
      mutateSignalValue: "SIGKILL",
      deferServerProcess: true,
    },
    {
      withServerProcess: true,
      mutateStateOnEventAttach: "error",
      mutateKind: "clientState",
      mutateClientStateValue: 4,
      deferServerProcess: true,
    },
  ]) {
    reset();
    vscode.__setClientBehavior(behavior);
    const originalError = console.error;
    console.error = () => {};
    try {
      await ext.activate(vscode.__makeContext());
    } finally {
      console.error = originalError;
    }
    const client = vscode.__state().createdClients[0];
    assert.ok(client);
    assert.equal(client.disposeCount, 1, "raced exit/stop must fail startup closed");
    const event = vscode.__makeSaveEvent(
      vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
    );
    vscode.__fireWillSave(event);
    assert.equal(event.waitUntilPromise, undefined, "raced startup must not mark server running");
    await ext.deactivate();
  }
});

test("final review slice: response bounds reject absurd positions before document harvest", async () => {
  assert.equal(
    isWithinFormattingResponseLimit([
      {
        range: {
          start: { line: MAX_DOCUMENT_LINES, character: 0 },
          end: { line: MAX_DOCUMENT_LINES, character: 0 },
        },
        newText: "x",
      },
    ]),
    false,
  );
  assert.equal(
    isWithinFormattingResponseLimit([
      {
        range: {
          start: { line: 0, character: MAX_DOCUMENT_LINE_LENGTH + 1 },
          end: { line: 0, character: MAX_DOCUMENT_LINE_LENGTH + 1 },
        },
        newText: "x",
      },
    ]),
    false,
  );

  reset();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  let lineAtCalls = 0;
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  doc.lineAt = () => {
    lineAtCalls += 1;
    return { text: "hi" };
  };
  client.nextFormatResult = [
    {
      range: {
        start: { line: MAX_DOCUMENT_LINES, character: 0 },
        end: { line: MAX_DOCUMENT_LINES, character: 0 },
      },
      newText: "x",
    },
  ];
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.deepEqual(await event.waitUntilPromise, []);
  assert.equal(lineAtCalls, 0, "absurd response positions must reject before harvesting lines");
  await ext.deactivate();
});

test("final review slice: non-enumerable Object.prototype workspace scope fails closed", () => {
  Object.defineProperty(Object.prototype, "workspaceHiddenScope", {
    value: "/tmp/evil",
    enumerable: false,
    configurable: true,
  });
  try {
    assert.throws(
      () => assertMachineScopedConfig({ inspect: () => ({ globalValue: "rb" }) }, "server.path"),
      /machine scope only/,
      "a workspace-derived field on Object.prototype must not fail open",
    );
  } finally {
    delete Object.prototype.workspaceHiddenScope;
  }
  assert.doesNotThrow(() =>
    assertMachineScopedConfig({ inspect: () => ({ globalValue: "rb" }) }, "server.path"),
  );
});

test("final review slice: bounded transport enforces exact frame-size boundary before parse", () => {
  const payload = JSON.stringify({ ok: true });
  const maxBytes = Buffer.byteLength(payload, "utf8");

  const okStream = new PassThrough();
  okStream.on("error", () => {});
  const okReader = new BoundedStreamMessageReader(okStream, maxBytes);
  const okMessages = [];
  const okErrors = [];
  okReader.onError((error) => okErrors.push(error));
  okReader.listen((message) => okMessages.push(message));
  okStream.write(`Content-Length: ${maxBytes}\r\n\r\n${payload}`);
  assert.deepEqual(okErrors, []);
  assert.deepEqual(okMessages, [{ ok: true }]);
  okReader.dispose();

  const badStream = new PassThrough();
  badStream.on("error", () => {});
  const badReader = new BoundedStreamMessageReader(badStream, maxBytes);
  const badMessages = [];
  const badErrors = [];
  badReader.onError((error) => badErrors.push(error));
  badReader.listen((message) => badMessages.push(message));
  const originalParse = JSON.parse;
  let parseCalls = 0;
  JSON.parse = (...args) => {
    parseCalls += 1;
    return Reflect.apply(originalParse, JSON, args);
  };
  try {
    badStream.write(`Content-Length: ${maxBytes + 1}\r\n\r\n${payload}`);
  } finally {
    JSON.parse = originalParse;
  }
  assert.equal(parseCalls, 0, "maxBytes+1 frame must be rejected before JSON.parse");
  assert.equal(badErrors.length, 1);
  assert.match(badErrors[0].message, /exceeds/);
  assert.deepEqual(badMessages, []);
  badReader.dispose();
});
