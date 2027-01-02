import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import {
  BoundedStreamMessageReader,
  MAX_LSP_MESSAGE_HEADER_BYTES,
  MAX_LSP_RESPONSE_BYTES,
} from "../src/logic.ts";

function frame(obj, eol = "\r\n") {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  return Buffer.concat([
    Buffer.from(`Content-Length: ${body.length}${eol}${eol}`, "ascii"),
    body,
  ]);
}

function emitChunks(stream, chunks) {
  for (const chunk of chunks) stream.write(chunk);
}

test("bounded transport: decodes valid frames across arbitrary chunk boundaries", async () => {
  const stream = new PassThrough();
  const reader = new BoundedStreamMessageReader(stream, 1024);
  const messages = [];
  let closed = false;
  const closedPromise = new Promise((resolve) => {
    reader.onClose(() => { closed = true; resolve(); });
  });
  reader.listen((msg) => messages.push(msg));

  const one = frame({ jsonrpc: "2.0", id: 1, result: [{ newText: "α😀" }] });
  const two = frame({ jsonrpc: "2.0", id: 2, result: [] }, "\n");
  const all = Buffer.concat([one, two]);
  // Split into 3-byte chunks to exercise header/body boundary handling.
  emitChunks(stream, Array.from({ length: Math.ceil(all.length / 3) }, (_, i) => all.subarray(i * 3, i * 3 + 3)));
  stream.end();
  await closedPromise;

  assert.deepEqual(messages, [
    { jsonrpc: "2.0", id: 1, result: [{ newText: "α😀" }] },
    { jsonrpc: "2.0", id: 2, result: [] },
  ]);
  assert.equal(closed, true);
});

test("bounded transport: rejects oversized Content-Length before body is buffered", () => {
  const stream = new PassThrough();
  let destroyed = false;
  stream.on("error", () => { destroyed = true; }); // consume expected error event
  const originalDestroy = stream.destroy.bind(stream);
  stream.destroy = (err) => { destroyed = true; return originalDestroy(err); };

  const reader = new BoundedStreamMessageReader(stream, 64);
  const errors = [];
  const messages = [];
  reader.onError((err) => errors.push(err));
  reader.listen((msg) => messages.push(msg));

  stream.write("Content-Length: 999999999\r\n\r\n");
  assert.equal(errors.length, 1, "oversized header must fail immediately");
  assert.match(errors[0].message, /exceeds/);
  assert.equal(destroyed, true);
  assert.deepEqual(messages, []);
});

test("bounded transport: rejects missing, duplicate, non-numeric, and oversized headers", () => {
  const badHeaders = [
    "Content-Type: application/vscode-jsonrpc\r\n\r\n{}",
    "Content-Length: 2\r\nContent-Length: 2\r\n\r\n{}",
    "Content-Length: -1\r\n\r\n{}",
    "Content-Length: abc\r\n\r\n{}",
    `Content-Length: ${MAX_LSP_RESPONSE_BYTES + 1}\r\n\r\n`,
  ];
  for (const header of badHeaders) {
    const stream = new PassThrough();
    stream.on("error", () => {});
    const reader = new BoundedStreamMessageReader(stream);
    const errors = [];
    reader.onError((err) => errors.push(err));
    reader.listen(() => assert.fail("no message should be emitted"));
    stream.write(header);
    assert.equal(errors.length, 1, `expected rejection for ${header.slice(0, 60)}`);
  }
});

test("bounded transport: rejects oversized header block and invalid JSON body", () => {
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream, 64);
  const errors = [];
  reader.onError((err) => errors.push(err));
  reader.listen(() => assert.fail("no message should be emitted"));
  stream.write("X-Pad: " + "a".repeat(10000));
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /header exceeds/);

  const stream2 = new PassThrough();
  stream2.on("error", () => {});
  const reader2 = new BoundedStreamMessageReader(stream2, 64);
  const errors2 = [];
  reader2.onError((err) => errors2.push(err));
  reader2.listen(() => assert.fail("no message should be emitted"));
  stream2.write("Content-Length: 3\r\n\r\n{no");
  assert.equal(errors2.length, 1);
});

