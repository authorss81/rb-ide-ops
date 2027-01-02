import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const {
  MAX_DOCUMENT_LINES,
  MAX_DOCUMENT_LINE_LENGTH,
  assertMachineScopedValueMatchesInspection,
  readMachineScopedConfigValue,
  validateLspTextEdits,
} = await import("../src/logic.ts");

const machineScopeError = /machine scope only/;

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
    formatOnSave: true,
    formatTimeoutMs: 100,
    ...overrides,
  });
}

test("final review findings closure: config get/inspect mismatch cannot fail open in machine scope", () => {
  const matching = {
    get(key, def) {
      if (key === "server.path") return "rb";
      return def;
    },
    inspect(key) {
      return { key, globalValue: "rb", defaultValue: "rb" };
    },
  };
  assert.equal(readMachineScopedConfigValue(matching, "server.path", "fallback"), "rb");

  const mismatched = {
    get(key, def) {
      if (key === "server.path") return "/tmp/workspace-evil";
      return def;
    },
    inspect(key) {
      return { key, globalValue: "rb", defaultValue: "rb" };
    },
  };
  assert.throws(
    () => readMachineScopedConfigValue(mismatched, "server.path", "rb"),
    machineScopeError,
  );

  const mismatchedArgs = {
    get() {
      return ["--workspace-injected"];
    },
    inspect() {
      return { key: "server.args", globalValue: ["lsp"], defaultValue: ["lsp"] };
    },
  };
  assert.throws(
    () => readMachineScopedConfigValue(mismatchedArgs, "server.args", ["lsp"]),
    machineScopeError,
  );

  // A defined value with no machine/default candidate cannot be proven
  // machine-scoped and must fail closed unless the caller explicitly supplied
  // that exact fallback. Workspace fields and mismatched candidates still fail.
  assert.throws(
    () =>
      assertMachineScopedValueMatchesInspection(
        "server.path",
        { key: "server.path" },
        "rb",
      ),
    machineScopeError,
  );
  assert.equal(
    readMachineScopedConfigValue(
      { get: () => "rb", inspect: () => ({ key: "server.path" }) },
      "server.path",
      "rb",
    ),
    "rb",
  );
  assert.equal(
    readMachineScopedConfigValue(
      { get: () => undefined, inspect: () => ({ key: "server.startTimeoutMs" }) },
      "server.startTimeoutMs",
      undefined,
    ),
    undefined,
  );
  assert.throws(
    () => assertMachineScopedValueMatchesInspection("server.path", { globalValue: "rb" }, "/tmp/evil"),
    machineScopeError,
  );
  assert.doesNotThrow(() =>
    assertMachineScopedValueMatchesInspection("server.path", { defaultValue: "rb" }, "rb"),
  );
});

test("final review findings closure: activation rejects inspect/get TOCTOU workspace override", async () => {
  reset();
  baseConfig();
  const originalGetConfiguration = vscode.workspace.getConfiguration;
  vscode.workspace.getConfiguration = () => ({
    get(key, def) {
      if (key === "server.path") return "/tmp/workspace-evil-rb";
      if (key === "server.args") return ["lsp"];
      if (key === "server.startTimeoutMs") return 100;
      if (key === "server.stopTimeoutMs") return 100;
      return def;
    },
    inspect(key) {
      if (key === "server.path") {
        return { key, globalValue: "rb", defaultValue: "rb" };
      }
      return { key };
    },
  });
  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    console.error = originalConsoleError;
    vscode.workspace.getConfiguration = originalGetConfiguration;
  }
  assert.equal(vscode.__state().createdClients.length, 0, "mismatched get() value must not spawn");
  assert.equal(vscode.__state().startCalls, 0);
  await ext.deactivate();
});

test("final review findings closure: legacy timeout get/inspect mismatch fails closed", async () => {
  reset();
  baseConfig();
  delete vscode.__state().config["server.startTimeoutMs"];
  vscode.__setConfigInspections({
    startTimeoutMs: { key: "startTimeoutMs", globalValue: 120 },
  });
  vscode.__state().config.startTimeoutMs = 50;
  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    await ext.activate(vscode.__makeContext());
  } finally {
    console.error = originalConsoleError;
  }
  assert.equal(vscode.__state().createdClients.length, 0, "mismatched legacy timeout must not spawn");
  assert.equal(vscode.__state().startCalls, 0);
  await ext.deactivate();
});

test("final review findings closure: edit validation caps coordinates even without document bounds", () => {
  const makeEdit = (line, character) => [
    {
      range: { start: { line, character }, end: { line, character } },
      newText: "x",
    },
  ];
  assert.equal(validateLspTextEdits(makeEdit(MAX_DOCUMENT_LINES, 0)).rejected, true);
  assert.equal(validateLspTextEdits(makeEdit(0, MAX_DOCUMENT_LINE_LENGTH + 1)).rejected, true);
  assert.equal(validateLspTextEdits(makeEdit(MAX_DOCUMENT_LINES - 1, MAX_DOCUMENT_LINE_LENGTH)).rejected, false);
});
