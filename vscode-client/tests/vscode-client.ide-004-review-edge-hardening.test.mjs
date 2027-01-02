import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import {
  BoundedStreamMessageReader,
  MAX_LSP_RESPONSE_BYTES,
  assertMachineScopedConfig,
  isWithinFormattingResponseLimit,
  validateDocumentBounds,
  validateServerConfig,
} from "../src/logic.ts";

function frame(object) {
  const body = Buffer.from(JSON.stringify(object), "utf8");
  return Buffer.concat([
    Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"),
    body,
  ]);
}

test("ide-004 edge: bounded reader dispose isolates throwing removeListener and resets parser", () => {
  const attached = new Map();
  const removeAttempts = [];
  let threwEndRemoval = false;
  const readable = {
    on(event, listener) {
      const list = attached.get(event) ?? new Set();
      list.add(listener);
      attached.set(event, list);
    },
    removeListener(event, listener) {
      removeAttempts.push(event);
      if (event === "end" && !threwEndRemoval) {
        threwEndRemoval = true;
        throw new Error("hostile end removeListener");
      }
      attached.get(event)?.delete(listener);
    },
    destroy() {},
  };
  const reader = new BoundedStreamMessageReader(readable, 1024);
  const messages = [];
  reader.listen((message) => messages.push(message));
  // Start a partial frame so parser state is non-empty before disposal.
  const partial = frame({ id: 1, result: "abcdef" });
  for (const listener of attached.get("data") ?? []) {
    listener(partial.subarray(0, partial.length - 2));
  }
  assert.equal(messages.length, 0);

  reader.dispose();
  // Every event must be attempted even though removing "end" threw.
  assert.deepEqual(removeAttempts, ["data", "end", "close", "error"]);
  // Only the removal that threw may remain; all other listeners are detached.
  assert.equal(attached.get("data")?.size ?? 0, 0);
  assert.equal(attached.get("end")?.size ?? 0, 1);
  assert.equal(attached.get("close")?.size ?? 0, 0);
  assert.equal(attached.get("error")?.size ?? 0, 0);

  // Disposal is idempotent: fields were cleared, so a second dispose does not
  // re-attempt already-detached listeners; a fresh listen still starts clean.
  reader.dispose();
  assert.deepEqual(removeAttempts, ["data", "end", "close", "error"]);
  attached.get("end")?.clear();
  const second = [];
  reader.listen((message) => second.push(message));
  for (const listener of attached.get("data") ?? []) listener(frame({ id: 2, result: [] }));
  assert.deepEqual(second, [{ id: 2, result: [] }]);
  reader.dispose();
});

test("ide-004 edge: bounded reader attach-failure cleanup still removes all listeners when one removal throws", () => {
  const attached = new Map();
  const removeAttempts = [];
  const readable = {
    on(event, listener) {
      const list = attached.get(event) ?? new Set();
      list.add(listener);
      attached.set(event, list);
      if (event === "close") throw new Error("hostile close attach");
    },
    removeListener(event, listener) {
      removeAttempts.push(event);
      if (event === "data") throw new Error("hostile data removeListener");
      attached.get(event)?.delete(listener);
    },
    destroy() {},
  };
  const reader = new BoundedStreamMessageReader(readable, 1024);
  const errors = [];
  reader.onError((error) => errors.push(error));
  reader.listen(() => assert.fail("no frame should be delivered when listener attach fails"));
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /hostile close attach/);
  assert.ok(removeAttempts.includes("data"));
  assert.ok(removeAttempts.includes("close"));
  assert.ok(removeAttempts.includes("error"));
  // Only the removal that threw ("data") may remain; other event listeners
  // must still be detached even though one removal threw.
  assert.equal(attached.get("data")?.size ?? 0, 1);
  assert.equal(attached.get("end")?.size ?? 0, 0);
  assert.equal(attached.get("close")?.size ?? 0, 0);
  assert.equal(attached.get("error")?.size ?? 0, 0);
  // A late chunk on the stubborn listener must be inert after failure.
  for (const listener of attached.get("data") ?? []) listener(frame({ id: 9 }));
  assert.deepEqual(errors.length, 1);
  assert.equal(attached.get("end")?.size ?? 0, 0);
  // Failed reader must not attach again.
  reader.listen(() => assert.fail("failed reader must stay closed"));
  assert.equal(attached.get("data")?.size ?? 0, 1);
});

test("ide-004 edge: hostile array/Proxy metadata fails closed without iteration", () => {
  const revoked = Proxy.revocable([], {});
  revoked.revoke();
  assert.throws(() => validateServerConfig("rb", revoked.proxy), /server\.args/);

  const throwingLength = new Proxy(["lsp"], {
    get(target, prop, receiver) {
      if (prop === "length") throw new Error("hostile args length");
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.throws(() => validateServerConfig("rb", throwingLength), /server\.args/);

  const response = new Proxy([], {
    get(target, prop, receiver) {
      if (prop === "length") throw new Error("hostile response length");
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.equal(isWithinFormattingResponseLimit(response), false);

  const bounds = new Proxy(
    { lineCount: 1 },
    {
      get(target, prop, receiver) {
        if (prop === "lineLengths") throw new Error("hostile bounds getter");
        return Reflect.get(target, prop, receiver);
      },
    },
  );
  assert.equal(validateDocumentBounds(bounds), false);

  // Machine-scope inspection must reject a throwing scope even when other
  // scopes are clean, and must reject inherited workspace overrides.
  const throwingScope = {
    inspect() {
      return {
        workspaceFolderValue: undefined,
        get workspaceValue() {
          throw new Error("hostile workspace scope");
        },
      };
    },
  };
  assert.throws(() => assertMachineScopedConfig(throwingScope, "server.path"), /machine scope only/);
  const inheritedOverride = Object.create({ workspaceLanguageValue: "rb" });
  inheritedOverride.inspect = () => inheritedOverride;
  assert.throws(
    () => assertMachineScopedConfig(inheritedOverride, "server.path"),
    /machine scope only/,
  );
});

test("ide-004 edge: exact response cap is accepted while cap+1 is rejected before parsing", async () => {
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream, MAX_LSP_RESPONSE_BYTES);
  const errors = [];
  const messages = [];
  reader.onError((error) => errors.push(error));
  reader.listen((message) => messages.push(message));
  stream.write(`Content-Length: ${MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n`);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(messages.length, 0);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /exceeds/);
  reader.dispose();
});
