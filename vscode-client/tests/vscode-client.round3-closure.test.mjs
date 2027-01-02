import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { PassThrough } from "node:stream";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const {
  MAX_DOCUMENT_LINES,
  MAX_LSP_RESPONSE_BYTES,
  validateDocumentBounds,
  validateLspTextEdits,
} = await import("../src/logic.ts");

const BASE_CONFIG = {
  "server.path": "rb",
  "server.args": ["lsp"],
  "server.startTimeoutMs": 200,
  "server.stopTimeoutMs": 100,
  "formatOnSave": true,
  "formatTimeoutMs": 100,
};

function reset() {
  vscode.__reset();
  ext.__resetForTests();
}

function fireFormat(doc) {
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  return event.waitUntilPromise;
}

test("round3: unset unregistered legacy timeout keys (inspect === undefined like real VS Code) do not break startup or manifest stop timeout", async () => {
  reset();
  // Only manifest server.* keys configured; legacy startTimeoutMs/stopTimeoutMs
  // are unset and unregistered, so mock inspect() returns undefined just like
  // real VS Code's WorkspaceConfiguration.inspect for unknown unset keys.
  vscode.__setConfig({ ...BASE_CONFIG, "server.stopTimeoutMs": 20 });
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true });
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 1, "server must start with unset legacy keys");
  const first = vscode.__state().createdClients[0];
  assert.equal(first.startCount, 1);
  assert.equal(first.stopCount, 0);

  // Exercise stopServer's bounded timeout path (not deactivate's immediate
  // dispose cancellation) via restart on a running server whose stop() hangs.
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  first.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" },
  ];
  const before = await fireFormat(doc);
  assert.equal(before.length, 1);
  assert.deepEqual(before.map((e) => e.newText), ["ok"], "running server formats before stop fallback");

  const started = Date.now();
  await vscode.__runCommand("redblue.restartServer");
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 15, `manifest server.stopTimeoutMs=20 must bound the stop wait (took ${elapsed}ms)`);
  assert.ok(elapsed < 2000, `hanging stop fallback must be bounded (took ${elapsed}ms)`);
  assert.equal(first.startCount, 1, "first client really started and ran");
  assert.equal(first.stopCount, 1, "stop() attempted once on running server");
  assert.equal(first.disposeCount, 1, "old client disposed after stop timeout fallback");
  assert.ok(first._serverProcess.signals.includes("SIGTERM"), "SIGTERM sent to stop-ignoring child");
  assert.ok(first._serverProcess.signals.includes("SIGKILL"), "SIGKILL sent after ignored SIGTERM");
  assert.equal(first._serverProcess.signalCode, "SIGKILL");
  assert.equal(vscode.__state().killedProcesses, 1);

  assert.equal(vscode.__state().createdClients.length, 2, "restart created a replacement server");
  const second = vscode.__state().createdClients[1];
  assert.equal(second.startCount, 1);
  second.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok2" },
  ];
  doc.version = 2;
  const afterRestart = await fireFormat(doc);
  assert.deepEqual(afterRestart.map((e) => e.newText), ["ok2"], "replacement server formats");

  await ext.deactivate();
  assert.equal(second.stopCount, 1);
  assert.equal(second.disposeCount, 1);
  assert.equal(second._serverProcess.signalCode, "SIGKILL");
  const afterDispose = fireFormat(
    vscode.__makeDocument({ languageId: "redblue", version: 3, lines: ["hi"] }),
  );
  assert.equal(afterDispose, undefined, "no formatting is scheduled after deactivate");
});

