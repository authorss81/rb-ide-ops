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
  isWithinFormattingResponseLimit,
  validateDocumentBounds,
  validateLspTextEdits,
  validateServerConfig,
} from "../src/logic.ts";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");

function reset(overrides = {}) {
  vscode.__reset();
  ext.__resetForTests();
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

/** Child handle that ignores SIGTERM and only exits on SIGKILL. */
function makeSigtermIgnoringProcess() {
  const listeners = new Map();
  const signals = [];
  const proc = {
    pid: undefined,
    exitCode: null,
    signalCode: null,
    stdout: new PassThrough(),
    signals,
    on(event, cb) {
      const list = listeners.get(event) ?? [];
      list.push(cb);
      listeners.set(event, list);
      return this;
    },
    once(event, cb) {
      return this.on(event, cb);
    },
    removeListener(event, cb) {
      listeners.set(event, (listeners.get(event) ?? []).filter((entry) => entry !== cb));
      return this;
    },
    kill(signal = "SIGTERM") {
      signals.push(signal);
      if (signal !== "SIGKILL") return true;
      this.killed = true;
      this.signalCode = signal;
      vscode.__state().killedProcesses += 1;
      for (const cb of listeners.get("exit") ?? []) {
        try { cb(signal); } catch {}
      }
      return true;
    },
  };
  proc.stdout.on("error", () => {});
  return proc;
}

const exactEdit = [
  { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" },
];

async function expectExactFormatting(client, version) {
  const doc = vscode.__makeDocument({ languageId: "redblue", version, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  const edits = await event.waitUntilPromise;
  assert.equal(edits.length, 1, "running server must apply the exact returned edit");
  assert.equal(edits[0].newText, "ok");
  assert.equal(edits[0].range.start.line, 0);
  assert.equal(edits[0].range.start.character, 0);
  assert.equal(edits[0].range.end.line, 0);
  assert.equal(edits[0].range.end.character, 2);
  return edits;
}

test("round3 closure: restart/deactivate with hung stop and ignored SIGTERM escalates to SIGKILL per child", async () => {
  reset();
  const children = [makeSigtermIgnoringProcess(), makeSigtermIgnoringProcess()];
  vscode.__setClientBehavior({
    hangStop: true,
    externalServerProcess: () => children[vscode.__state().createdClients.length] ?? makeSigtermIgnoringProcess(),
  });

  await ext.activate(vscode.__makeContext());
  const first = vscode.__state().createdClients[0];
  assert.ok(first);
  assert.equal(first.startCount, 1);
  assert.equal(first.stopCount, 0);
  first.nextFormatResult = exactEdit;
  await expectExactFormatting(first, 1);

  const restartStarted = Date.now();
  await vscode.__runCommand("redblue.restartServer");
  assert.ok(Date.now() - restartStarted < 2000, "hung stop during restart must be bounded");
  assert.equal(first.stopCount, 1, "restart must attempt stop on the running server");
  assert.equal(first.disposeCount, 1);
  assert.ok(children[0].signals.includes("SIGTERM"), "first child receives SIGTERM");
  assert.ok(children[0].signals.includes("SIGKILL"), "ignored SIGTERM escalates to SIGKILL");
  assert.ok(
    children[0].signals.indexOf("SIGTERM") < children[0].signals.indexOf("SIGKILL"),
    "SIGKILL must follow SIGTERM",
  );
  assert.equal(children[0].killed, true, "first child must be dead before replacement");
  assert.equal(vscode.__state().killedProcesses, 1);

  const second = vscode.__state().createdClients[1];
  assert.ok(second, "restart must start a replacement server");
  assert.notEqual(second, first);
  assert.equal(second.startCount, 1);
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "running");
  second.nextFormatResult = exactEdit;
  await expectExactFormatting(second, 2);

  await ext.deactivate();
  assert.equal(second.stopCount, 1);
  assert.equal(second.disposeCount, 1);
  assert.ok(children[1].signals.includes("SIGTERM"));
  assert.ok(children[1].signals.includes("SIGKILL"));
  assert.equal(children[1].killed, true, "second child must also be force-killed");
  assert.equal(vscode.__state().killedProcesses, 2);
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");

  const after = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 3, lines: ["hi"] }),
  );
  vscode.__fireWillSave(after);
  assert.equal(after.waitUntilPromise, undefined, "no formatting after deactivate");
});

