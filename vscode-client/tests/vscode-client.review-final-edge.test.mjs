import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const {
  MAX_LSP_EDITS,
  MAX_LSP_NEW_TEXT_CHARS,
  MAX_LSP_TOTAL_NEW_TEXT_CHARS,
  MAX_DOCUMENT_LINES,
} = await import("../src/logic.ts");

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

test("review final: silent child exit after SIGTERM still force-cleans process group", async () => {
  if (process.platform === "win32") return;
  reset();
  baseConfig();
  vscode.__setClientBehavior({ withServerProcess: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.equal(client.startCount, 1, "server must be running before teardown");

  const pid = 424243;
  const groupSignals = [];
  const originalKill = process.kill;
  process.kill = function (target, signal) {
    if (target === -pid) {
      groupSignals.push(signal);
      return true;
    }
    return originalKill.call(this, target, signal);
  };

  let exitCode = null;
  const proc = {
    pid,
    get exitCode() { return exitCode; },
    signalCode: null,
    killed: false,
    kill(signal) {
      // Child exits shortly after SIGTERM, but no exit/close event is ever
      // delivered (a missed event / hostile emitter). Teardown's escalation
      // timer must still SIGKILL the remaining process group.
      if (signal === "SIGTERM") {
        setTimeout(() => { exitCode = 0; }, 10);
        return true;
      }
      return true;
    },
    once() {},
    removeListener() {},
  };
  try {
    client._serverProcess = proc;
    const started = Date.now();
    await ext.deactivate();
    assert.ok(Date.now() - started < 500, "teardown must remain bounded");
    assert.ok(groupSignals.includes("SIGKILL"), "missed exit must still clean process group");
  } finally {
    process.kill = originalKill;
  }
});

test("review final: post-ready non-Running or malformed client state transition finalizes server", async () => {
  for (const event of [{ newState: 3 }, { newState: 5 }, {}, { newState: undefined }]) {
    reset();
    baseConfig();
    vscode.__setClientBehavior({ withServerProcess: true, ignoreSigterm: true });
    await ext.activate(vscode.__makeContext());
    const client = vscode.__state().createdClients[0];
    assert.ok(client);
    assert.equal(client.startCount, 1);
    assert.equal(client.disposeCount, 0);
    for (const listener of [...client._stateListeners]) listener(event);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(client.disposeCount, 1, `state ${JSON.stringify(event)} must finalize`);
    assert.ok(client._serverProcess.signals.includes("SIGKILL"), "child must be killed");
    const save = vscode.__makeSaveEvent(
      vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
    );
    vscode.__fireWillSave(save);
    assert.equal(save.waitUntilPromise, undefined, "finalized server must not format");
  }
});

test("review final: exact edit count cap works while total newText cap rejects before harvest", async () => {
  reset();
  baseConfig();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  let lineAtCalls = 0;
  const originalLineAt = doc.lineAt.bind(doc);
  doc.lineAt = (line) => {
    lineAtCalls += 1;
    return originalLineAt(line);
  };

  // Each edit is under the per-edit cap, but together they exceed the total.
  const perEdit = "x".repeat(MAX_LSP_NEW_TEXT_CHARS);
  const editCount = Math.ceil(MAX_LSP_TOTAL_NEW_TEXT_CHARS / MAX_LSP_NEW_TEXT_CHARS) + 1;
  assert.ok(editCount <= MAX_LSP_EDITS);
  client.nextFormatResult = Array.from({ length: editCount }, () => ({
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
    newText: perEdit,
  }));
  const rejected = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(rejected);
  assert.deepEqual(await rejected.waitUntilPromise, []);
  assert.equal(lineAtCalls, 0, "oversized total newText must be rejected before harvesting");

  // Boundary: a single valid edit still applies (guards against no-op regression).
  doc.version += 1;
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" },
  ];
  const accepted = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(accepted);
  const edits = await accepted.waitUntilPromise;
  assert.equal(edits.length, 1);
  assert.equal(edits[0].newText, "ok");
  assert.ok(lineAtCalls >= 1, "valid response must harvest document lines");
  await ext.deactivate();
});

test("review final: machine scope inherited and language scope overrides reject spawn", async () => {
  for (const inspection of [
    Object.create({ workspaceValue: "/tmp/evil" }),
    { workspaceFolderLanguageValue: ["--evil"] },
  ]) {
    reset();
    baseConfig();
    vscode.__setConfigInspections({ "server.path": inspection });
    const originalError = console.error;
    console.error = () => {};
    try {
      await ext.activate(vscode.__makeContext());
    } finally {
      console.error = originalError;
    }
    assert.equal(vscode.__state().createdClients.length, 0);
    assert.equal(vscode.__state().startCalls, 0);
  }
});

test("review final: lineCount over cap rejected before any harvest even with valid response", async () => {
  reset();
  baseConfig();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  let calls = 0;
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  doc.lineCount = MAX_DOCUMENT_LINES + 1;
  doc.lineAt = () => { calls += 1; return { text: "hi" }; };
  client.nextFormatResult = [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "ok" },
  ];
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.deepEqual(await event.waitUntilPromise, []);
  assert.equal(calls, 0);
  await ext.deactivate();
});
