import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const {
  MAX_DOCUMENT_LINES,
  MAX_DOCUMENT_TOTAL_CHARS,
  validateDocumentBounds,
  validateLspTextEdits,
  validateServerConfig,
  assertMachineScopedInspectionRecord,
} = await import("../src/logic.ts");

const BASE_CONFIG = {
  "server.path": "rb",
  "server.args": ["lsp"],
  "startTimeoutMs": 100,
  "stopTimeoutMs": 100,
  formatOnSave: true,
  formatTimeoutMs: 100,
};

function reset() {
  vscode.__reset();
  ext.__resetForTests();
}

test("final review edge: local legacy timeout TOCTOU cannot re-read workspace value after validation", async () => {
  reset();
  let legacyGetCalls = 0;
  const originalGetConfig = vscode.workspace.getConfiguration;
  vscode.workspace.getConfiguration = () => ({
    get(key, def) {
      if (key === "server.path") return "rb";
      if (key === "server.args") return ["lsp"];
      if (key === "server.startTimeoutMs") return undefined;
      if (key === "server.stopTimeoutMs") return 100;
      if (key === "startTimeoutMs") {
        legacyGetCalls += 1;
        // First read looks unset (so inspection is clean); an old second read
        // would return a workspace-derived value after validation.
        return legacyGetCalls === 1 ? undefined : 50;
      }
      return def;
    },
    inspect(key) {
      if (key === "server.path") return { key, globalValue: "rb", defaultValue: "rb" };
      if (key === "server.args") return { key, globalValue: ["lsp"], defaultValue: ["lsp"] };
      if (key === "server.stopTimeoutMs") return { key, globalValue: 100, defaultValue: 100 };
      return { key };
    },
  });
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    vscode.workspace.getConfiguration = originalGetConfig;
  }
  assert.equal(vscode.__state().createdClients.length, 1, "machine-scoped defaults still start");
  assert.equal(legacyGetCalls, 1, "legacy timeout must be snapshotted once, never re-read after validation");
  await ext.deactivate();
});

test("final review edge: hostile inspection key explosion fails closed before enumeration", () => {
  const huge = {};
  for (let i = 0; i < 300; i += 1) huge[`unrelated${i}`] = i;
  assert.throws(
    () => assertMachineScopedInspectionRecord("server.path", huge),
    /machine scope only/,
  );
});

test("final review edge: sparse server args fail closed and custom iterator is ignored", () => {
  const sparse = ["lsp", "x"];
  delete sparse[1];
  // eslint-disable-next-line no-array-constructor
  assert.throws(() => validateServerConfig("rb", sparse), /server\.args/);

  const args = ["lsp"];
  args[Symbol.iterator] = function* () {
    for (let i = 0; i < 500; i += 1) yield "--injected";
  };
  const validated = validateServerConfig("rb", args);
  assert.deepEqual(validated.args, ["lsp"]);
});

test("final review edge: hostile oversized bounds never touch line arrays", () => {
  let reads = 0;
  const lengths = new Proxy([], {
    get(target, prop, receiver) {
      if (prop === "length") reads += 1;
      return Reflect.get(target, prop, receiver);
    },
  });
  const texts = new Proxy([], {
    get(target, prop, receiver) {
      if (prop === "length") reads += 1;
      return Reflect.get(target, prop, receiver);
    },
  });
  const bounds = { lineCount: MAX_DOCUMENT_LINES + 1, lineLengths: lengths, lineTexts: texts };
  assert.equal(validateDocumentBounds(bounds), false);
  const result = validateLspTextEdits([], bounds);
  assert.equal(result.rejected, true);
  assert.deepEqual(result.edits, []);
  assert.equal(reads, 0, "oversized lineCount must be rejected before reading line arrays");
});

test("final review edge: lineTexts-only total char cap rejects over-limit and accepts exact boundary", () => {
  const oneLine = "a".repeat(1_000_000);
  const exactCount = MAX_DOCUMENT_TOTAL_CHARS / oneLine.length;
  const exact = { lineCount: exactCount, lineTexts: Array.from({ length: exactCount }, () => oneLine) };
  assert.equal(validateDocumentBounds(exact), true);
  const over = { lineCount: exactCount + 1, lineTexts: Array.from({ length: exactCount + 1 }, () => oneLine) };
  assert.equal(validateDocumentBounds(over), false);
});

test("final review edge: child handle without event hooks still gets bounded SIGKILL escalation", async () => {
  reset();
  vscode.__setConfig(BASE_CONFIG);
  vscode.__setClientBehavior({ withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  const minimal = {
    exitCode: null,
    signalCode: null,
    signals: [],
    kill(signal = "SIGTERM") {
      this.signals.push(signal);
      return true;
    },
  };
  client._serverProcess = minimal;
  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 1000, "minimal handle teardown must stay bounded");
  assert.ok(minimal.signals.includes("SIGTERM"), "initial SIGTERM must be attempted");
  assert.ok(minimal.signals.includes("SIGKILL"), "missing exit hooks must still escalate to SIGKILL");
});

test("final review edge: running-server hanging stop fallback kills child and stops formatting", async () => {
  reset();
  vscode.__setConfig({ ...BASE_CONFIG, "stopTimeoutMs": 20 });
  vscode.__setClientBehavior({ hangStop: true, ignoreSigterm: true, withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1, "server must actually be running");
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" },
  ];
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const before = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(before);
  assert.deepEqual((await before.waitUntilPromise).map((e) => e.newText), ["ok"]);

  const started = Date.now();
  await ext.deactivate();
  assert.ok(Date.now() - started < 1000, "hanging stop must be bounded");
  assert.equal(client.stopCount, 1);
  assert.equal(client.disposeCount, 1);
  assert.ok(client._serverProcess.signals.includes("SIGTERM"));
  assert.ok(client._serverProcess.signals.includes("SIGKILL"));
  assert.equal(client._serverProcess.signalCode, "SIGKILL");

  const after = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hi"] }),
  );
  vscode.__fireWillSave(after);
  assert.equal(after.waitUntilPromise, undefined, "dead server must not format after fallback");
});