test("round3 closure: startup exit TOCTOU (client state and signalCode races) fails closed", async () => {
  const races = [
    ["client stopped state during exit hook attach", { exitClientStateOnListenerAttach: true, exitClientStateValue: 1 }],
    ["client start-failed state during exit hook attach", { exitClientStateOnListenerAttach: true, exitClientStateValue: 4 }],
    ["signalCode mutation during close hook attach", { mutateStateOnEventAttach: "close", mutateKind: "signalCode", mutateSignalValue: "SIGKILL" }],
    ["exitCode mutation during error hook attach", { mutateStateOnEventAttach: "error", mutateKind: "exitCode", mutateExitCodeValue: 17 }],
  ];
  for (const [label, behavior] of races) {
    reset();
    vscode.__setClientBehavior({ withServerProcess: true, ...behavior });
    await ext.activate(vscode.__makeContext());
    const client = vscode.__state().createdClients[0];
    assert.ok(client, `${label}: client must have been constructed`);
    assert.equal(client.disposeCount, 1, `${label}: dead client must be finalized`);
    // When the child's own exit state raced listener attachment, teardown must
    // not send stale signals to an already-dead process. A client-state-only
    // race still tears down a live child, so SIGTERM is expected there.
    if (behavior.mutateStateOnEventAttach) {
      assert.equal(client._serverProcess.signals.length, 0, `${label}: already-exited child must not be signalled`);
    } else {
      assert.ok(client._serverProcess.signals.includes("SIGTERM"), `${label}: live child must be terminated`);
    }
    assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped", `${label}: lifecycle must not be running`);
    const event = vscode.__makeSaveEvent(
      vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
    );
    vscode.__fireWillSave(event);
    assert.equal(event.waitUntilPromise, undefined, `${label}: dead server must not format`);
  }
});

test("round3 closure: document harvesting stops on hostile mid-iteration lineCount mutation", async () => {
  reset();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  client.nextFormatResult = exactEdit;

  let lineAtCalls = 0;
  const doc = {
    uri: { toString() { return "file:///mutating.rbl"; } },
    languageId: "redblue",
    version: 1,
    get lineCount() { return this.__lineCount ?? 3; },
    isClosed: false,
    lineAt(i) {
      lineAtCalls += 1;
      if (lineAtCalls === 2) this.__lineCount = MAX_DOCUMENT_LINES + 1;
      return { text: i === 0 ? "hi" : "x" };
    },
  };
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.deepEqual(await event.waitUntilPromise, [], "changed lineCount after harvest must reject all edits");
  assert.ok(lineAtCalls <= 3, "harvest must not keep walking after hostile mutation");

  let hostileReads = 0;
  const hostile = {
    get length() { hostileReads += 1; throw new Error("must not touch over-cap arrays"); },
    get 0() { hostileReads += 1; throw new Error("must not index over-cap arrays"); },
  };
  assert.equal(
    validateDocumentBounds({ lineCount: MAX_DOCUMENT_LINES + 1, lineLengths: hostile, lineTexts: hostile }),
    false,
  );
  assert.equal(
    validateLspTextEdits(exactEdit, { lineCount: MAX_DOCUMENT_LINES + 1, lineLengths: hostile, lineTexts: hostile }).rejected,
    true,
  );
  assert.equal(hostileReads, 0, "over-cap bounds must reject before reading hostile arrays");
});

