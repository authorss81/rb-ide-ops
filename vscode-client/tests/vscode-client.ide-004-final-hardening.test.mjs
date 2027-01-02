import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { register } from "node:module";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const {
  BoundedStreamMessageReader,
  MAX_DOCUMENT_LINES,
  MAX_LSP_MESSAGE_HEADER_BYTES,
  MAX_LSP_NEW_TEXT_CHARS,
  MAX_LSP_RESPONSE_BYTES,
  MAX_SERVER_ARGS,
  assertMachineScopedConfig,
  validateDocumentBounds,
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

function reset() {
  vscode.__reset();
  ext.__resetForTests();
}

async function activateWith(behavior = {}, config = BASE_CONFIG, inspections) {
  reset();
  vscode.__setConfig(config);
  vscode.__setClientBehavior(behavior);
  if (inspections) vscode.__setConfigInspections(inspections);
  await ext.activate(vscode.__makeContext());
  return vscode.__state().createdClients[0];
}

function formatEdit(range, newText) {
  return [{ range, newText }];
}

test("ide-004 closure: exotic workspace inspection fields fail closed for machine-scoped keys", () => {
  assert.throws(
    () =>
      assertMachineScopedConfig(
        { inspect: () => ({ key: "server.path", workspaceOverrideValue: "/tmp/evil" }) },
        "server.path",
      ),
    /machine scope only/,
  );
  assert.throws(
    () =>
      assertMachineScopedConfig(
        {
          inspect() {
            const proto = { workspaceFutureValue: "/tmp/evil" };
            return Object.create(proto);
          },
        },
        "server.path",
      ),
    /machine scope only/,
  );
  assert.throws(
    () =>
      assertMachineScopedConfig(
        {
          inspect() {
            const record = {};
            Object.defineProperty(record, "workspaceHiddenValue", {
              enumerable: false,
              get() {
                throw new Error("hostile hidden workspace scope");
              },
            });
            return record;
          },
        },
        "server.path",
      ),
    /machine scope only/,
  );
  assert.doesNotThrow(() =>
    assertMachineScopedConfig(
      { inspect: () => ({ key: "server.path", globalValue: "/usr/bin/rb", defaultValue: "rb" }) },
      "server.path",
    ),
  );
});

test("ide-004 closure: activation refuses to spawn when an exotic workspace scope overrides server.path", async () => {
  const client = await activateWith(
    {},
    BASE_CONFIG,
    {
      "server.path": { key: "server.path", workspaceCustomValue: "/tmp/attacker-controlled" },
    },
  );
  assert.equal(client, undefined, "no language client may be created for a workspace override");
  assert.equal(vscode.__state().createdClients.length, 0);
  assert.equal(ext.__lifecycleSnapshotForTests().state, "stopped");
});

test("ide-004 closure: args iterator cannot bypass MAX_SERVER_ARGS or smuggle entries", () => {
  const iteratorBomb = ["lsp", "--stdio"];
  iteratorBomb[Symbol.iterator] = function* () {
    for (let i = 0; i < MAX_SERVER_ARGS + 100; i += 1) yield `--injected-${i}`;
  };
  assert.deepEqual(validateServerConfig("rb", iteratorBomb).args, ["lsp", "--stdio"]);

  const shortIteratorLongLength = new Array(MAX_SERVER_ARGS + 1);
  shortIteratorLongLength[0] = "lsp";
  shortIteratorLongLength[Symbol.iterator] = function* () {
    yield "lsp";
  };
  assert.throws(() => validateServerConfig("rb", shortIteratorLongLength), /server\.args/);
});

test("ide-004 closure: running SIGTERM-ignoring real process tree is killed via SIGKILL escalation", async () => {
  if (process.platform === "win32") return;
  const client = await activateWith({ hangStop: true });
  assert.ok(client, "client must exist");
  assert.equal(client.startCount, 1, "server must be running before stop fallback");

  // Prove the running server applies an exact valid edit before teardown.
  client.nextFormatResult = formatEdit(
    { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
    "formatted",
  );
  const before = vscode.__makeSaveEvent(
    vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
  );
  vscode.__fireWillSave(before);
  const beforeEdits = await before.waitUntilPromise;
  assert.equal(beforeEdits.length, 1);
  assert.equal(beforeEdits[0].newText, "formatted");
  assert.equal(beforeEdits[0].range.start.line, 0);
  assert.equal(beforeEdits[0].range.end.character, 2);

  // Both the direct server and its grandchild ignore SIGTERM, so SIGTERM alone
  // leaves a live process tree after deactivate/restart.
  const script = `
    const { spawn } = require("node:child_process");
    process.on("SIGTERM", () => {});
    const grandchild = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{}); setInterval(()=>{}, 1000);"], {
      stdio: "ignore",
    });
    process.stdout.write(JSON.stringify({ parent: process.pid, grandchild: grandchild.pid }) + "\\n");
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ["-e", script], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const pids = await new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => reject(new Error("child did not report pids")), 5000);
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline >= 0) {
        clearTimeout(timer);
        try {
          resolve(JSON.parse(buffer.slice(0, newline)));
        } catch (error) {
          reject(error);
        }
      }
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });

  const isGone = (pid) => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return error?.code === "ESRCH";
    }
  };
  const waitGone = async (pid) => {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (isGone(pid)) return true;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return isGone(pid);
  };

  const exited = new Promise((resolve) => child.once("exit", resolve));
  try {
    // Real ChildProcess.kill() reports success even though the child ignores
    // SIGTERM; teardown must escalate to SIGKILL and clean the whole group.
    client._serverProcess = child;
    const started = Date.now();
    await ext.deactivate();
    assert.ok(Date.now() - started < 2000, "hanging stop fallback must remain bounded");
    await Promise.race([
      exited,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("SIGTERM-ignoring child survived teardown")), 3000),
      ),
    ]);
    assert.ok(await waitGone(pids.parent), "direct child must be killed");
    assert.ok(await waitGone(pids.grandchild), "grandchild must be killed via process-group cleanup");
    assert.equal(client.stopCount, 1, "stop must be attempted on running server");
    assert.equal(client.disposeCount, 1);

    const after = vscode.__makeSaveEvent(
      vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["hi"] }),
    );
    vscode.__fireWillSave(after);
    assert.equal(after.waitUntilPromise, undefined, "dead server must not format after teardown");
  } finally {
    try {
      process.kill(-pids.parent, "SIGKILL");
    } catch {}
    try {
      process.kill(pids.parent, "SIGKILL");
    } catch {}
    try {
      process.kill(pids.grandchild, "SIGKILL");
    } catch {}
  }
});

test("ide-004 closure: startup exit raced during listener registration fails closed", async () => {
  for (const behavior of [
    { withServerProcess: true, exitOnListenerAttach: true, startExitCode: 9 },
    { withServerProcess: true, exitOnListenerAttach: true, startSignalCode: "SIGKILL" },
    { withServerProcess: true, mutateStateOnEventAttach: "close", mutateKind: "signalCode", mutateSignalValue: "SIGKILL" },
    { withServerProcess: true, exitClientStateOnListenerAttach: true, exitClientStateValue: 4 },
  ]) {
    const client = await activateWith(behavior);
    assert.ok(client, "client must be constructed");
    assert.equal(client.disposeCount, 1, "failed startup must dispose its client");
    assert.equal(ext.__lifecycleSnapshotForTests().state, "stopped", "lifecycle must never be running");
    const event = vscode.__makeSaveEvent(
      vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
    );
    vscode.__fireWillSave(event);
    assert.equal(event.waitUntilPromise, undefined, "dead server must not be allowed to format");
  }
});

test("ide-004 closure: document harvesting and bounds validation enforce hard line caps", async () => {
  const client = await activateWith();
  client.nextFormatResult = formatEdit(
    { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
    "x",
  );

  const overCap = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["ok"] });
  overCap.lineCount = MAX_DOCUMENT_LINES + 1;
  let calls = 0;
  overCap.lineAt = () => {
    calls += 1;
    return { text: "x" };
  };
  const event = vscode.__makeSaveEvent(overCap);
  vscode.__fireWillSave(event);
  assert.deepEqual(await event.waitUntilPromise, []);
  assert.equal(calls, 0, "must not touch lineAt when lineCount exceeds hard cap");

  const totalCharsDoc = vscode.__makeDocument({ languageId: "redblue", version: 2, lines: ["ok"] });
  totalCharsDoc.lineCount = 11;
  totalCharsDoc.lineAt = () => {
    calls += 1;
    return { text: "a".repeat(MAX_LSP_NEW_TEXT_CHARS * 4) };
  };
  const event2 = vscode.__makeSaveEvent(totalCharsDoc);
  vscode.__fireWillSave(event2);
  assert.deepEqual(await event2.waitUntilPromise, []);
  assert.ok(calls <= 11, "harvest must stop once total document char cap is exceeded");

  assert.equal(
    validateDocumentBounds({
      lineCount: MAX_DOCUMENT_LINES + 1,
      lineLengths: [0],
      lineTexts: [""],
    }),
    false,
  );
  assert.equal(
    validateDocumentBounds({
      lineCount: 2,
      lineLengths: [MAX_LSP_NEW_TEXT_CHARS * 4, MAX_LSP_NEW_TEXT_CHARS * 4],
      lineTexts: [],
    }),
    false,
  );
});

test("ide-004 closure: bounded transport rejects oversized frames before JSON.parse", async () => {
  const makeStream = () => {
    const listeners = new Map();
    return {
      on(event, cb) {
        const list = listeners.get(event) ?? [];
        list.push(cb);
        listeners.set(event, list);
      },
      removeListener(event, cb) {
        const list = listeners.get(event) ?? [];
        listeners.set(event, list.filter((entry) => entry !== cb));
      },
      emit(event, value) {
        for (const cb of [...(listeners.get(event) ?? [])]) cb(value);
      },
      destroy() {},
    };
  };

  // Oversized declared frame body fails on the header alone, before any body
  // bytes (let alone JSON.parse) are materialized.
  const stream = makeStream();
  const reader = new BoundedStreamMessageReader(stream, MAX_LSP_RESPONSE_BYTES);
  const errors = [];
  reader.onError((error) => errors.push(error));
  reader.listen(() => {
    throw new Error("oversized frame must never reach the message callback");
  });
  stream.emit(
    "data",
    Buffer.from(`Content-Length: ${MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n{not json`),
  );
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /exceeds/);

  // Header cap is enforced before accumulating unbounded header bytes.
  const headerStream = makeStream();
  const headerReader = new BoundedStreamMessageReader(headerStream, MAX_LSP_RESPONSE_BYTES);
  const headerErrors = [];
  headerReader.onError((error) => headerErrors.push(error));
  headerReader.listen(() => {
    throw new Error("invalid header must never reach the message callback");
  });
  headerStream.emit("data", Buffer.from("X-Padding: " + "a".repeat(MAX_LSP_MESSAGE_HEADER_BYTES + 64)));
  assert.equal(headerErrors.length, 1);
  assert.match(headerErrors[0].message, /header exceeds limit/);

  // A well-formed frame within the cap is delivered intact.
  const okStream = makeStream();
  const okReader = new BoundedStreamMessageReader(okStream, MAX_LSP_RESPONSE_BYTES);
  const messages = [];
  okReader.onError((error) => {
    throw error;
  });
  okReader.listen((message) => messages.push(message));
  const payload = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, result: ["ok"] }), "utf8");
  okStream.emit("data", Buffer.concat([Buffer.from(`Content-Length: ${payload.length}\r\n\r\n`), payload]));
  assert.deepEqual(messages, [{ jsonrpc: "2.0", id: 1, result: ["ok"] }]);
});

test("ide-004 closure: formatting assertions require exact edits and reject oversized newText", async () => {
  const client = await activateWith();
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hello world"] });
  client.nextFormatResult = formatEdit(
    { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } },
    "rbl",
  );
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  const edits = await event.waitUntilPromise;
  assert.equal(Array.isArray(edits), true);
  assert.equal(edits.length, 1, "valid formatting response must produce exactly one edit");
  assert.equal(edits[0].newText, "rbl");
  assert.equal(edits[0].range.start.line, 0);
  assert.equal(edits[0].range.start.character, 6);
  assert.equal(edits[0].range.end.line, 0);
  assert.equal(edits[0].range.end.character, 11);

  doc.version = 2;
  client.nextFormatResult = formatEdit(
    { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
    "x".repeat(MAX_LSP_NEW_TEXT_CHARS + 1),
  );
  const event2 = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event2);
  const rejected = await event2.waitUntilPromise;
  assert.equal(Array.isArray(rejected), true);
  assert.equal(rejected.length, 0, "oversized newText must be rejected with strict []");
});
