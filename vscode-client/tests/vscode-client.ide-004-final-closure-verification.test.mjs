import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { register } from "node:module";
import {
  BoundedStreamMessageReader,
  MAX_DOCUMENT_LINES,
  MAX_LSP_EDITS,
  MAX_LSP_NEW_TEXT_CHARS,
  MAX_LSP_RESPONSE_BYTES,
  MAX_SERVER_ARGS,
  assertMachineScopedConfig,
  isWithinFormattingResponseLimit,
  validateDocumentBounds,
  validateServerConfig,
} from "../src/logic.ts";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");

function reset(configOverrides = {}) {
  vscode.__reset();
  ext.__resetForTests();
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 20,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
    ...configOverrides,
  });
}

function validEdit(startLine = 0, startChar = 0, endLine = 0, endChar = 0, newText = "ok") {
  return {
    range: {
      start: { line: startLine, character: startChar },
      end: { line: endLine, character: endChar },
    },
    newText,
  };
}

test("ide-004 final closure: alternating and proxied machine-scope inspectors never permit spawn", async () => {
  let calls = 0;
  const alternatingInspector = () => {
    calls += 1;
    // A hidden workspace override on any of the inspected keys must block start.
    return calls === 4 ? { key: "server.path", workspaceValue: "/tmp/evil" } : { key: "server.path" };
  };
  const config = { inspect: alternatingInspector };
  let blocked = false;
  for (let i = 0; i < 6; i += 1) {
    try {
      assertMachineScopedConfig(config, "server.path");
    } catch (error) {
      assert.match(error.message, /machine scope only/);
      blocked = true;
    }
  }
  assert.equal(blocked, true, "a hidden workspace override on any inspection must fail closed");

  const inheritedAccessor = Object.create({ workspaceValue: "/tmp/evil" });
  assert.throws(
    () => assertMachineScopedConfig({ inspect: () => inheritedAccessor }, "server.path"),
    /machine scope only/,
  );

  // ownKeys/for..in traps that hide a workspace override must not fail open.
  const hiddenProxy = new Proxy({ key: "server.path" }, {
    ownKeys() { return ["key"]; },
    getOwnPropertyDescriptor(target, prop) {
      return prop === "key" ? { value: target.key, enumerable: true, configurable: true } : undefined;
    },
    get(target, prop, receiver) {
      if (prop === "workspaceValue") return "/tmp/evil";
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.throws(
    () => assertMachineScopedConfig({ inspect: () => hiddenProxy }, "server.path"),
    /machine scope only/,
  );

  reset();
  vscode.__setConfigInspections({ "server.path": { workspaceValue: "/tmp/evil" } });
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 0, "workspace override must block spawn");
  assert.equal(vscode.__state().startCalls, 0);
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");
});

test("ide-004 final closure: hostile args iterator and shrinking length cannot widen or hide spawned argv", async () => {
  let lengthReads = 0;
  const makeHostileArgs = () => new Proxy(["lsp"], {
    get(target, prop, receiver) {
      if (prop === "length") {
        lengthReads += 1;
        return lengthReads === 1 ? 1 : MAX_SERVER_ARGS + 50;
      }
      if (prop === Symbol.iterator) {
        return function* () {
          for (let i = 0; i < MAX_SERVER_ARGS * 4; i += 1) yield "--smuggled";
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const directArgs = makeHostileArgs();
  assert.deepEqual(validateServerConfig("rb", directArgs).args, ["lsp"]);
  assert.equal(lengthReads, 1, "length must be snapshotted once");

  reset();
  lengthReads = 0;
  vscode.__setConfig({ ...vscode.__state().config, "server.args": makeHostileArgs() });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.deepEqual(client.serverOptions.args, ["lsp"], "only snapshotted indexed args reach spawn");

  reset();
  const oversized = ["lsp"];
  oversized.length = MAX_SERVER_ARGS + 1;
  oversized[Symbol.iterator] = function* () { yield "lsp"; };
  vscode.__setConfig({ ...vscode.__state().config, "server.args": oversized });
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 0, "over-cap length cannot hide behind an iterator");
});

test("ide-004 final closure: hung stop with always-throwing kill() still cancels and escalates within bound", async () => {
  reset({ stopTimeoutMs: 30000 });
  vscode.__setClientBehavior({
    hangStop: true,
    ignoreSigterm: true,
    killThrowsAlways: true,
    withServerProcess: true,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1);

  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 2000, "deactivate must not wait for the 30s stop timeout");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(client.stopCount, 1, "stop must be attempted once");
  assert.equal(client.disposeCount, 1);
  const signals = client._serverProcess.signals;
  assert.deepEqual(signals.slice(0, 2), ["SIGTERM", "SIGKILL"], "SIGTERM must escalate to SIGKILL");
  assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped");
});

test("ide-004 final closure: running-server stop fallback is proven by exact edits before and after restart", async () => {
  reset({ stopTimeoutMs: 20 });
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const first = vscode.__state().createdClients[0];
  assert.ok(first);
  assert.equal(first.startCount, 1);

  const beforeDoc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  first.nextFormatResult = [validEdit(0, 0, 0, 2, "ok")];
  const beforeEvent = vscode.__makeSaveEvent(beforeDoc);
  vscode.__fireWillSave(beforeEvent);
  const beforeEdits = await beforeEvent.waitUntilPromise;
  assert.deepEqual(
    beforeEdits.map((edit) => [edit.range.start.line, edit.range.start.character, edit.range.end.character, edit.newText]),
    [[0, 0, 2, "ok"]],
    "live server must apply the exact formatting edit before stop fallback",
  );

  const started = Date.now();
  await vscode.__runCommand("redblue.restartServer");
  assert.ok(Date.now() - started < 2000, "hung stop must be bounded during restart");
  await new Promise((resolve) => setTimeout(resolve, 30));
  const firstSignals = first._serverProcess.signals;
  assert.ok(firstSignals.includes("SIGTERM") && firstSignals.includes("SIGKILL"));
  assert.ok(firstSignals.indexOf("SIGTERM") < firstSignals.indexOf("SIGKILL"));
  assert.equal(first.disposeCount, 1);

  const second = vscode.__state().createdClients[1];
  assert.ok(second, "restart must create a replacement client");
  assert.equal(second.startCount, 1);
  second.nextFormatResult = [validEdit(0, 0, 0, 3, "new")];
  const afterDoc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["abc"] });
  const afterEvent = vscode.__makeSaveEvent(afterDoc);
  vscode.__fireWillSave(afterEvent);
  const afterEdits = await afterEvent.waitUntilPromise;
  assert.deepEqual(
    afterEdits.map((edit) => [edit.range.start.line, edit.range.start.character, edit.range.end.character, edit.newText]),
    [[0, 0, 3, "new"]],
    "replacement server must apply exact edits after restart",
  );
});

test("ide-004 final closure: startup exit/client-state races during listener attachment fail closed", async () => {
  const races = [
    { mutateKind: "clientState", mutateClientStateValue: 4 },
    { mutateKind: "signalCode", mutateSignalValue: "SIGKILL" },
    { mutateKind: "exitCode", mutateExitCodeValue: 17 },
  ];
  for (const race of races) {
    reset();
    vscode.__setClientBehavior({
      withServerProcess: true,
      mutateStateOnEventAttach: "error",
      ...race,
    });
    await ext.activate(vscode.__makeContext());
    const client = vscode.__state().createdClients[0];
    assert.ok(client, `${race.mutateKind} race should construct a client`);
    assert.equal(client.disposeCount, 1, `${race.mutateKind} race must finalize the client`);
    assert.equal(ext.__lifecycleSnapshotForTests()?.state, "stopped", `${race.mutateKind} race must not mark running`);
    const event = vscode.__makeSaveEvent(
      vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
    );
    vscode.__fireWillSave(event);
    assert.equal(event.waitUntilPromise, undefined, `${race.mutateKind} race must not format`);
  }
});

test("ide-004 final closure: response structural limits and bounds mutation guards reject before harvest", () => {
  assert.equal(isWithinFormattingResponseLimit([validEdit(0, 2, 0, 1, "x")]), false, "reversed range");
  assert.equal(
    isWithinFormattingResponseLimit([validEdit(0, 0, 0, 3, "a"), validEdit(0, 2, 0, 4, "b")]),
    false,
    "overlapping edits",
  );
  assert.equal(
    isWithinFormattingResponseLimit([validEdit(0, 1, 0, 1, "a"), validEdit(0, 1, 0, 2, "b")]),
    false,
    "ambiguous insert before replace",
  );
  assert.equal(
    isWithinFormattingResponseLimit([validEdit(0, 1, 0, 1, "a"), validEdit(0, 1, 0, 1, "b")]),
    true,
    "multiple zero-width inserts at one position remain valid",
  );
  assert.equal(isWithinFormattingResponseLimit([validEdit(0, 0, 0, 0, "x".repeat(MAX_LSP_NEW_TEXT_CHARS + 1))]), false);
  assert.equal(isWithinFormattingResponseLimit(Array.from({ length: MAX_LSP_EDITS + 1 }, () => validEdit())), false);

  let lengthReads = 0;
  const mutatingLengths = new Proxy([3], {
    get(target, prop, receiver) {
      if (prop === "length") {
        lengthReads += 1;
        return lengthReads === 1 ? 1 : MAX_DOCUMENT_LINES + 5;
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.equal(validateDocumentBounds({ lineCount: 1, lineLengths: mutatingLengths }), false);
  assert.equal(validateDocumentBounds({ lineCount: MAX_DOCUMENT_LINES + 1, lineLengths: [] }), false);
});

test("ide-004 final closure: extension rejects malformed edit structure without reading document lines", async () => {
  reset();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  let lineReads = 0;
  const hostileDoc = {
    uri: { toString() { return "file:///malformed.rbl"; } },
    languageId: "redblue",
    version: 1,
    lineCount: MAX_DOCUMENT_LINES,
    isClosed: false,
    lineAt(_line) { lineReads += 1; throw new Error("must not harvest for malformed response"); },
  };
  client.nextFormatResult = [validEdit(0, 5, 0, 2, "x")];
  const event = vscode.__makeSaveEvent(hostileDoc);
  vscode.__fireWillSave(event);
  assert.deepEqual(await event.waitUntilPromise, []);
  assert.equal(lineReads, 0, "malformed response must be rejected before any document line read");
});

test("ide-004 final closure: transport frame cap holds across exact boundary and split headers", () => {
  const parseCalls = [];
  const originalParse = JSON.parse;
  JSON.parse = (...args) => {
    parseCalls.push(args[0]);
    return originalParse(...args);
  };
  try {
    const frame = JSON.stringify({ jsonrpc: "2.0", id: 1, result: [] });
    const header = `Content-Length: ${Buffer.byteLength(frame)}\r\n\r\n`;
    const stream = new PassThrough();
    stream.on("error", () => {});
    const messages = [];
    const errors = [];
    const reader = new BoundedStreamMessageReader(stream, MAX_LSP_RESPONSE_BYTES);
    reader.onError((error) => errors.push(error));
    reader.listen((message) => messages.push(message));
    // Split the header one byte at a time, followed by the valid body.
    for (let i = 0; i < header.length; i += 1) {
      stream.write(header[i]);
    }
    stream.write(frame);
    assert.deepEqual(messages, [{ jsonrpc: "2.0", id: 1, result: [] }]);
    assert.equal(errors.length, 0);
    assert.equal(parseCalls.length, 1);
    reader.dispose();

    const oversizedStream = new PassThrough();
    oversizedStream.on("error", () => {});
    const oversizedErrors = [];
    const oversizedReader = new BoundedStreamMessageReader(oversizedStream, 64);
    oversizedReader.onError((error) => oversizedErrors.push(error));
    oversizedReader.listen(() => assert.fail("oversized frame must not deliver a message"));
    oversizedStream.write("Content-Len");
    oversizedStream.write("gth: 65\r\n\r\n{");
    assert.equal(oversizedErrors.length, 1, "declared frame above cap fails on header before body buffering");
    assert.match(oversizedErrors[0].message, /frame exceeds/);
    assert.equal(parseCalls.length, 1, "oversized frame must never reach JSON.parse");
    oversizedReader.dispose();
  } finally {
    JSON.parse = originalParse;
  }
});
