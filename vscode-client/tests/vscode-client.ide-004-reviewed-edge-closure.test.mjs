import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const {
  MAX_LSP_RESPONSE_BYTES,
  BoundedStreamMessageReader,
  validateDocumentBounds,
  validateLspTextEdits,
  MAX_DOCUMENT_LINES,
} = await import("../src/logic.ts");

function reset() {
  vscode.__reset();
  ext.__resetForTests();
}

function baseConfig() {
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 100,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
}

test("ide-004 reviewed: rejecting async child.kill still escalates SIGTERM to SIGKILL without unhandled rejection", async () => {
  reset();
  baseConfig();
  vscode.__setClientBehavior({ withServerProcess: true, ignoreSigterm: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const proc = client._serverProcess;
  const originalKill = proc.kill.bind(proc);
  proc.kill = (signal = "SIGTERM") => {
    const result = originalKill(signal);
    if (signal === "SIGTERM") return Promise.reject(new Error("async kill failure"));
    return result;
  };
  let unhandled = 0;
  const onUnhandled = () => { unhandled += 1; };
  process.on("unhandledRejection", onUnhandled);
  try {
    const started = Date.now();
    await ext.deactivate();
    assert.ok(Date.now() - started < 1500, "teardown must stay bounded");
    assert.equal(unhandled, 0, "async kill rejection must be handled internally");
    assert.ok(proc.signals.includes("SIGTERM"));
    assert.ok(proc.signals.includes("SIGKILL"));
    assert.equal(proc.signalCode, "SIGKILL");
  } finally {
    process.removeListener("unhandledRejection", onUnhandled);
  }
});

test("ide-004 reviewed: hostile machine-scope inspector traps and line caps fail closed before iteration", async () => {
  reset();
  baseConfig();
  const hostileInspection = new Proxy(
    {},
    {
      ownKeys() { throw new Error("hostile ownKeys"); },
      get() { return undefined; },
      getPrototypeOf() { return null; },
    },
  );
  vscode.__setConfigInspections({ "server.path": hostileInspection });
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 0);
  assert.equal(vscode.__state().startCalls, 0);

  let arrayRead = false;
  const hostileBounds = {
    lineCount: MAX_DOCUMENT_LINES + 1,
    get lineLengths() { arrayRead = true; return []; },
    get lineTexts() { arrayRead = true; return []; },
  };
  assert.equal(validateDocumentBounds(hostileBounds), false);
  assert.equal(validateLspTextEdits([], hostileBounds).rejected, true);
  assert.equal(arrayRead, false, "oversized lineCount must reject before touching arrays");
});

test("ide-004 reviewed: split oversized Content-Length frame is rejected before JSON.parse", async () => {
  reset();
  const { PassThrough } = await import("node:stream");
  const stream = new PassThrough();
  const reader = new BoundedStreamMessageReader(stream, MAX_LSP_RESPONSE_BYTES);
  let error;
  reader.onError((err) => { error = err; });
  let parsed = 0;
  reader.listen(() => { parsed += 1; });
  const frame = `Content-Length: ${MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n`;
  for (let i = 0; i < frame.length; i += 7) {
    stream.write(Buffer.from(frame.slice(i, i + 7)));
  }
  assert.ok(error, "oversized frame must surface an error");
  assert.match(error.message, /exceeds/);
  assert.equal(parsed, 0, "oversized frame must never reach JSON.parse");
  reader.dispose();
});