test("bounded transport: listener error isolates callback failures and dispose detaches", () => {
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream, 64);
  const errors = [];
  reader.onError((err) => errors.push(err));
  const sub = reader.listen(() => { throw new Error("callback boom"); });
  stream.write(frame({ id: 1 }));
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /callback boom/);
  sub.dispose();
  assert.equal(stream.listenerCount("data"), 0);
});

test("bounded transport: accepts a large valid body sharing one chunk with a small header", async () => {
  const stream = new PassThrough();
  const reader = new BoundedStreamMessageReader(stream, 65536);
  const messages = [];
  reader.onError((err) => assert.fail(`unexpected transport error: ${err.message}`));
  reader.listen((msg) => messages.push(msg));
  const payload = { jsonrpc: "2.0", id: 1, result: [{ newText: "x".repeat(20000) }] };
  // Single write containing header + body > MAX_LSP_MESSAGE_HEADER_BYTES.
  stream.write(frame(payload));
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0], payload);
  reader.dispose();
});

test("bounded transport: rejects zero and invalid Content-Length before parsing", () => {
  for (const header of [
    "Content-Length: 0\r\n\r\n{}",
    "Content-Length: 00\r\n\r\n{}",
    "Content-Length: -0\r\n\r\n{}",
  ]) {
    const stream = new PassThrough();
    stream.on("error", () => {});
    const reader = new BoundedStreamMessageReader(stream, 1024);
    const errors = [];
    reader.onError((err) => errors.push(err));
    reader.listen(() => assert.fail("non-positive content length must not emit a message"));
    stream.write(header);
    assert.equal(errors.length, 1, `expected rejection for ${header.split("\r\n")[0]}`);
    assert.match(errors[0].message, /Content-Length/);
  }
});

test("bounded transport: exact frame-size cap is accepted and one byte over is rejected", () => {
  const body = "{}";
  const exact = new PassThrough();
  exact.on("error", () => {});
  const messages = [];
  const reader = new BoundedStreamMessageReader(exact, Buffer.byteLength(body));
  reader.onError((err) => assert.fail(`unexpected error: ${err.message}`));
  reader.listen((msg) => messages.push(msg));
  exact.write(frame(JSON.parse(body)));
  assert.deepEqual(messages, [{}]);

  const over = new PassThrough();
  over.on("error", () => {});
  const errors = [];
  const reader2 = new BoundedStreamMessageReader(over, Buffer.byteLength(body) - 1);
  reader2.onError((err) => errors.push(err));
  reader2.listen(() => assert.fail("oversized frame must not be emitted"));
  over.write(frame(JSON.parse(body)));
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /exceeds/);
});

test("bounded transport: handles Uint8Array/ArrayBuffer views and rejects invalid views", () => {
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream, 1024);
  const messages = [];
  const errors = [];
  reader.onError((err) => errors.push(err));
  reader.listen((msg) => messages.push(msg));

  // Buffer subarray sharing a larger underlying ArrayBuffer must be read only
  // within its own byte offsets (zero-copy without leaking surrounding bytes).
  const backing = Buffer.concat([Buffer.from("GARBAGE"), frame({ id: 7, result: [] })]);
  stream.write(backing.subarray(7));
  assert.deepEqual(messages, [{ id: 7, result: [] }]);

  // ArrayBuffer-like chunk with explicit offset/length, delivered through a
  // synthetic readable (Node streams reject plain objects in write()).
  const synthetic = {
    listeners: {},
    on(event, fn) { (this.listeners[event] ??= []).push(fn); },
    removeListener(event, fn) { this.listeners[event] = (this.listeners[event] ?? []).filter((l) => l !== fn); },
    destroy(err) { this.destroyed = err; },
    emit(event, value) { for (const fn of [...(this.listeners[event] ?? [])]) fn(value); },
  };
  const syntheticReader = new BoundedStreamMessageReader(synthetic, 1024);
  const syntheticMessages = [];
  const syntheticErrors = [];
  syntheticReader.onError((err) => syntheticErrors.push(err));
  syntheticReader.listen((msg) => syntheticMessages.push(msg));

  const body = Buffer.from(JSON.stringify({ id: 8 }), "utf8");
  const combined = Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]);
  synthetic.emit("data", { buffer: combined.buffer, byteOffset: combined.byteOffset, byteLength: combined.byteLength });
  assert.deepEqual(syntheticMessages, [{ id: 8 }]);

  // Out-of-range view fails closed without allocating or parsing.
  synthetic.emit("data", { buffer: new ArrayBuffer(4), byteOffset: 2, byteLength: 16 });
  assert.equal(syntheticErrors.length, 1);
  assert.match(syntheticErrors[0].message, /invalid transport chunk view/);
});