test("round3: present legacy timeout overrides still enforce machine scope fail-closed", async () => {
  // Workspace override on legacy startTimeoutMs -> no spawn.
  reset();
  vscode.__setConfig({ ...BASE_CONFIG, startTimeoutMs: 50 });
  delete vscode.__state().config["server.startTimeoutMs"];
  vscode.__setConfigInspections({ startTimeoutMs: { workspaceValue: 50 } });
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 0);
  assert.equal(vscode.__state().startCalls, 0);

  // Workspace-folder override on legacy stopTimeoutMs -> no spawn.
  reset();
  vscode.__setConfig({ ...BASE_CONFIG, stopTimeoutMs: 50 });
  delete vscode.__state().config["server.stopTimeoutMs"];
  vscode.__setConfigInspections({ stopTimeoutMs: { workspaceFolderValue: 50 } });
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 0);
  assert.equal(vscode.__state().startCalls, 0);

  // Machine (global) scope legacy timeout values remain supported.
  reset();
  vscode.__setConfig({ ...BASE_CONFIG, startTimeoutMs: 120 });
  delete vscode.__state().config["server.startTimeoutMs"];
  vscode.__setConfigInspections({ startTimeoutMs: { globalValue: 120 } });
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 1);
  assert.equal(vscode.__state().createdClients[0].startCount, 1);
  await ext.deactivate();
});

test("round3: deactivate cancels an in-flight hanging stop immediately even with 30s stopTimeoutMs", async () => {
  reset();
  vscode.__setConfig({ ...BASE_CONFIG, "server.stopTimeoutMs": 30000 });
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true });
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 1);
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1);
  assert.equal(client.stopCount, 0);

  // Begin a serialized restart which enters stopServer with a 30s stopTimeoutMs
  // and hangs in client.stop(). Then deactivate concurrently: cancelPending on
  // deactivate must abort the in-flight boundedStop instead of waiting 30s.
  const restartPromise = vscode.__runCommand("redblue.restartServer");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(client.stopCount, 1, "restart entered hanging stop before deactivate");

  const started = Date.now();
  await Promise.all([restartPromise, ext.deactivate()]);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 2000, `deactivate must cancel hung stop promptly, took ${elapsed}ms`);
  assert.equal(client.disposeCount, 1);
  assert.ok(client._serverProcess.signals.includes("SIGTERM"));
  assert.ok(client._serverProcess.signals.includes("SIGKILL"));
  assert.equal(client._serverProcess.signalCode, "SIGKILL");
  assert.equal(vscode.__state().killedProcesses, 1);
  assert.equal(
    vscode.__state().createdClients.length,
    1,
    "deactivate must prevent restart from spawning a replacement server",
  );

  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "bad" },
  ];
  const event = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "no formatting is scheduled after teardown");
});