test("round3 closure: response validators reject hostile mutating length getters", () => {
  let reads = 0;
  const mutatingEdits = new Proxy([exactEdit[0]], {
    get(obj, prop, receiver) {
      if (prop === "length") {
        reads += 1;
        return reads === 1 ? 1 : 10001;
      }
      return Reflect.get(obj, prop, receiver);
    },
  });
  assert.equal(isWithinFormattingResponseLimit(mutatingEdits), false);
  assert.equal(validateLspTextEdits(mutatingEdits, {
    lineCount: 1,
    lineLengths: [2],
    lineTexts: ["hi"],
  }).rejected, true);

  let boundsReads = 0;
  const mutatingLengths = new Proxy([2], {
    get(obj, prop, receiver) {
      if (prop === "length") {
        boundsReads += 1;
        return boundsReads === 1 ? 1 : 2;
      }
      return Reflect.get(obj, prop, receiver);
    },
  });
  assert.equal(validateLspTextEdits(exactEdit, {
    lineCount: 1,
    lineLengths: mutatingLengths,
    lineTexts: ["hi"],
  }).rejected, true);
});

test("round3 closure: activate enforces bounded transport before JSON.parse", async () => {
  reset();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.ok(client._lastTransports?.reader instanceof BoundedStreamMessageReader);

  const originalParse = JSON.parse;
  let parseCalls = 0;
  JSON.parse = (...args) => {
    parseCalls += 1;
    return Reflect.apply(originalParse, JSON, args);
  };
  try {
    const errors = [];
    const messages = [];
    client._lastTransports.reader.onError((error) => errors.push(error));
    client._lastTransports.reader.listen((message) => messages.push(message));
    client._serverProcess.stdout.write(`Content-Length: ${MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n{}`);
    assert.equal(parseCalls, 0, "oversized declared frame must never reach JSON.parse");
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /exceeds/);
    assert.deepEqual(messages, []);
  } finally {
    JSON.parse = originalParse;
  }

  // A fresh activation with a bounded frame must still deliver normal responses.
  reset();
  await ext.activate(vscode.__makeContext());
  const healthy = vscode.__state().createdClients[0];
  assert.ok(healthy._lastTransports?.reader instanceof BoundedStreamMessageReader);
  const healthyMessages = [];
  healthy._lastTransports.reader.onError((error) => assert.fail(`unexpected error: ${error.message}`));
  healthy._lastTransports.reader.listen((message) => healthyMessages.push(message));
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, result: exactEdit });
  healthy._serverProcess.stdout.write(Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`, "utf8"));
  assert.deepEqual(healthyMessages, [{ jsonrpc: "2.0", id: 1, result: exactEdit }]);
});

test("round3 closure: machine-scope guards and args indexed caps remain fail-closed", async () => {
  for (const inspection of [undefined, "machine", Promise.resolve({})]) {
    assert.throws(() => assertMachineScopedConfig({ inspect: () => inspection }, "server.path"), /machine scope only/);
    assert.throws(() => assertMachineScopedConfig({ inspect: () => { throw new Error("no inspect"); } }, "server.args"), /machine scope only/);
  }
  reset();
  vscode.__setConfigInspections({ "server.path": undefined });
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 0, "missing config inspection must block spawn");
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");

  reset();
  const args = ["lsp"];
  Object.defineProperty(args, Symbol.iterator, {
    configurable: true,
    value: function* () {
      for (let i = 0; i < MAX_SERVER_ARGS * 3; i += 1) yield "--injected";
    },
  });
  assert.deepEqual(validateServerConfig("rb", args).args, ["lsp"]);
  vscode.__setConfig({ ...vscode.__state().config, "server.args": args });
  await ext.activate(vscode.__makeContext());
  assert.deepEqual(vscode.__state().createdClients[0].serverOptions.args, ["lsp"]);

  reset();
  const overCap = ["lsp"];
  overCap.length = MAX_SERVER_ARGS + 1;
  overCap[Symbol.iterator] = function* () { yield "lsp"; };
  assert.throws(() => validateServerConfig("rb", overCap), /server\.args/);
  vscode.__setConfig({ ...vscode.__state().config, "server.args": overCap });
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 0, "over-cap args length must block spawn");
});