test("bounded transport: multiple valid frames in one large chunk are accepted", () => {
  const stream = new PassThrough();
  const reader = new BoundedStreamMessageReader(stream, 1024);
  const messages = [];
  reader.onError((err) => assert.fail(`unexpected transport error: ${err.message}`));
  reader.listen((msg) => messages.push(msg));
  const single = frame({ id: 1, result: "x".repeat(512) });
  const combined = Buffer.concat([single, single, single]);
  stream.write(combined);
  assert.equal(messages.length, 3);
  for (const msg of messages) assert.equal(msg.result.length, 512);
});

test("bounded transport: dispose mid-frame resets parser state for a fresh listener", () => {
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream, 1024);
  const first = [];
  reader.listen((msg) => first.push(msg));
  // Start a frame and deliver only part of its body, then stop listening.
  const partial = frame({ id: 1, result: "abcdef" });
  stream.write(partial.subarray(0, partial.length - 2));
  reader.dispose();

  // A new listener must start from a clean header state and decode the next frame.
  const second = [];
  reader.listen((msg) => second.push(msg));
  stream.write(frame({ id: 2, result: [] }));
  assert.deepEqual(first, []);
  assert.deepEqual(second, [{ id: 2, result: [] }]);
  reader.dispose();
});

test("bounded transport: failed reader does not reattach listeners on listen", () => {
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream, 64);
  const errors = [];
  reader.onError((err) => errors.push(err));
  reader.listen(() => {});
  stream.write("Content-Length: 999\r\n\r\n");
  assert.equal(errors.length, 1);
  assert.equal(stream.listenerCount("data"), 0);
  const messages = [];
  reader.listen((msg) => messages.push(msg));
  assert.equal(stream.listenerCount("data"), 0);
  assert.deepEqual(messages, []);
});

test("bounded transport: dispose inside message callback stops remaining frames in same chunk", () => {
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream, 1024);
  const messages = [];
  reader.onError((err) => assert.fail(`unexpected transport error: ${err.message}`));
  reader.listen((msg) => {
    messages.push(msg);
    reader.dispose();
  });
  stream.write(Buffer.concat([frame({ id: 1 }), frame({ id: 2 }), frame({ id: 3 })]));
  assert.deepEqual(messages, [{ id: 1 }]);
  assert.equal(stream.listenerCount("data"), 0);
});

test("bounded transport: stream that throws during listener attachment fails closed", () => {
  const reader = new BoundedStreamMessageReader(
    {
      on() {
        throw new Error("hostile stream on()");
      },
      removeListener() {},
      destroy() {},
    },
    64,
  );
  const errors = [];
  reader.onError((err) => errors.push(err));
  const messages = [];
  reader.listen((msg) => messages.push(msg));
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /hostile stream on/);
  assert.deepEqual(messages, []);
});

test("bounded transport: synchronous data and disposal during listen cannot leak listeners", () => {
  const listenerMap = new Map();
  const chunk = frame({ id: 1 });
  const readable = {
    on(event, fn) {
      const list = listenerMap.get(event) ?? [];
      list.push(fn);
      listenerMap.set(event, list);
      if (event === "data") {
        for (const listener of [...list]) listener(chunk);
      }
    },
    removeListener(event, fn) {
      listenerMap.set(event, (listenerMap.get(event) ?? []).filter((l) => l !== fn));
    },
    destroy(err) {
      this.destroyed = err;
    },
  };
  const reader = new BoundedStreamMessageReader(readable, 1024);
  const messages = [];
  reader.onError((err) => assert.fail(`unexpected error: ${err.message}`));
  reader.listen((msg) => {
    messages.push(msg);
    reader.dispose();
  });
  assert.deepEqual(messages, [{ id: 1 }]);
  for (const event of ["data", "end", "close", "error"]) {
    assert.equal((listenerMap.get(event) ?? []).length, 0, `${event} listener leaked`);
  }
});

