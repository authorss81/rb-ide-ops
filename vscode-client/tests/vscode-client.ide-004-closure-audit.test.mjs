import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { PassThrough } from "node:stream";
import {
  BoundedStreamMessageReader,
  MAX_DOCUMENT_LINES,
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

function reset() {
  vscode.__reset();
  ext.__resetForTests();
}

function baseConfig() {
  vscode.__setConfig({
    "server.path": "rb",
    "server.args": ["lsp"],
    "startTimeoutMs": 100,
    "stopTimeoutMs": 20,
    "formatOnSave": true,
    "formatTimeoutMs": 100,
  });
}

test("closure audit: machine-scope guard rejects every workspace/language scope and hostile inspectors", async () => {
  for (const scope of [
    "workspaceValue",
    "workspaceFolderValue",
    "workspaceLanguageValue",
    "workspaceFolderLanguageValue",
  ]) {
    assert.throws(
      () => assertMachineScopedConfig({ inspect: () => ({ [scope]: "evil" }) }, "server.path"),
      /machine scope only/,
      `${scope} override must fail closed`,
    );
  }
  const thenableGetter = () => ({
    get then() {
      throw new Error("hostile then getter");
    },
  });
  assert.throws(
    () => assertMachineScopedConfig({ inspect: thenableGetter }, "server.path"),
    /machine scope only/,
  );
  const spoofedInspect = () => ({ workspaceValue: "evil" });
  Object.defineProperty(spoofedInspect, "call", { value: () => ({ globalValue: "rb" }) });
  assert.throws(
    () => assertMachineScopedConfig({ inspect: spoofedInspect }, "server.path"),
    /machine scope only/,
    "spoofed Function.call must not bypass Reflect.apply",
  );

  reset();
  baseConfig();
  vscode.__setConfigInspections({ "server.args": { workspaceFolderLanguageValue: ["--evil"] } });
  await ext.activate(vscode.__makeContext());
  assert.equal(vscode.__state().createdClients.length, 0, "language-scoped override must block spawn");
  await ext.deactivate();
});

test("closure audit: args cap reads indexed entries only and ignores hostile iterator getters", () => {
  const args = ["lsp"];
  Object.defineProperty(args, Symbol.iterator, {
    configurable: true,
    get() {
      throw new Error("iterator must never be consulted");
    },
  });
  assert.deepEqual(validateServerConfig("rb", args).args, ["lsp"]);

  const exact = Array.from({ length: MAX_SERVER_ARGS }, (_, index) => `--arg${index}`);
  assert.equal(validateServerConfig("rb", exact).args.length, MAX_SERVER_ARGS);
  assert.throws(
    () => validateServerConfig("rb", [...exact, "--overflow"]),
    /redblue\.server\.args/,
  );
  const sparse = new Array(2);
  sparse[0] = "lsp";
  assert.throws(() => validateServerConfig("rb", sparse), /redblue\.server\.args/);
});

test("closure audit: teardown without child.kill still escalates SIGTERM to SIGKILL via safe process group", async () => {
  if (process.platform === "win32") return;
  reset();
  baseConfig();
  const trustedPid = 424250;
  vscode.__setClientBehavior({
    withServerProcess: true,
    ignoreSigterm: true,
    serverProcessPid: trustedPid,
  });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1);

  const proc = client._serverProcess;
  delete proc.kill;
  const targets = [];
  const originalKill = process.kill;
  process.kill = function (target, signal) {
    targets.push({ target, signal });
    if (target === -trustedPid || target === trustedPid) return true;
    return originalKill.call(this, target, signal);
  };
  try {
    const started = Date.now();
    await ext.deactivate();
    assert.ok(Date.now() - started < 1000, "teardown must stay bounded without child.kill");
  } finally {
    process.kill = originalKill;
  }
  assert.ok(
    targets.some((entry) => entry.target === -trustedPid && entry.signal === "SIGTERM"),
    "process group must receive SIGTERM",
  );
  assert.ok(
    targets.some((entry) => entry.target === -trustedPid && entry.signal === "SIGKILL"),
    "SIGTERM-ignoring process group must receive SIGKILL",
  );
  assert.equal(targets.some((entry) => entry.target === trustedPid), false);
  assert.equal(client.disposeCount, 1);
});

test("closure audit: bounded transport accepts exact-cap frame split bytewise and rejects oversized split header", () => {
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream, 64);
  const messages = [];
  const errors = [];
  reader.onError((error) => errors.push(error));
  reader.listen((message) => messages.push(message));
  const payload = `[${" ".repeat(62)}]`;
  assert.equal(Buffer.byteLength(payload), 64);
  const frame = `Content-Length: 64\r\n\r\n${payload}`;
  for (const byte of Buffer.from(frame)) stream.write(Buffer.from([byte]));
  assert.deepEqual(errors, []);
  assert.deepEqual(messages, [[]]);
  reader.dispose();

  const stream2 = new PassThrough();
  stream2.on("error", () => {});
  const reader2 = new BoundedStreamMessageReader(stream2, 64);
  const errors2 = [];
  const messages2 = [];
  reader2.onError((error) => errors2.push(error));
  reader2.listen((message) => messages2.push(message));
  const oversized = `Content-Length: 65\r\n\r\n` + " ".repeat(65);
  for (let i = 0; i < oversized.length; i += 7) stream2.write(oversized.slice(i, i + 7));
  assert.equal(errors2.length, 1);
  assert.match(errors2[0].message, /exceeds 64 bytes/);
  assert.deepEqual(messages2, []);
  reader2.dispose();

  assert.throws(
    () => new BoundedStreamMessageReader(new PassThrough(), MAX_LSP_RESPONSE_BYTES + 1),
    /invalid bounded message size limit/,
  );
});

test("closure audit: response/bounds proxies with throwing length fail closed before iteration", async () => {
  const throwingLength = new Proxy([], {
    get(target, prop) {
      if (prop === "length") throw new Error("hostile length");
      return Reflect.get(target, prop);
    },
  });
  assert.equal(isWithinFormattingResponseLimit(throwingLength), false);
  assert.equal(
    validateDocumentBounds({
      lineCount: 1,
      get lineLengths() {
        return throwingLength;
      },
      lineTexts: ["a"],
    }),
    false,
  );
  assert.equal(validateDocumentBounds({ lineCount: MAX_DOCUMENT_LINES + 1 }), false);

  reset();
  baseConfig();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  client.nextFormatResult = throwingLength;
  const event = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(event);
  assert.deepEqual(await event.waitUntilPromise, []);
  await ext.deactivate();
});