test("round3: frame-size cap rejects oversized Content-Length before JSON.parse and before body arrives", async () => {
  reset();
  vscode.__setConfig({ ...BASE_CONFIG });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const reader = client._lastTransports.reader;
  assert.ok(reader instanceof ext.BoundedStreamMessageReader, "client uses bounded transport reader");

  const errors = [];
  const messages = [];
  reader.onError((err) => errors.push(err));
  reader.listen((msg) => messages.push(msg));

  const originalParse = JSON.parse;
  let parseCalls = 0;
  JSON.parse = (...args) => {
    parseCalls += 1;
    return originalParse(...args);
  };
  try {
    // Hostile header declaring MAX_LSP_RESPONSE_BYTES + 1 with only a tiny
    // prefix of body bytes sent. Must fail on header alone (no OOM-sized body
    // accumulation) and never reach JSON.parse.
    const stdout = client._serverProcess.stdout;
    const header = Buffer.from(`Content-Length: ${MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n`, "utf8");
    stdout.write(Buffer.concat([header, Buffer.from('{"partial"', "utf8")]));
  } finally {
    JSON.parse = originalParse;
  }
  assert.equal(errors.length, 1, "oversized frame raises reader error");
  assert.match(String(errors[0]?.message), /exceeds/i);
  assert.equal(parseCalls, 0, "JSON.parse must never run for an oversized frame");
  assert.equal(messages.length, 0, "no message delivered for oversized frame");
  assert.equal(client._serverProcess.stdout.destroyed, true, "hostile stream destroyed on cap violation");
  await ext.deactivate();

  // Direct reader boundary check: exact byte cap accepted, cap+1 rejected even
  // when header and prefix arrive byte-by-byte.
  const makeSmallReader = (maxBytes, bytes, chunkSize) => {
    const stream = new PassThrough();
    stream.on("error", () => {});
    const r = new ext.BoundedStreamMessageReader(stream, maxBytes, "utf-8");
    const got = [];
    const errs = [];
    r.onError((e) => errs.push(e));
    r.listen((m) => got.push(m));
    for (let i = 0; i < bytes.length; i += chunkSize) {
      stream.write(bytes.subarray(i, i + chunkSize));
    }
    r.dispose();
    return { got, errs };
  };

  const bodyText = `{"ok":true,"pad":"${"a".repeat(32)}"}`;
  const bodyBuf = Buffer.from(bodyText, "utf8");
  const framed = Buffer.concat([
    Buffer.from(
      `Content-Length: ${bodyBuf.length}\r\nContent-Type: application/vscode-jsonrpc; charset=utf-8\r\n\r\n`,
      "utf8",
    ),
    bodyBuf,
  ]);
  const exact = makeSmallReader(bodyBuf.length, framed, 1);
  assert.equal(exact.errs.length, 0);
  assert.deepEqual(exact.got, [{ ok: true, pad: "a".repeat(32) }]);

  const oneOver = makeSmallReader(bodyBuf.length - 1, framed, 3);
  assert.equal(oneOver.got.length, 0);
  assert.equal(oneOver.errs.length, 1);

  // DataView slices parse only their view bytes; out-of-range / non-ArrayBuffer
  // view-like objects fail closed.
  const exactStream = new PassThrough();
  exactStream.on("error", () => {});
  const dvReader = new ext.BoundedStreamMessageReader(exactStream, bodyBuf.length + 64, "utf-8");
  const dvGot = [];
  const dvErrs = [];
  dvReader.onError((e) => dvErrs.push(e));
  dvReader.listen((m) => dvGot.push(m));
  const padded = new Uint8Array(framed.length + 20);
  padded.fill(0xff, 0, 10);
  padded.fill(0xff, framed.length + 10);
  padded.set(framed, 10);
  const dv = new DataView(padded.buffer, 10, framed.length);
  exactStream.emit("data", dv);
  assert.equal(dvErrs.length, 0);
  assert.deepEqual(dvGot, [{ ok: true, pad: "a".repeat(32) }]);
  dvReader.dispose();

  const forgedStream = new PassThrough();
  forgedStream.on("error", () => {});
  const forgedReader = new ext.BoundedStreamMessageReader(forgedStream, bodyBuf.length, "utf-8");
  const forgedErrs = [];
  const forgedGot = [];
  forgedReader.onError((e) => forgedErrs.push(e));
  forgedReader.listen((m) => forgedGot.push(m));
  forgedStream.emit("data", {
    buffer: framed.buffer,
    byteOffset: framed.byteOffset,
    byteLength: framed.buffer.byteLength + 1,
  });
  assert.equal(forgedErrs.length, 1, "out-of-range view chunk object is rejected fail-closed");
  assert.equal(forgedGot.length, 0);
  // Failed reader latches and ignores further data.
  forgedStream.emit("data", framed);
  assert.equal(forgedErrs.length, 1);
  assert.equal(forgedGot.length, 0);

  const nonAbStream = new PassThrough();
  nonAbStream.on("error", () => {});
  const nonAbReader = new ext.BoundedStreamMessageReader(nonAbStream, bodyBuf.length, "utf-8");
  const nonAbErrs = [];
  nonAbReader.onError((e) => nonAbErrs.push(e));
  nonAbReader.listen(() => {});
  nonAbStream.emit("data", { buffer: "not-an-array-buffer", byteOffset: 0, byteLength: 4 });
  assert.equal(nonAbErrs.length, 1, "non-ArrayBuffer backing store is rejected fail-closed");
  nonAbReader.dispose();
});