test("bounded transport: header at exact maximum size is accepted and one byte over rejected", () => {
  const prefix = "Content-Length: 2\r\nX-Pad: ";
  const atLimitHeader =
    prefix + "a".repeat(MAX_LSP_MESSAGE_HEADER_BYTES - prefix.length);
  assert.equal(atLimitHeader.length, MAX_LSP_MESSAGE_HEADER_BYTES);
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream, 1024);
  const messages = [];
  reader.onError((err) => assert.fail(`unexpected error: ${err.message}`));
  reader.listen((msg) => messages.push(msg));
  stream.write(atLimitHeader + "\r\n\r\n{}");
  assert.deepEqual(messages, [{}]);

  const overStream = new PassThrough();
  overStream.on("error", () => {});
  const overReader = new BoundedStreamMessageReader(overStream, 1024);
  const errors = [];
  overReader.onError((err) => errors.push(err));
  overReader.listen(() => assert.fail("oversized header must not emit a message"));
  overStream.write("b" + atLimitHeader + "\r\n\r\n{}");
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /header exceeds/);
});

test("bounded transport: oversized frame sharing a chunk with its body is rejected before buffering", () => {
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream, 64);
  const errors = [];
  const messages = [];
  reader.onError((err) => errors.push(err));
  reader.listen((msg) => messages.push(msg));
  const body = "x".repeat(65);
  stream.write(`Content-Length: ${body.length}\r\n\r\n${body}`);
  assert.deepEqual(messages, [], "oversized body must never be parsed/delivered");
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /exceeds/);
});

test("bounded transport: header split across chunks at exact cap boundary is accepted", () => {
  const prefix = "Content-Length: 2\r\nX-Pad: ";
  const header = prefix + "a".repeat(MAX_LSP_MESSAGE_HEADER_BYTES - prefix.length);
  assert.equal(header.length, MAX_LSP_MESSAGE_HEADER_BYTES);
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream, 1024);
  const errors = [];
  const messages = [];
  reader.onError((err) => errors.push(err));
  reader.listen((msg) => messages.push(msg));
  // Deliver the header one byte at a time, then the separator and body.
  for (let i = 0; i < header.length; i += 1) stream.write(header[i]);
  assert.equal(errors.length, 0, "accumulated header at the exact cap must not fail early");
  assert.deepEqual(messages, []);
  stream.write("\r\n\r\n{}");
  assert.equal(errors.length, 0);
  assert.deepEqual(messages, [{}]);
  reader.dispose();
});

test("bounded transport: max-size header with separator split byte-by-byte is accepted", () => {
  const prefix = "Content-Length: 2\r\nX-Pad: ";
  const header = prefix + "a".repeat(MAX_LSP_MESSAGE_HEADER_BYTES - prefix.length);
  assert.equal(header.length, MAX_LSP_MESSAGE_HEADER_BYTES);
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream, 1024);
  const errors = [];
  const messages = [];
  reader.onError((err) => errors.push(err));
  reader.listen((msg) => messages.push(msg));
  // Deliver both header and CRLFCRLF separator one byte at a time. The 4-byte
  // separator begins exactly at the header cap and must not trip the limit.
  const full = Buffer.from(`${header}\r\n\r\n{}`, "ascii");
  for (const byte of full) stream.write(Buffer.from([byte]));
  assert.equal(errors.length, 0);
  assert.deepEqual(messages, [{}]);
  reader.dispose();
});

test("bounded transport: over-cap header with partial separator split byte-by-byte fails closed", () => {
  const prefix = "Content-Length: 2\r\nX-Pad: ";
  const header = prefix + "a".repeat(MAX_LSP_MESSAGE_HEADER_BYTES - prefix.length + 1);
  assert.equal(header.length, MAX_LSP_MESSAGE_HEADER_BYTES + 1);
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream, 1024);
  const errors = [];
  const messages = [];
  reader.onError((err) => errors.push(err));
  reader.listen((msg) => messages.push(msg));
  const full = Buffer.from(`${header}\r\n\r\n{}`, "ascii");
  for (const byte of full) {
    stream.write(Buffer.from([byte]));
    if (errors.length > 0) break;
  }
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /header exceeds/);
  assert.deepEqual(messages, []);
});

