import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { register } from "node:module";
import { spawn } from "node:child_process";

register("./mock-vscode-loader.mjs", import.meta.url);

const vscode = await import("vscode-mock");
const ext = await import("../src/extension.ts");
const {
  BoundedStreamMessageReader,
  MAX_DOCUMENT_LINE_LENGTH,
  MAX_DOCUMENT_LINES,
  MAX_DOCUMENT_TOTAL_CHARS,
  ServerLifecycle,
  harvestDocumentLines,
  readMachineScopedConfigValue,
  validateLspTextEdits,
} = await import("../src/logic.ts");

const BASE_CONFIG = {
  "server.path": "rb",
  "server.args": ["lsp"],
  "startTimeoutMs": 200,
  "stopTimeoutMs": 60,
  "formatOnSave": true,
  "formatTimeoutMs": 100,
};

function reset() {
  vscode.__reset();
  ext.__resetForTests();
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  return predicate();
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function spawnSigtermIgnoringTree() {
  const script = `
    const { spawn } = require("node:child_process");
    const grand = spawn(
      process.execPath,
      ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
      { stdio: "ignore" },
    );
    process.on("SIGTERM", () => {});
    process.on("SIGINT", () => {});
    if (typeof process.send === "function") {
      process.send({ pid: process.pid, grandPid: grand.pid });
    }
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ["-e", script], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore", "ipc"],
  });
  child.stdout?.resume();
  assert.ok(Number.isSafeInteger(child.pid) && child.pid > 1, "real child pid must be available");
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for process tree ready")), 5000);
    child.once("message", (message) => {
      clearTimeout(timer);
      resolve(message);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`child exited before ready: ${code} ${signal}`));
    });
  });
  return { child, ready };
}

function killTreeBestEffort(child, grandPid) {
  if (Number.isSafeInteger(child?.pid) && child.pid > 1) {
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
    try { process.kill(child.pid, "SIGKILL"); } catch {}
  }
  if (Number.isSafeInteger(grandPid) && grandPid > 1) {
    try { process.kill(grandPid, "SIGKILL"); } catch {}
  }
}

async function withMutedConsoleError(run) {
  const original = console.error;
  const messages = [];
  console.error = (...args) => {
    messages.push(args.map(String).join(" "));
  };
  try {
    return { result: await run(), messages };
  } finally {
    console.error = original;
  }
}

test("machine-scope config: self-mutating get() array proxy cannot append argv mid-comparison", () => {
  const backing = ["lsp"];
  let mutated = false;
  const hostileValue = new Proxy(backing, {
    get(target, prop, receiver) {
      if (prop === "0" && !mutated) {
        mutated = true;
        target.push("--workspace-injected");
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const config = {
    get(key, fallback) {
      return key === "server.args" ? hostileValue : fallback;
    },
    inspect(key) {
      return { key, globalValue: ["lsp"], defaultValue: ["lsp"] };
    },
  };

  assert.throws(
    () => readMachineScopedConfigValue(config, "server.args", ["lsp"]),
    /must be configured in machine scope only/,
  );
  assert.equal(mutated, true, "index getter must have mutated the array during comparison");
  assert.deepEqual(backing, ["lsp", "--workspace-injected"]);

  // Sanity: an honest machine-scoped array still passes unchanged.
  const cleanArgs = ["lsp"];
  const cleanConfig = {
    get: () => cleanArgs,
    inspect: (key) => ({ key, globalValue: ["lsp"], defaultValue: ["lsp"] }),
  };
  assert.equal(readMachineScopedConfigValue(cleanConfig, "server.args", ["lsp"]), cleanArgs);
});

test(
  "restart bounded stop: hanging client.stop() on a running server times out by stopTimeoutMs and force-kills ignoring child",
  async () => {
    reset();
    vscode.__setConfig({ ...BASE_CONFIG, stopTimeoutMs: 60 });

    const firstEmitter = new EventEmitter();
    const first = {
      exitCode: null,
      signalCode: null,
      kill(signal = "SIGTERM") {
        if (signal === "SIGKILL") {
          this.signalCode = "SIGKILL";
          queueMicrotask(() => {
            firstEmitter.emit("exit", null, "SIGKILL");
            firstEmitter.emit("close", null, "SIGKILL");
          });
        }
        // SIGTERM is deliberately ignored and never exits.
        return true;
      },
      on: (ev, cb) => firstEmitter.on(ev, cb),
      once: (ev, cb) => firstEmitter.once(ev, cb),
      removeListener: (ev, cb) => firstEmitter.removeListener(ev, cb),
    };
    const secondEmitter = new EventEmitter();
    const second = {
      exitCode: null,
      signalCode: null,
      kill(signal = "SIGTERM") {
        this.signalCode = signal;
        this.exitCode = signal === "SIGKILL" ? null : 0;
        queueMicrotask(() => {
          secondEmitter.emit("exit", this.exitCode, this.signalCode);
          secondEmitter.emit("close", this.exitCode, this.signalCode);
        });
        return true;
      },
      on: (ev, cb) => secondEmitter.on(ev, cb),
      once: (ev, cb) => secondEmitter.once(ev, cb),
      removeListener: (ev, cb) => secondEmitter.removeListener(ev, cb),
    };

    try {
      vscode.__setClientBehavior({
        withServerProcess: true,
        externalServerProcess: [first, second],
        hangStop: true,
      });
      await ext.activate(vscode.__makeContext());
      const firstClient = vscode.__state().createdClients[0];
      assert.deepEqual(ext.__lifecycleSnapshotForTests(), { state: "running", generation: 1, exits: 0 });

      const { result: elapsed } = await withMutedConsoleError(async () => {
        const started = Date.now();
        await vscode.__runCommand("redblue.restartServer");
        return Date.now() - started;
      });

      assert.ok(elapsed >= 40, `restart must respect the configured stop timeout before force-kill (took ${elapsed}ms)`);
      assert.ok(elapsed < 2000, `restart must not hang on an unresponsive client.stop() (took ${elapsed}ms)`);
      assert.equal(firstClient.stopCount, 1, "stop must be attempted once on the first server");
      assert.deepEqual(first.signals ?? [], ["SIGTERM", "SIGKILL"], "ignored SIGTERM must escalate to SIGKILL");
      assert.equal(first.signalCode, "SIGKILL");
      assert.equal(vscode.__state().sigkillCount, 1);

      assert.equal(vscode.__state().createdClients.length, 2, "restart must create a replacement client");
      const secondClient = vscode.__state().createdClients[1];
      assert.equal(secondClient.startCount, 1);
      assert.deepEqual(ext.__lifecycleSnapshotForTests(), { state: "running", generation: 2, exits: 1 });
      assert.equal(second.exitCode, null);
      assert.equal(second.signalCode, null);

      // Replacement server is fully functional: formatting works after restart.
      secondClient.nextFormatResult = [
        { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "OK" },
      ];
      const save = vscode.__makeSaveEvent(
        vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hi"] }),
      );
      vscode.__fireWillSave(save);
      assert.ok(save.waitUntilPromise, "save must request formatting from the replacement server");
      const edits = await save.waitUntilPromise;
      assert.equal(edits.length, 1);
      assert.equal(edits[0].newText, "OK");

      await ext.deactivate();
      assert.deepEqual(second.signals ?? [], ["SIGTERM"], "healthy replacement dies on SIGTERM without SIGKILL");
      assert.equal(vscode.__state().unhandledProcessErrors, 0);
    } finally {
      await ext.deactivate().catch(() => undefined);
      reset();
    }
  },
);

test(
  "restart/deactivate race: deactivate cancels an in-flight 10s hung stop, prevents respawn, and SIGKILLs real ignoring process tree",
  { skip: process.platform === "win32" ? "POSIX process groups" : false },
  async () => {
    reset();
    const tree = spawnSigtermIgnoringTree();
    const meta = await tree.ready;
    let grandPid = meta.grandPid;
    try {
      assert.ok(isProcessAlive(meta.pid), "real child must be alive before activation");
      assert.ok(isProcessAlive(grandPid), "real grandchild must be alive before activation");

      vscode.__setConfig({
        ...BASE_CONFIG,
        // Without cancellation, restart's stopServer would block for 10 seconds.
        stopTimeoutMs: 10000,
      });
      vscode.__setClientBehavior({
        withServerProcess: true,
        externalServerProcess: () => tree.child,
        hangStop: true,
      });

      await ext.activate(vscode.__makeContext());
      const client = vscode.__state().createdClients[0];
      assert.equal(client.startCount, 1);
      assert.deepEqual(ext.__lifecycleSnapshotForTests(), { state: "running", generation: 1, exits: 0 });

      const { messages } = await withMutedConsoleError(async () => {
        const restartPromise = vscode.__runCommand("redblue.restartServer");
        assert.equal(await waitFor(() => client.stopCount === 1, 2000), true, "restart must reach client.stop()");
        // Let stopServer register its 10s timeout and begin awaiting boundedStop.
        await wait(20);

        const started = Date.now();
        await ext.deactivate();
        await restartPromise;
        const elapsed = Date.now() - started;
        assert.ok(
          elapsed < 2000,
          `deactivate must cancel the in-flight hung stop rather than wait 10s (took ${elapsed}ms)`,
        );
      });

      assert.equal(vscode.__state().createdClients.length, 1, "restart must never spawn a replacement after deactivate");
      assert.equal(client.startCount, 1, "replacement start must not run after disposal");
      assert.equal(client.stopCount, 1, "stop must not be re-invoked on an already-finalized server");
      assert.equal(ext.__lifecycleSnapshotForTests().state, "stopped");
      assert.ok(
        messages.some((line) => line.includes("server restart failed")),
        "aborted post-disposal restart start must surface a handled error, not an unhandled rejection",
      );
      assert.ok(tree.child.signals.includes("SIGTERM"), "SIGTERM must be attempted on the child handle");
      assert.ok(tree.child.signals.includes("SIGKILL"), "SIGTERM-ignoring real child must be SIGKILLed");
      assert.equal(
        await waitFor(() => !isProcessAlive(meta.pid) && !isProcessAlive(grandPid), 3000),
        true,
        "both the real child and its grandchild in its process group must be dead",
      );
    } finally {
      await ext.deactivate().catch(() => undefined);
      killTreeBestEffort(tree.child, grandPid);
      try {
        if (tree.child.connected) tree.child.disconnect();
      } catch {
        // IPC channel already closed by child exit.
      }
      reset();
    }
  },
);

test("terminateProcessTree: child handle with only `on` (no `once`) still observes exit and avoids blind SIGKILL", async () => {
  reset();
  vscode.__setConfig({ ...BASE_CONFIG });

  const emitter = new EventEmitter();
  const handle = {
    exitCode: null,
    signalCode: null,
    kill() {
      // Emit exit asynchronously in a microtask WITHOUT mutating exitCode/signalCode,
      // so only a working exit event listener (not state polling) can cancel SIGKILL.
      queueMicrotask(() => {
        emitter.emit("exit", 0, null);
        emitter.emit("close", 0);
      });
      return true;
    },
    on: (ev, cb) => emitter.on(ev, cb),
    once: (ev, cb) => emitter.once(ev, cb),
    removeListener: (ev, cb) => emitter.removeListener(ev, cb),
  };

  try {
    vscode.__setClientBehavior({
      withServerProcess: true,
      externalServerProcess: handle,
      hangStop: true,
    });
    await ext.activate(vscode.__makeContext());
    assert.equal(ext.__lifecycleSnapshotForTests().state, "running");

    // Simulate a minimal teardown-time host handle that lacks `once` and relies on `on`.
    delete handle.once;
    assert.equal(handle.once, undefined);

    await ext.deactivate();
    assert.deepEqual(handle.signals ?? [], ["SIGTERM"], "exit observed via `on` hook must cancel SIGKILL escalation");
    assert.equal(emitter.listenerCount("exit"), 0, "teardown must detach temporary exit hooks");
    assert.equal(emitter.listenerCount("close"), 0, "teardown must detach temporary close hooks");
    assert.equal(emitter.listenerCount("error"), 0, "teardown must detach temporary error hooks");
    assert.equal(vscode.__state().unhandledProcessErrors, 0);
  } finally {
    await ext.deactivate().catch(() => undefined);
    reset();
  }
});

test("terminateProcessTree: throwing `once` for exit/close falls back per event to `on` and cancels SIGKILL", async () => {
  reset();
  vscode.__setConfig({ ...BASE_CONFIG });

  const emitter = new EventEmitter();
  const handle = {
    exitCode: null,
    signalCode: null,
    kill() {
      queueMicrotask(() => {
        emitter.emit("exit", 0, null);
        emitter.emit("close", 0);
      });
      return true;
    },
    on: (ev, cb) => emitter.on(ev, cb),
    once: (ev, cb) => emitter.once(ev, cb),
    removeListener: (ev, cb) => emitter.removeListener(ev, cb),
  };

  try {
    vscode.__setClientBehavior({
      withServerProcess: true,
      externalServerProcess: handle,
      hangStop: true,
    });
    await ext.activate(vscode.__makeContext());
    assert.equal(ext.__lifecycleSnapshotForTests().state, "running");

    handle.once = (event, cb) => {
      if (event === "exit" || event === "close") throw new Error("once unsupported at teardown");
      return emitter.once(event, cb);
    };

    await ext.deactivate();
    assert.deepEqual(handle.signals ?? [], ["SIGTERM"], "on() fallback must observe exit and prevent blind SIGKILL");
    assert.equal(emitter.listenerCount("exit"), 0, "fallback `on` hooks must be removed by cleanup");
    assert.equal(emitter.listenerCount("close"), 0, "fallback close hooks must be removed by cleanup");
    assert.equal(emitter.listenerCount("error"), 0);
    assert.equal(vscode.__state().unhandledProcessErrors, 0);
  } finally {
    await ext.deactivate().catch(() => undefined);
    reset();
  }
});

test("startup TOCTOU: child exiting silently during the serverReady transition is caught by post-ready recheck", async () => {
  reset();
  vscode.__setConfig({ ...BASE_CONFIG });
  vscode.__setClientBehavior({ withServerProcess: true });

  const originalHandle = ServerLifecycle.prototype.handle;
  let injected = false;
  ServerLifecycle.prototype.handle = function (event) {
    const next = originalHandle.call(this, event);
    if (event === "serverReady" && !injected) {
      injected = true;
      // Exit happens synchronously right after the lifecycle enters "running",
      // without delivering an exit event to hooks; the post-ready observer
      // recheck in startServer must re-read process state and fail closed.
      const client = vscode.__state().createdClients[0];
      if (client?._serverProcess) client._serverProcess.exitCode = 17;
    }
    return next;
  };

  try {
    const { messages } = await withMutedConsoleError(() => ext.activate(vscode.__makeContext()));
    assert.equal(injected, true, "test must inject the exit during the serverReady transition");
    const snap = ext.__lifecycleSnapshotForTests();
    assert.equal(snap.state, "stopped", "server that died at serverReady must never remain marked running");
    assert.ok(snap.exits >= 1);
    assert.ok(
      messages.some((line) => line.includes("server start failed") && line.includes("exited during startup")),
      "startup must report the post-ready exit failure",
    );

    const client = vscode.__state().createdClients[0];
    assert.ok(client.disposeCount >= 1, "failed startup must dispose its client");

    // Formatting must be a no-op once startup failed closed.
    const save = vscode.__makeSaveEvent(
      vscode.__makeDocument({ languageId: "redblue", version: 1, lines: ["hello"] }),
    );
    vscode.__fireWillSave(save);
    assert.equal(save.waitUntilPromise, undefined, "no formatting request may be scheduled on a stopped server");
  } finally {
    ServerLifecycle.prototype.handle = originalHandle;
    await ext.deactivate().catch(() => undefined);
    reset();
  }
});

function makePassThroughLike() {
  const emitter = new EventEmitter();
  return {
    destroyed: false,
    on: (ev, cb) => { emitter.on(ev, cb); },
    removeListener: (ev, cb) => { emitter.removeListener(ev, cb); },
    destroy() { this.destroyed = true; },
    write(chunk) { emitter.emit("data", chunk); },
    listenerCount: (ev) => emitter.listenerCount(ev),
  };
}

test("BoundedStreamMessageReader: over-cap Content-Length fails on header alone before any body byte or JSON.parse", () => {
  const maxBytes = 128;
  const stream = makePassThroughLike();
  const reader = new BoundedStreamMessageReader(stream, maxBytes, "utf8");
  const messages = [];
  const errors = [];
  reader.onError((err) => errors.push(err));
  reader.listen((msg) => messages.push(msg));

  // Only the header is written: zero body bytes. Rejection proves the cap is
  // enforced pre-body and pre-deserialization rather than after buffering.
  stream.write("Content-Length: 129\r\n\r\n");
  assert.equal(errors.length, 1, "over-cap header must fail synchronously on receipt");
  assert.match(errors[0].message, /exceeds 128 bytes/);
  assert.equal(messages.length, 0, "oversized frame must never reach message consumers");
  assert.equal(stream.destroyed, true, "fatal frame-cap violation must tear down the transport stream");
  assert.equal(stream.listenerCount("data"), 0, "failed reader must detach its data listener");

  // Subsequent pipelined bytes after a fatal failure must never be parsed/delivered.
  stream.write("Content-Length: 2\r\n\r\n{}");
  assert.equal(messages.length, 0, "reader must stay failed-closed after a frame-cap violation");
  reader.dispose();
});

test("BoundedStreamMessageReader: exact cap boundary is accepted and pipelined with the next frame", () => {
  const maxBytes = 128;
  const stream = makePassThroughLike();
  const reader = new BoundedStreamMessageReader(stream, maxBytes, "utf-8");
  const messages = [];
  const errors = [];
  reader.onError((err) => errors.push(err));
  reader.listen((msg) => messages.push(msg));

  const body1 = `{"a":"${"x".repeat(120)}"}`;
  assert.equal(Buffer.byteLength(body1, "utf8"), maxBytes);
  const body2 = '{"b":1}';
  const combined = Buffer.concat([
    Buffer.from(`Content-Length: ${maxBytes}\r\nContent-Type: application/vscode-jsonrpc; charset="utf-8"\r\n\r\n${body1}`, "utf8"),
    Buffer.from(`content-length: ${Buffer.byteLength(body2)}\r\n\r\n${body2}`, "utf8"),
  ]);

  // Feed in odd byte-sized slices across header/body boundaries.
  for (let i = 0; i < combined.length; i += 7) {
    stream.write(combined.subarray(i, i + 7));
  }

  assert.deepEqual(errors, []);
  assert.equal(messages.length, 2);
  assert.equal(messages[0].a, "x".repeat(120));
  assert.deepEqual(messages[1], { b: 1 });
  reader.dispose();
  assert.equal(stream.listenerCount("data"), 0);
  assert.equal(stream.listenerCount("error"), 0);
});

test("BoundedStreamMessageReader: header smuggling and charset mismatches fail closed without delivering messages", () => {
  const badHeaders = [
    "Content-Length: 2\r\nContent-Length: 2\r\n", // duplicate (even identical) length
    "content-length: 2\r\nContent-Length: 2\r\n", // case-variant duplicate
    "Content-Length: 02\r\n", // leading zero
    "Content-Length: +2\r\n", // explicit plus sign
    "Content-Length: 2, 2\r\n", // comma-joined list smuggling
    "Content-Length: 0\r\n", // non-positive length
    "Content-Length: 2\r\nContent-Type: application/vscode-jsonrpc; charset=latin1\r\n",
    "Content-Length: 2\r\nContent-Type: application/vscode-jsonrpc; charset=utf-8; CHARSET=utf-8\r\n",
    " Content-Length: 2\r\n", // obs-fold leading space
  ];
  for (const header of badHeaders) {
    const stream = makePassThroughLike();
    const reader = new BoundedStreamMessageReader(stream, 1024);
    const messages = [];
    const errors = [];
    reader.onError((err) => errors.push(err));
    reader.listen((msg) => messages.push(msg));
    stream.write(`${header}\r\n{}`);
    assert.equal(errors.length, 1, `header must be rejected: ${JSON.stringify(header)}`);
    assert.equal(messages.length, 0, `no message may be delivered for: ${JSON.stringify(header)}`);
    assert.equal(stream.destroyed, true);
  }
});

test("harvestDocumentLines: total-char cap aborts lineAt walk immediately instead of scanning all lines", () => {
  let calls = 0;
  const fullLine = "x".repeat(MAX_DOCUMENT_LINE_LENGTH);
  const doc = {
    lineAt(index) {
      calls += 1;
      return { text: fullLine, index };
    },
  };
  const result = harvestDocumentLines(doc, MAX_DOCUMENT_LINES);
  assert.equal(result, undefined, "total-char cap must reject even when per-line and lineCount caps pass");
  const expectedCalls = Math.floor(MAX_DOCUMENT_TOTAL_CHARS / MAX_DOCUMENT_LINE_LENGTH) + 1;
  assert.equal(calls, expectedCalls, "harvest must stop calling lineAt on the exact line that crosses the total cap");
  assert.ok(expectedCalls < 20, "early termination must prevent scanning up to MAX_DOCUMENT_LINES lines");
});

test("validateLspTextEdits: mid-walk bounds array mutation rejects whole payload (all-or-nothing)", () => {
  const lineLengths = [5, 5];
  const textBacking = ["hello", "world"];
  let pushed = false;
  const lineTexts = new Proxy(textBacking, {
    get(target, prop, receiver) {
      if (prop === "0" && !pushed) {
        pushed = true;
        target.push("extra");
        lineLengths.push(5);
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const bounds = { lineCount: 2, lineLengths, lineTexts };
  const result = validateLspTextEdits(
    [
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: "H" },
      { range: { start: { line: 1, character: 0 }, end: { line: 1, character: 1 } }, newText: "W" },
    ],
    bounds,
  );
  assert.equal(pushed, true, "bounds getter must have mutated arrays during bounds snapshot");
  assert.equal(result.rejected, true, "mutating bounds lengths must fail closed");
  assert.deepEqual(result.edits, [], "must never partially apply edits from a hostile payload");
});
