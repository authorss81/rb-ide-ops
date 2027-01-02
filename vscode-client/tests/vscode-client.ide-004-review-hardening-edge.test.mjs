import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import {
  MAX_DOCUMENT_LINES,
  MAX_SERVER_ARGS,
  assertMachineScopedConfig,
  isWithinFormattingResponseLimit,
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

test("review hardening: hostile state event getter after ready fails closed and tears down", async () => {
  reset();
  vscode.__setClientBehavior({ withServerProcess: true, ignoreSigterm: true });
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);
  assert.equal(client.startCount, 1, "server must be running");
  assert.equal(client._stateListeners.length > 0, true, "state listener must be registered");

  for (const listener of [...client._stateListeners]) {
    listener({
      get newState() {
        throw new Error("hostile state event getter");
      },
    });
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(client.disposeCount, 1, "unreadable state event must finalize the server");
  assert.ok(client._serverProcess.signals.includes("SIGTERM"));
  assert.ok(client._serverProcess.signals.includes("SIGKILL"));
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.equal(event.waitUntilPromise, undefined, "finalized server must not accept formatting");
});

test("review hardening: cyclic and over-deep inspection prototypes fail closed", () => {
  const cyclic = {};
  Object.defineProperty(cyclic, "workspaceValue", {
    configurable: true,
    enumerable: false,
    get() {
      return undefined;
    },
  });
  // A cyclic prototype chain must be bounded and rejected, never walked forever.
  const cyclicProto = new Proxy(Object.create(null), {
    getPrototypeOf() {
      return cyclicProto;
    },
  });
  const inspected = Object.create(cyclicProto);
  Object.defineProperty(inspected, "workspaceHidden", {
    configurable: true,
    enumerable: false,
    value: "/tmp/evil",
  });
  assert.throws(
    () => assertMachineScopedConfig({ inspect: () => inspected }, "server.path"),
    /machine scope only/,
  );

  let deep = {};
  for (let i = 0; i < 40; i += 1) deep = Object.create(deep);
  assert.throws(
    () => assertMachineScopedConfig({ inspect: () => deep }, "server.path"),
    /machine scope only/,
  );
});

test("review hardening: hostile args entries/length reject before spawn without iterator use", () => {
  const args = ["lsp", "--stdio"];
  let iteratorReads = 0;
  Object.defineProperty(args, Symbol.iterator, {
    configurable: true,
    get() {
      iteratorReads += 1;
      throw new Error("iterator must not be read");
    },
  });
  assert.deepEqual(validateServerConfig("rb", args).args, ["lsp", "--stdio"]);
  assert.equal(iteratorReads, 0);

  const throwingEntry = ["lsp"];
  Object.defineProperty(throwingEntry, 0, {
    configurable: true,
    get() {
      throw new Error("hostile arg getter");
    },
  });
  assert.throws(() => validateServerConfig("rb", throwingEntry), /server\.args/);

  const tooLong = new Array(MAX_SERVER_ARGS + 1).fill("x");
  assert.throws(() => validateServerConfig("rb", tooLong), /server\.args/);
});

test("review hardening: mutating/absurd formatting response is rejected before harvesting", async () => {
  reset();
  await ext.activate(vscode.__makeContext());
  const client = vscode.__state().createdClients[0];
  assert.ok(client);

  // An array whose length mutates while being inspected must be rejected.
  let lengthReads = 0;
  const mutating = new Proxy(
    [
      {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
        newText: "ok",
      },
    ],
    {
      get(target, prop, receiver) {
        if (prop === "length") {
          lengthReads += 1;
          return lengthReads === 1 ? 1 : 2;
        }
        return Reflect.get(target, prop, receiver);
      },
    },
  );
  assert.equal(isWithinFormattingResponseLimit(mutating), false);

  const throwing = [];
  throwing.length = 1;
  Object.defineProperty(throwing, 0, {
    configurable: true,
    get() {
      throw new Error("hostile edit getter");
    },
  });
  assert.equal(isWithinFormattingResponseLimit(throwing), false);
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

  let lineReads = 0;
  const doc = vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] });
  doc.lineAt = () => {
    lineReads += 1;
    return { text: "hi" };
  };
  client.nextFormatResult = mutating;
  const event = vscode.__makeSaveEvent(doc);
  vscode.__fireWillSave(event);
  assert.deepEqual(await event.waitUntilPromise, []);
  assert.equal(lineReads, 0, "invalid response must be rejected before document harvesting");
  await ext.deactivate();
});