test("bounded transport: valid frame followed by oversized frame in one chunk delivers only the first", () => {
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream, 64);
  const errors = [];
  const messages = [];
  reader.onError((err) => errors.push(err));
  reader.listen((msg) => messages.push(msg));
  const oversized = "y".repeat(65);
  stream.write(Buffer.concat([frame({ id: 1 }), Buffer.from(`Content-Length: ${oversized.length}\r\n\r\n${oversized}`)]));
  assert.deepEqual(messages, [{ id: 1 }]);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /exceeds/);
  assert.deepEqual(messages, [{ id: 1 }], "oversized trailing frame must never be delivered");
});

test("bounded transport: malformed Content-Length variants fail closed before parsing", () => {
  for (const header of [
    "Content-Length: +2\r\n\r\n{}",
    "Content-Length: 0x10\r\n\r\n{}",
    "Content-Length: 1e3\r\n\r\n{}",
    "Content-Length: 2\r\nContent-Length: 3\r\n\r\n{}",
  ]) {
    const stream = new PassThrough();
    stream.on("error", () => {});
    const reader = new BoundedStreamMessageReader(stream, 1024);
    const errors = [];
    reader.onError((err) => errors.push(err));
    reader.listen(() => assert.fail(`malformed header must not emit a message: ${header}`));
    stream.write(header);
    assert.equal(errors.length, 1, `expected rejection for ${header.split("\r\n")[0]}`);
    assert.match(errors[0].message, /Content-Length/);
  }
});

test("bounded transport: exact-size body split byte-by-byte is accepted", () => {
  const payload = { jsonrpc: "2.0", id: 7, result: [{ newText: "x".repeat(32) }] };
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const full = Buffer.concat([
    Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"),
    body,
  ]);
  const stream = new PassThrough();
  const reader = new BoundedStreamMessageReader(stream, body.length);
  const messages = [];
  reader.onError((err) => assert.fail(`unexpected error: ${err.message}`));
  reader.listen((msg) => messages.push(msg));
  for (const byte of full) stream.write(Buffer.from([byte]));
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0], payload);
  reader.dispose();
});

test("bounded transport: near-cap body split into many tiny chunks is accepted with bounded buffering", () => {
  const payload = { jsonrpc: "2.0", id: 9, result: "z".repeat(4096) };
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const full = Buffer.concat([
    Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"),
    body,
  ]);
  const stream = new PassThrough();
  const reader = new BoundedStreamMessageReader(stream, body.length);
  const messages = [];
  reader.onError((err) => assert.fail(`unexpected error: ${err.message}`));
  reader.listen((msg) => messages.push(msg));
  // One-byte chunks produce thousands of stream writes; the reader must keep a
  // single bounded frame buffer rather than retaining per-chunk objects.
  for (const byte of full) stream.write(Buffer.from([byte]));
  assert.equal(messages.length, 1);
  assert.equal(messages[0].result.length, 4096);
  reader.dispose();
});

test("bounded transport: repeated listen calls do not duplicate stream listeners or messages", () => {
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream, 1024);
  const messages = [];
  reader.onError((err) => assert.fail(`unexpected transport error: ${err.message}`));
  reader.listen((msg) => messages.push(msg));
  reader.listen((msg) => messages.push({ duplicate: msg }));
  assert.equal(stream.listenerCount("data"), 1, "listen must attach only one data listener");
  stream.write(frame({ id: 1 }));
  assert.deepEqual(messages, [{ id: 1 }]);
  reader.dispose();
  assert.equal(stream.listenerCount("data"), 0);
});