test("round3: line-count caps perform zero per-line reads before rejecting", () => {
  for (const badLineCount of [MAX_DOCUMENT_LINES + 1, Number.MAX_SAFE_INTEGER, -1, 1.5, NaN]) {
    let lengthsReads = 0;
    let textsReads = 0;
    const bounds = {
      lineCount: badLineCount,
      get lineLengths() {
        lengthsReads += 1;
        return new Array(1).fill(1);
      },
      get lineTexts() {
        textsReads += 1;
        return new Array(1).fill("a");
      },
    };
    assert.equal(validateDocumentBounds(bounds), false);
    assert.equal(lengthsReads, 0, "lineLengths must not be touched when lineCount exceeds cap");
    assert.equal(textsReads, 0, "lineTexts must not be touched when lineCount exceeds cap");
  }

  const edit = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: "b" },
  ];
  let elementReads = 0;
  const lineLengths = new Proxy([1], {
    get(target, prop, receiver) {
      if (prop === "0") elementReads += 1;
      return Reflect.get(target, prop, receiver);
    },
  });
  const result = validateLspTextEdits(edit, {
    lineCount: MAX_DOCUMENT_LINES + 1,
    lineLengths,
    lineTexts: ["a"],
  });
  assert.equal(result.rejected, true);
  assert.deepEqual(result.edits, []);
  assert.equal(elementReads, 0, "per-line element reads must not happen over line-count cap");
});

test("round3: hostile document lineCount/lineAt fails closed with strict empty result", async () => {
  reset();
  vscode.__setConfig({ ...BASE_CONFIG });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];

  for (const badLineCount of [MAX_DOCUMENT_LINES + 1, Number.MAX_SAFE_INTEGER, -3, NaN, Infinity]) {
    let lineAtCalls = 0;
    const doc = {
      uri: { toString() { return "file:///hostile.rbl"; } },
      languageId: "redblue",
      version: 1,
      lineCount: badLineCount,
      isClosed: false,
      lineAt() {
        lineAtCalls += 1;
        return { text: "x" };
      },
    };
    client.nextFormatResult = [
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "x" },
    ];
    const edits = await fireFormat(doc);
    assert.ok(Array.isArray(edits) && edits.length === 0, "rejected payload yields strict []");
    assert.equal(lineAtCalls, 0, `lineAt must not run for lineCount=${badLineCount}`);
  }
  await ext.deactivate();
});

test("round3: startup TOCTOU exit/signal/client-stop between listener registrations is caught by post-attach recheck", async () => {
  for (const [label, kind] of [
    ["exitCode", "exitCode"],
    ["signalCode", "signalCode"],
    ["clientState", "clientState"],
  ]) {
    reset();
    vscode.__setConfig({ ...BASE_CONFIG });
    // deferServerProcess so pre-start observation sees no child; during
    // client.start() the process is spawned and post-start observation
    // attaches "exit" first, then "error": our mutation fires on "error"
    // registration *after* the exit hook is already attached, without emitting
    // any event on it. Only the post-attach state recheck can catch it.
    vscode.__setClientBehavior({
      deferServerProcess: true,
      withServerProcess: true,
      mutateStateOnEventAttach: "error",
      mutateKind: kind === "clientState" ? "clientState" : kind === "signalCode" ? "signalCode" : "exitCode",
      mutateExitCodeValue: 23,
      mutateSignalValue: "SIGTERM",
    });
    await ext.activate(vscode.__makeContext());
    const client = vscode.__state().createdClients[0];
    assert.ok(client, `${label}: client created`);
    assert.equal(client.startCount, 1, `${label}: start ran`);
    assert.equal(client.disposeCount, 1, `${label}: dead/stopped client must be finalized`);
    assert.equal(
      client._serverProcess.__listenerCount("exit"),
      0,
      `${label}: no dangling exit hooks left on dead child`,
    );

    client.nextFormatResult = [
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "x" },
    ];
    const event = vscode.__makeSaveEvent(
      vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
    );
    vscode.__fireWillSave(event);
    assert.equal(event.waitUntilPromise, undefined, `${label}: dead server must never format`);
    assert.equal(
      ext.__lifecycleSnapshotForTests()?.state,
      "stopped",
      `${label}: lifecycle must remain stopped`,
    );
  }
});