test("bounded transport: multi-byte UTF-8 body uses byte Content-Length and rejects char-count under-declaration", () => {
  const payload = { id: 1, result: "😀α" };
  const bodyBytes = Buffer.from(JSON.stringify(payload), "utf8");
  const stream = new PassThrough();
  const reader = new BoundedStreamMessageReader(stream, 1024);
  const messages = [];
  reader.onError((err) => assert.fail(`unexpected error: ${err.message}`));
  reader.listen((msg) => messages.push(msg));
  stream.write(Buffer.concat([
    Buffer.from(`Content-Length: ${bodyBytes.length}\r\n\r\n`, "ascii"),
    bodyBytes,
  ]));
  assert.deepEqual(messages, [payload]);
  reader.dispose();
  // Declaring UTF-16 code-unit/char count instead of byte length truncates the
  // body and must fail closed on invalid JSON rather than deliver corrupt data.
  const badStream = new PassThrough();
  badStream.on("error", () => {});
  const badReader = new BoundedStreamMessageReader(badStream, 1024);
  const badErrors = [];
  const badMessages = [];
  badReader.onError((err) => badErrors.push(err));
  badReader.listen((msg) => badMessages.push(msg));
  const textLength = JSON.stringify(payload).length;
  assert.ok(textLength < bodyBytes.length);
  badStream.write(Buffer.concat([
    Buffer.from(`Content-Length: ${textLength}\r\n\r\n`, "ascii"),
    bodyBytes,
  ]));
  assert.deepEqual(badMessages, []);
  assert.equal(badErrors.length, 1);
});

test("bounded transport: tiny chunks cannot grow header beyond cap", () => {
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream, 64);
  const errors = [];
  reader.onError((err) => errors.push(err));
  reader.listen(() => assert.fail("oversized header must never emit a message"));
  // No separator: each byte accumulates in the header buffer until the cap trips.
  for (let i = 0; i < MAX_LSP_MESSAGE_HEADER_BYTES + 16; i += 1) {
    stream.write(Buffer.from("a", "ascii"));
    if (errors.length > 0) break;
  }
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /header exceeds/);
});

test("bounded transport: delivers in-cap frames then rejects an oversized frame before buffering its body", () => {
  const stream = new PassThrough();
  let destroyed = false;
  stream.on("error", () => { destroyed = true; });
  const originalDestroy = stream.destroy.bind(stream);
  stream.destroy = (err) => { destroyed = true; return originalDestroy(err); };

  const reader = new BoundedStreamMessageReader(stream, 64);
  const errors = [];
  const messages = [];
  reader.onError((err) => errors.push(err));
  reader.listen((msg) => messages.push(msg));

  const small = frame({ jsonrpc: "2.0", id: 1, result: [] });
  const oversized = Buffer.concat([
    Buffer.from("Content-Length: 999999\r\n\r\n", "ascii"),
    Buffer.from('{"jsonrpc":"2.0","id":2,"result":"'),
  ]);
  stream.write(Buffer.concat([small, oversized]));

  assert.deepEqual(messages, [{ jsonrpc: "2.0", id: 1, result: [] }]);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /exceeds/);
  assert.equal(destroyed, true);
});

test("bounded transport: break in header separator detection still rejects oversized header block", () => {
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream, 64);
  const errors = [];
  reader.onError((err) => errors.push(err));
  reader.listen(() => assert.fail("no frame should be delivered"));
  // Header exactly at the cap followed by CRLFCRLF and a valid body is fine,
  // while one extra header byte must fail before parsing the body.
  const prefix = "Content-Length: 2\r\nX-Pad: ";
  const atCap = prefix + "a".repeat(MAX_LSP_MESSAGE_HEADER_BYTES - prefix.length);
  const okStream = new PassThrough();
  okStream.on("error", () => {});
  const okReader = new BoundedStreamMessageReader(okStream, 64);
  const messages = [];
  okReader.onError((err) => assert.fail(`unexpected error: ${err.message}`));
  okReader.listen((msg) => messages.push(msg));
  okStream.write(atCap + "\r\n\r\n{}");
  assert.deepEqual(messages, [{}]);

  stream.write(prefix + "a".repeat(MAX_LSP_MESSAGE_HEADER_BYTES - prefix.length + 1) + "\r\n\r\n{}");
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /header exceeds/);
});

test("bounded transport: rejects a frame whose declared size exceeds the cap even within maxBytes payload", () => {
  const stream = new PassThrough();
  stream.on("error", () => {});
  const reader = new BoundedStreamMessageReader(stream, 32);
  const errors = [];
  const messages = [];
  reader.onError((err) => errors.push(err));
  reader.listen((msg) => messages.push(msg));

  // Declared Content-Length is 33 (one byte over cap) while the physical
  // payload is only a small malformed JSON body: the header cap must reject
  // before any body bytes are accumulated or parsed.
  stream.write("Content-Length: 33\r\n\r\n{}");
  assert.deepEqual(messages, []);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /exceeds 32 bytes/);
});
