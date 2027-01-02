import * as vscode from "vscode";
import { spawn as spawnChildProcess } from "node:child_process";
import { LanguageClient } from "vscode-languageclient/node";
import type { LanguageClientOptions, ServerOptions } from "vscode-languageclient/node";
import {
  DEFAULT_FORMAT_TIMEOUT_MS,
  DEFAULT_START_TIMEOUT_MS,
  DEFAULT_STOP_TIMEOUT_MS,
  MAX_CONCURRENT_FORMATTING_REQUESTS,
  MAX_DOCUMENT_LINES,
  MAX_DOCUMENT_LINE_LENGTH,
  MAX_DOCUMENT_TOTAL_CHARS,
  MAX_HARVESTED_DOCUMENT_LINES,
  MAX_HARVESTED_DOCUMENT_LINE_LENGTH,
  MAX_HARVESTED_DOCUMENT_TOTAL_CHARS,
  MAX_FORMAT_TIMEOUT_MS,
  MAX_LSP_RESPONSE_BYTES,
  MAX_SERVER_ARGS,
  MAX_START_TIMEOUT_MS,
  MAX_STOP_TIMEOUT_MS,
  PINNED_POSITION_ENCODING,
  SUPPORTED_LANGUAGES,
  CancelledError,
  ServerLifecycle,
  assertMachineScopedConfig,
  assertMachineScopedInspectionRecord,
  assertMachineScopedValueMatchesInspection,
  BoundedStreamMessageReader,
  canStartFormatting,
  harvestDocumentLines,
  decideFormatOnSave,
  isSupportedLanguage,
  isTrustedWorkspace,
  isWithinFormattingResponseLimit,
  normalizeTimeoutMs,
  readLegacyMachineScopedConfigValue,
  readMachineScopedConfigValue,
  validateDocumentBounds,
  validateLspTextEdits,
  validateServerConfig,
  validateServerPositionEncoding,
  withTimeout,
} from "./logic";

export {
  DEFAULT_FORMAT_TIMEOUT_MS,
  DEFAULT_START_TIMEOUT_MS,
  DEFAULT_STOP_TIMEOUT_MS,
  MAX_CONCURRENT_FORMATTING_REQUESTS,
  MAX_DOCUMENT_LINES,
  MAX_DOCUMENT_LINE_LENGTH,
  MAX_DOCUMENT_TOTAL_CHARS,
  MAX_HARVESTED_DOCUMENT_LINES,
  MAX_HARVESTED_DOCUMENT_LINE_LENGTH,
  MAX_HARVESTED_DOCUMENT_TOTAL_CHARS,
  MAX_FORMAT_TIMEOUT_MS,
  MAX_LSP_RESPONSE_BYTES,
  MAX_START_TIMEOUT_MS,
  MAX_STOP_TIMEOUT_MS,
  PINNED_POSITION_ENCODING,
  SUPPORTED_LANGUAGES,
  CancelledError,
  ServerLifecycle,
  TimeoutError,
  assertMachineScopedConfig,
  assertMachineScopedInspectionRecord,
  assertMachineScopedValueMatchesInspection,
  canStartFormatting,
  decideFormatOnSave,
  harvestDocumentLines,
  isSupportedLanguage,
  isTrustedWorkspace,
  isWithinFormattingResponseLimit,
  normalizeDocumentVersion,
  normalizeTimeoutMs,
  readMachineScopedConfigValue,
  validateDocumentBounds,
  validateLspTextEdits,
  validateServerConfig,
  validateServerPositionEncoding,
  withTimeout,
} from "./logic";
export {
  MAX_CONFIG_INSPECTION_KEYS,
  MAX_CONFIG_INSPECTION_PROTOTYPES,
  MAX_LSP_EDITS,
  MAX_LSP_MESSAGE_HEADER_BYTES,
  MAX_LSP_NEW_TEXT_CHARS,
  MAX_LSP_TOTAL_NEW_TEXT_CHARS,
  MAX_SERVER_ARGS,
  MAX_STRING_CHUNK_CHARS,
} from "./logic";
export type {
  ByteReadable,
  DocumentBounds,
  EditValidationResult,
  FormatDecision,
  MessageReaderDisposable,
  MessageReaderLike,
  LspPosition,
  LspTextEdit,
  PositionEncoding,
  ServerEvent,
  ServerSnapshot,
  ServerState,
  ValidatedServerConfig,
} from "./logic";
export { BoundedStreamMessageReader } from "./logic";

interface ActiveServer {
  client: LanguageClient;
  resources: vscode.Disposable[];
  finalized: boolean;
  /**
   * Cancellable operation hooks for in-flight start, stop, cleanup-stop, and
   * formatting requests. `cancelPending` (called on deactivate, dispose, stop,
   * and finalize) aborts every registered `withTimeout` immediately, so a
   * hanging `client.stop()` or `client.start()` never blocks shutdown on its
   * timer. Process teardown then escalates SIGTERM -> SIGKILL across the whole
   * process group (`terminateProcessTree`) under hard time caps.
   */
  pending: Set<() => void>;
  /** In-flight formatting request count (independent of `pending` cleanup). */
  activeFormatRequests: number;
  teardown?: Promise<void>;
  /** Last readable child handle/PID captured before hostile mutation. */
  processRef?: ServerProcessRef;
  /** Every distinct child handle observed for this server with its trusted PID. */
  processRefs: RememberedProcessRef[];
  fallbackPid?: number;
}

interface RememberedProcessRef {
  ref: ServerProcessRef;
  pid?: number;
}

let lifecycle: ServerLifecycle | undefined;
let activeServer: ActiveServer | undefined;
// Serializes start/stop/restart so concurrent calls cannot leak clients or
// overwrite the active server reference.
let operationQueue: Promise<void> = Promise.resolve();
// Track active child teardowns in a bounded set instead of an ever-growing
// `Promise.all` chain: repeated restarts must not retain every historical
// teardown promise (and its settled child handles) for the lifetime of the host.
const pendingTeardowns = new Set<Promise<void>>();
let extensionDisposed = false;
// Monotonic disposal epoch: an activate() that temporarily sets
// `extensionDisposed` while tearing down a prior server must never clear a
// disposal requested concurrently by deactivate() or subscription disposal.
let disposeEpoch = 0;
// UI disposables (save handler + restart command) owned by the current
// activation. A second activate() detaches these before registering replacements
// so duplicate handlers/commands never accumulate.
let activationHandlers: vscode.Disposable[] = [];
let activationTeardownDisposable: vscode.Disposable | undefined;
let activeActivationId = 0;
let activationSequence = 0;

/** Track a teardown until it settles, then drop its reference immediately. */
function trackTeardown(teardown: Promise<void>): void {
  let tracked: Promise<void>;
  tracked = teardown.then(
    () => {
      pendingTeardowns.delete(tracked);
    },
    () => {
      pendingTeardowns.delete(tracked);
    },
  );
  pendingTeardowns.add(tracked);
}

function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const result = operationQueue.then(operation, operation);
  operationQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function disposeResource(resource: vscode.Disposable): void {
  try {
    resource.dispose();
  } catch {
    // Ignore disposal errors; we are already tearing down.
  }
}

function disposeActivationHandlers(): void {
  const handlers = activationHandlers;
  activationHandlers = [];
  for (const handler of handlers) disposeResource(handler);
}

function cancelPending(server: ActiveServer): void {
  for (const cancel of Array.from(server.pending)) {
    try {
      cancel();
    } catch {
      // Cancellation is best-effort during teardown.
    }
  }
  server.pending.clear();
}

const PROCESS_KILL_ESCALATION_MS = 50;
// Absolute backstop for child teardown so no internal branch or delayed timer
// can leave deactivate/restart awaiting a child forever.
const PROCESS_TEARDOWN_HARD_CAP_MS = 5 * PROCESS_KILL_ESCALATION_MS;
// A group signal can race with child reaping (ESRCH on the leader's group) or
// with a grandchild being spawned; retry once on a short bounded timer so a
// surviving process group cannot outlive deactivate/restart.
const PROCESS_GROUP_RETRY_MS = 10;
const MAX_DISPOSE_STOP_WAIT_MS = 1000;
const MAX_TRANSPORT_PROTOTYPE_DEPTH = 16;
const MAX_REMEMBERED_PROCESS_REFS = 8;
const WINDOWS_TREE_KILL_TIMEOUT_MS = 200;
const WINDOWS_TREE_HARD_CAP_MS = 1000;

function buildWindowsTaskkillArgs(pid: number, force: boolean): string[] {
  return ["/PID", String(pid), "/T", ...(force ? ["/F"] : [])];
}

/** Test-only inspection of the bounded Windows process-tree termination argv. */
export function __windowsTaskkillArgsForTests(pid: number, force: boolean): string[] {
  return buildWindowsTaskkillArgs(pid, force);
}

function runWindowsTaskkill(
  pid: number,
  force: boolean,
  timeoutMs: number,
  done: (ok: boolean) => void,
): void {
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finish = (ok: boolean): void => {
    if (finished) return;
    finished = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    done(ok);
  };
  let child: ReturnType<typeof spawnChildProcess>;
  try {
    child = spawnChildProcess("taskkill", buildWindowsTaskkillArgs(pid, force), {
      windowsHide: true,
      stdio: "ignore",
      shell: false,
    });
  } catch {
    finish(false);
    return;
  }
  timer = setTimeout(() => {
    try {
      child.kill();
    } catch {
      // Best-effort cancellation of a hung taskkill invocation.
    }
    finish(false);
  }, Math.max(1, Math.floor(timeoutMs)));
  child.once("error", () => finish(false));
  child.once("exit", (code) => finish(code === 0));
}

/**
 * Bounded Windows tree termination using `taskkill /T` (graceful attempt then
 * forced `/F`). taskkill is spawned while the direct child is still alive so
 * descendant processes are enumerated and terminated along with it.
 */
function terminateWindowsProcessTree(pid: number | undefined, done: () => void): void {
  if (!isSafeChildPid(pid)) {
    done();
    return;
  }
  runWindowsTaskkill(pid, false, WINDOWS_TREE_KILL_TIMEOUT_MS, () => {
    runWindowsTaskkill(pid, true, WINDOWS_TREE_KILL_TIMEOUT_MS, (ok) => {
      if (!ok) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Process tree may already have exited.
        }
      }
      done();
    });
  });
}

function terminateWindowsProcessTreeForRef(ref: ServerProcessRef, pid: number | undefined): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(hardCapTimer);
      resolve();
    };
    const invokeChildKill = (signal: "SIGTERM" | "SIGKILL"): void => {
      try {
        const kill = ref.kill;
        if (typeof kill === "function") Reflect.apply(kill as (...args: unknown[]) => unknown, ref, [signal]);
      } catch {
        // Best-effort direct child signalling.
      }
    };
    const hardCapTimer = setTimeout(() => {
      invokeChildKill("SIGKILL");
      if (isSafeChildPid(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      finish();
    }, WINDOWS_TREE_HARD_CAP_MS);
    if (!isSafeChildPid(pid)) {
      invokeChildKill("SIGTERM");
      invokeChildKill("SIGKILL");
      finish();
      return;
    }
    // Forcefully terminate the whole tree while the parent PID is still alive
    // so taskkill can enumerate descendants, then signal the direct child handle
    // as a bounded fallback. Never let a graceful taskkill kill the parent first
    // and orphan descendants before /F runs.
    runWindowsTaskkill(pid, true, WINDOWS_TREE_KILL_TIMEOUT_MS, (ok) => {
      if (settled) return;
      invokeChildKill("SIGTERM");
      invokeChildKill("SIGKILL");
      if (!ok && isSafeChildPid(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      finish();
    });
  });
}

interface ServerProcessRef {
  pid?: number;
  exitCode?: number | null;
  signalCode?: string | null;
  killed?: boolean;
  kill?: (signal?: string) => unknown;
  on?: (event: string, cb: () => void) => unknown;
  once?: (event: string, cb: () => void) => void;
  removeListener?: (event: string, cb: () => void) => unknown;
}

function isProcessExited(ref: ServerProcessRef): boolean {
  return readProcessExitState(ref).exited;
}

function readProcessExitState(ref: ServerProcessRef): { exited: boolean; unreadable: boolean } {
  try {
    // Snapshot each field exactly once: a hostile getter that alternates values
    // between the null and undefined checks must not make an exited child look
    // alive (TOCTOU inside a single state read).
    const exitCode = ref.exitCode;
    const signalCode = ref.signalCode;
    return {
      exited:
        (exitCode !== null && exitCode !== undefined) ||
        (signalCode !== null && signalCode !== undefined),
      unreadable: false,
    };
  } catch {
    // Fail closed for observation: unreadable state cannot prove the child is alive.
    return { exited: false, unreadable: true };
  }
}

function isSafeChildPid(pid: unknown): pid is number {
  return (
    typeof pid === "number" &&
    Number.isSafeInteger(pid) &&
    pid > 1 &&
    pid !== process.pid &&
    pid !== process.ppid
  );
}

/**
 * Read a child PID once, tolerating hostile/unreadable getters. A PID captured
 * before disposal can still be used for process-group cleanup if the client
 * clears or poisons `_serverProcess.pid` while being torn down.
 */
function resolveChildPid(ref: ServerProcessRef | undefined, fallbackPid?: number): number | undefined {
  let pid: unknown;
  try {
    pid = ref?.pid;
  } catch {
    pid = undefined;
  }
  if (isSafeChildPid(pid)) return pid;
  return isSafeChildPid(fallbackPid) ? fallbackPid : undefined;
}

function snapshotProcessPid(ref: ServerProcessRef | undefined): number | undefined {
  return resolveChildPid(ref);
}

function signalProcessGroup(
  pid: number | undefined,
  signal: "SIGTERM" | "SIGKILL",
): boolean {
  try {
    if (
      process.platform !== "win32" &&
      pid !== undefined &&
      typeof process.kill === "function"
    ) {
      process.kill(-pid, signal);
      return true;
    }
  } catch {
    // The child may not have its own process group (ESRCH/EPERM).
  }
  return false;
}

/** Best-effort direct signal to a snapshotted child PID, isolated from host mutation. */
function signalSingleProcess(
  pid: number | undefined,
  signal: "SIGTERM" | "SIGKILL",
): boolean {
  try {
    if (pid !== undefined && typeof process.kill === "function") {
      process.kill(pid, signal);
      return true;
    }
  } catch {
    // Process may already have exited or the host rejected the signal.
  }
  return false;
}

/**
 * Force-kill the child's process group, retrying once on a short bounded timer
 * when the first signal fails so a grandchild cannot outlive teardown.
 * Resolution is always bounded by PROCESS_GROUP_RETRY_MS.
 */
function finishGroupCleanup(pid: number | undefined, done: () => void): void {
  if (pid === undefined) {
    done();
    return;
  }
  if (process.platform === "win32") {
    terminateWindowsProcessTree(pid, done);
    return;
  }
  if (signalProcessGroup(pid, "SIGKILL")) {
    done();
    return;
  }
  setTimeout(() => {
    signalProcessGroup(pid, "SIGKILL");
    done();
  }, PROCESS_GROUP_RETRY_MS);
}

function sendProcessSignal(
  ref: ServerProcessRef,
  signal: "SIGTERM" | "SIGKILL",
  pid: number | undefined,
  shouldStop?: () => boolean,
): void {
  let childSignaled = false;
  try {
    // Snapshot the method once so a hostile getter cannot return a callable on
    // the typeof probe and then throw (or swap it) on the actual invocation.
    const kill = ref.kill;
    if (typeof kill === "function") {
      // ChildProcess.kill returns false when the signal could not be sent.
      // Invoke via Reflect.apply: a hostile `call` own-property on the
      // function must not fake success and bypass process-group escalation.
      const killResult = Reflect.apply(kill as (...args: unknown[]) => unknown, ref, [signal]);
      // Only an explicit boolean `true` proves synchronous signal delivery.
      // A non-boolean/undefined return (or a pending thenable) does not prove
      // the child was signalled, so the process-group / direct-PID fallback
      // below must still run; otherwise a child without its own process group
      // can ignore SIGTERM and survive teardown.
      childSignaled = killResult === true;
      // An async/hostile kill() may return a rejecting thenable. Attach a
      // rejection handler so teardown escalation continues without surfacing
      // an unhandled rejection that could crash the extension host.
      if (
        killResult !== null &&
        (typeof killResult === "object" || typeof killResult === "function")
      ) {
        try {
          if (typeof (killResult as { then?: unknown }).then === "function") {
            Promise.resolve(killResult as PromiseLike<unknown>).catch(() => {
              // Async signal failure is handled by escalation/group fallback.
            });
          }
        } catch {
          // A throwing then getter cannot prove signal delivery succeeded.
        }
      }
    }
  } catch {
    // A hostile/throwing kill() must not stop escalation or PID fallback.
  }
  // A child that exits synchronously while handling kill() may already have
  // been finalized (including SIGKILL cleanup of its process group). Never
  // deliver a stale follow-up group signal to an exited process.
  if (shouldStop?.()) return;
  try {
    if (pid !== undefined && typeof process.kill === "function") {
      // Best-effort process-tree cleanup: when the child owns a process group,
      // signal the whole group so grandchildren cannot outlive the server.
      // Use the pre-snapshotted PID so a mutating `pid` getter cannot redirect
      // group signals at an unrelated process during teardown.
      if (process.platform !== "win32") {
        if (signalProcessGroup(pid, signal)) childSignaled = true;
      }
      // If kill() was absent or failed, signal the child PID directly.
      if (!childSignaled) signalSingleProcess(pid, signal);
    }
  } catch {
    // Best-effort signal delivery.
  }
}

/**
 * Terminate the child process and its process group. Escalates SIGTERM to
 * SIGKILL when the child ignores SIGTERM, and resolves when the child is
 * observed exited (or after a short post-SIGKILL bound) so callers such as
 * deactivate/restart do not return while a hostile server is still alive.
 */
function terminateProcessTree(
  ref: ServerProcessRef | undefined,
  fallbackPid?: number,
): Promise<void> {
  if (!ref) {
    // Defense in depth: even without a readable child handle, a previously
    // snapshotted PID must not leave a detached process group/tree alive.
    const safeFallbackPid = isSafeChildPid(fallbackPid) ? fallbackPid : undefined;
    if (safeFallbackPid !== undefined) {
      if (process.platform === "win32") {
        return new Promise<void>((resolve) => terminateWindowsProcessTree(safeFallbackPid, resolve));
      }
      if (!signalProcessGroup(safeFallbackPid, "SIGKILL")) {
        try {
          process.kill(safeFallbackPid, "SIGKILL");
        } catch {
          // Process may already have exited.
        }
      }
    }
    return Promise.resolve();
  }
  // Prefer the PID captured before disposal; only fall back to a single read
  // of the live handle when no trusted snapshot exists. A hostile getter that
  // alternates PIDs must never redirect process-group signals at an unrelated
  // process between SIGTERM, SIGKILL, and group-cleanup steps.
  const pid = isSafeChildPid(fallbackPid) ? fallbackPid : resolveChildPid(ref);
  if (process.platform === "win32" && pid !== undefined) {
    return terminateWindowsProcessTreeForRef(ref, pid);
  }
  if (isProcessExited(ref)) {
    // The direct child is already gone, but a grandchild in its process group
    // may still be alive after a crash. Clean the group best-effort without
    // signalling an already-dead child PID directly.
    return new Promise<void>((resolve) => finishGroupCleanup(pid, resolve));
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    let escalationTimer: ReturnType<typeof setTimeout> | undefined;
    let killWaitTimer: ReturnType<typeof setTimeout> | undefined;
    let hardCapTimer: ReturnType<typeof setTimeout> | undefined;
    let errorRearmTimer: ReturnType<typeof setTimeout> | undefined;
    // Snapshot lifecycle hooks once so hostile getters cannot change methods
    // between attachment and cleanup.
    let on: ((event: string, cb: () => void) => unknown) | undefined;
    let once: ((event: string, cb: () => void) => void) | undefined;
    let removeListener: ((event: string, cb: () => void) => unknown) | undefined;
    try {
      const onFn = ref.on;
      if (typeof onFn === "function") {
        on = (event, cb) => {
          Reflect.apply(onFn as (...args: unknown[]) => unknown, ref, [event, cb]);
        };
      }
    } catch {
      // Persistent observation hook is optional; fall back to `once` below.
    }
    try {
      const onceFn = ref.once;
      if (typeof onceFn === "function") {
        once = (event, cb) => {
          Reflect.apply(onceFn as (...args: unknown[]) => unknown, ref, [event, cb]);
        };
      }
    } catch {
      // Optional observation hook.
    }
    try {
      const removeFn = ref.removeListener;
      if (typeof removeFn === "function") {
        removeListener = (event, cb) => {
          Reflect.apply(removeFn as (...args: unknown[]) => unknown, ref, [event, cb]);
        };
      }
    } catch {
      // Optional listener cleanup.
    }
    let persistentErrorHook = false;
    const onError = () => {
      // An error event during teardown (for example a failed kill) must not
      // crash the extension host as an unhandled "error"; it also does not
      // prove the child exited, so escalation continues. A child that fails
      // both SIGTERM and SIGKILL can emit multiple asynchronous `error`
      // events: if only a one-shot `once` hook is available, re-arm on a
      // tracked macrotask timer (never synchronously) until teardown settles
      // so later errors never fire with zero listeners attached.
      if (!settled && !persistentErrorHook && errorRearmTimer === undefined) {
        errorRearmTimer = setTimeout(() => {
          errorRearmTimer = undefined;
          if (settled) return;
          try {
            once?.("error", onError);
          } catch {
            // Optional observation hook re-arm failed; hard-cap timer bounds teardown.
          }
        }, 0);
      }
    };
    const cleanup = () => {
      if (escalationTimer !== undefined) {
        clearTimeout(escalationTimer);
        escalationTimer = undefined;
      }
      if (errorRearmTimer !== undefined) {
        clearTimeout(errorRearmTimer);
        errorRearmTimer = undefined;
      }
      if (killWaitTimer !== undefined) {
        clearTimeout(killWaitTimer);
        killWaitTimer = undefined;
      }
      if (hardCapTimer !== undefined) {
        clearTimeout(hardCapTimer);
        hardCapTimer = undefined;
      }
      for (const [event, listener] of [
        ["exit", onExit],
        ["close", onExit],
        ["error", onError],
      ] as const) {
        try {
          removeListener?.(event, listener);
        } catch {
          // Optional listener cleanup; a throwing removeListener for one
          // event must not leave the remaining listeners attached.
        }
      }
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      // Detach hooks and cancel escalation timers before the bounded group
      // cleanup retry: no further signals to the child handle can be sent
      // once teardown has settled.
      cleanup();
      finishGroupCleanup(pid, resolve);
    };
    function onExit(): void {
      if (settled) return;
      // The direct child has exited, but a grandchild in its process group may
      // still be alive (for example one that ignored SIGTERM). Force-kill any
      // remaining group members before resolving teardown.
      finish();
    }
    // Arm the hard backstop before attaching hooks/signals so even a teardown
    // path whose timers were delayed by a hostile hook cannot hang forever.
    hardCapTimer = setTimeout(() => {
      hardCapTimer = undefined;
      if (settled) return;
      sendProcessSignal(ref, "SIGKILL", pid, () => settled);
      finish();
    }, PROCESS_TEARDOWN_HARD_CAP_MS);
    try {
      // Only a real exit/close cancels escalation. An `error` event (for
      // example a failed kill) does not prove the child process is gone,
      // but attaching a listener prevents an unhandled EventEmitter crash.
      // Attach each hook independently: a hostile/broken once() for one
      // event must not prevent the remaining exit/close/error hooks. When a
      // child handle exposes only `on` (or its `once` throws for a specific
      // event), fall back to persistent hooks for that event (detached via
      // removeListener in cleanup()) so prompt exit/close events still
      // short-circuit SIGKILL escalation instead of forcing a blind SIGKILL.
      for (const [event, listener] of [
        ["exit", onExit],
        ["close", onExit],
      ] as const) {
        if (settled) break;
        let attachedEventHook = false;
        if (once) {
          try {
            once(event, listener);
            attachedEventHook = true;
          } catch {
            // Fall through to the persistent `on` fallback below.
          }
        }
        if (!attachedEventHook && on && !settled) {
          try {
            on(event, listener);
          } catch {
            // Optional observation hook for this event; keep attaching others.
          }
        }
      }
      if (!settled) {
        // Prefer a persistent `error` listener for the whole teardown window:
        // a one-shot listener is consumed by the first error and would leave
        // subsequent async kill/spawn errors unhandled and able to crash the
        // extension host. Fall back to a re-arming `once` hook when `on` is
        // unavailable on a minimal child handle.
        if (on) {
          try {
            on("error", onError);
            persistentErrorHook = true;
          } catch {
            // Fall through to `once` fallback below.
          }
        }
        if (!persistentErrorHook && !settled && once) {
          try {
            once("error", onError);
          } catch {
            // Optional error observation hook.
          }
        }
      }
    } catch {
      // Optional exit observation.
    }
    // A hostile/synchronous exit emission during listener attachment may
    // already have finalized teardown; never signal an already-exited child.
    if (settled) return;
    const waitForFreshKill = () => {
      // SIGKILL may synchronously emit exit/close and already finalize
      // teardown; never arm a lingering post-kill timer in that case.
      if (settled) return;
      const postKill = readProcessExitState(ref);
      if (postKill.exited) {
        // The child exited without delivering a usable exit event after
        // SIGKILL; a surviving grandchild in its process group still needs
        // force cleanup (retry in case the first group signal raced exit).
        finish();
        return;
      }
      killWaitTimer = setTimeout(() => finish(), PROCESS_KILL_ESCALATION_MS);
    };
    // Close the TOCTOU window between the initial exit check and listener
    // installation: if the child exited while hooks were being attached,
    // its exit event was missed, so clean the process group and finish
    // immediately instead of signalling an already-dead child. Unreadable
    // state likewise cannot prove a live child, so fail closed with SIGKILL
    // instead of granting a SIGTERM-ignoring process an escalation window.
    const afterAttach = readProcessExitState(ref);
    if (afterAttach.exited) {
      finish();
      return;
    }
    if (afterAttach.unreadable) {
      sendProcessSignal(ref, "SIGKILL", pid, () => settled);
      waitForFreshKill();
      return;
    }
    sendProcessSignal(ref, "SIGTERM", pid, () => settled);
    if (settled) return;
    const afterSigterm = readProcessExitState(ref);
    if (afterSigterm.exited) {
      // A proven exit only needs process-group cleanup.
      finish();
      return;
    }
    if (afterSigterm.unreadable) {
      // Unreadable state after signalling cannot prove a live child, so fail
      // closed with SIGKILL and still wait briefly for it to take effect.
      sendProcessSignal(ref, "SIGKILL", pid, () => settled);
      waitForFreshKill();
      return;
    }
    escalationTimer = setTimeout(() => {
      escalationTimer = undefined;
      if (settled) return;
      const beforeKill = readProcessExitState(ref);
      if (beforeKill.exited) {
        // The child exited after SIGTERM without delivering a usable exit
        // event (or the event was missed). Grandchildren in its process group
        // can still be alive, so force-clean the group before resolving.
        finish();
        return;
      }
      // A server that ignores SIGTERM (or whose state became unreadable) must
      // be forcibly terminated. Keep the timer referenced so host shutdown
      // cannot exit before SIGKILL is sent.
      sendProcessSignal(ref, "SIGKILL", pid, () => settled);
      waitForFreshKill();
    }, PROCESS_KILL_ESCALATION_MS);
  });
}

function invokeClientDispose(client: LanguageClient): void {
  try {
    const result = (client as unknown as { dispose?: () => unknown }).dispose?.();
    // LanguageClient.dispose() returns a Promise in real vscode-languageclient.
    // A rejection must never surface as an unhandled rejection while teardown
    // proceeds to forcibly terminate the child process.
    if (result && typeof (result as PromiseLike<unknown>).then === "function") {
      Promise.resolve(result).catch(() => {
        // Ignore asynchronous client disposal failures; teardown kills the child.
      });
    }
  } catch {
    // Ignore synchronous client disposal failures; teardown kills the child.
  }
}

function disposeClient(
  client: LanguageClient,
  knownProcessRef?: ServerProcessRef,
  knownPid?: number,
  knownProcessRefs: readonly RememberedProcessRef[] = [],
  dispose = true,
): Promise<void> {
  // Snapshot the process handles and PIDs before dispose so a client
  // implementation that clears `_serverProcess`, makes its getter unreadable,
  // swaps children, or poisons `pid` during disposal cannot hide a live child
  // or its process group. Every distinct observed handle is torn down with its
  // own trusted PID snapshot (never a fresh read of a hostile `pid` getter) so
  // group signals can never be redirected between them.
  const currentRef = getServerProcessRef(client);
  const refs: ServerProcessRef[] = [];
  const seen = new Set<ServerProcessRef>();
  for (const candidate of [currentRef, knownProcessRef, ...knownProcessRefs.map((e) => e.ref)]) {
    if (
      candidate &&
      (typeof candidate === "object" || typeof candidate === "function") &&
      !seen.has(candidate)
    ) {
      seen.add(candidate);
      refs.push(candidate);
    }
  }
  const trustedPidFor = (ref: ServerProcessRef): number | undefined =>
    knownProcessRefs.find((entry) => entry.ref === ref)?.pid;
  const fallbackPid =
    (isSafeChildPid(knownPid) ? knownPid : undefined) ??
    knownProcessRefs.find((entry) => isSafeChildPid(entry.pid))?.pid ??
    refs.reduce<number | undefined>((pid, ref) => pid ?? snapshotProcessPid(ref), undefined) ??
    snapshotProcessPid(getServerProcessRef(client));
  if (dispose) invokeClientDispose(client);
  const postDisposeRef = getServerProcessRef(client);
  if (
    postDisposeRef &&
    (typeof postDisposeRef === "object" || typeof postDisposeRef === "function") &&
    !seen.has(postDisposeRef)
  ) {
    seen.add(postDisposeRef);
    refs.push(postDisposeRef);
  }
  if (refs.length === 0) {
    // A client that hid or cleared its child handle during dispose must not
    // escape process-tree cleanup: force-kill the remembered process group.
    // Re-validate the PID here (defense in depth) so a poisoned fallback PID
    // can never target the extension host itself or its process group.
    const safeFallbackPid = isSafeChildPid(fallbackPid) ? fallbackPid : undefined;
    if (safeFallbackPid !== undefined) {
      if (process.platform === "win32") {
        return new Promise<void>((resolve) => terminateWindowsProcessTree(safeFallbackPid, resolve));
      }
      if (!signalProcessGroup(safeFallbackPid, "SIGKILL")) {
        try {
          process.kill(safeFallbackPid, "SIGKILL");
        } catch {
          // Process may already have exited.
        }
      }
    }
    return Promise.resolve();
  }
  const singleTrustedPid = refs.length === 1 && isSafeChildPid(knownPid) ? knownPid : undefined;
  const teardowns = refs.map((ref) =>
    terminateProcessTree(ref, trustedPidFor(ref) ?? singleTrustedPid),
  );
  if (teardowns.length === 1) return teardowns[0];
  return Promise.all(teardowns).then(() => undefined);
}

/** Idempotently tear down a server instance and record its exit. */
function finalizeServer(server: ActiveServer): Promise<void> {
  if (server.finalized) return server.teardown ?? Promise.resolve();
  server.finalized = true;
  const wasActive = activeServer === server;
  if (wasActive) activeServer = undefined;
  cancelPending(server);
  for (const resource of server.resources) disposeResource(resource);
  server.resources.length = 0;
  // Stop observing the child before forced teardown: the lifecycle is already
  // marked finalized, and leaving stale exit/error/close hooks attached to a
  // dead child would retain the client and can double-fire on reused refs.
  detachClientObservedRef(server.client);
  const teardown = disposeClient(
    server.client,
    server.processRef,
    server.fallbackPid,
    server.processRefs,
  );
  server.teardown = teardown;
  trackTeardown(teardown);
  // Only transition shared lifecycle state when this server owns (or is
  // otherwise the sole tracked) server: an orphaned server finalizing late
  // must never mark a live replacement server as stopped.
  if (lifecycle && (wasActive || !activeServer)) lifecycle.handle("serverExited");
  return teardown;
}

function reportError(message: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  console.error(`[redblue] ${message}: ${detail}`);
}

function readConfig(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration("redblue");
}

/**
 * Read a legacy timeout key (`startTimeoutMs`/`stopTimeoutMs`) and validate its
 * machine scope from a single get() and a single inspect() snapshot. This
 * avoids a TOCTOU window where a hostile config alternates between a clean
 * inspection record and a workspace-scoped value on later reads. Legacy keys
 * are not declared in `package.json`; real VS Code returns undefined from
 * inspect() for an unset unregistered key, which is accepted only when get()
 * also reports an absent value.
 */
function readLegacyTimeoutSetting(
  config: vscode.WorkspaceConfiguration,
  legacyKey: string,
): unknown {
  try {
    return readLegacyMachineScopedConfigValue(config, legacyKey);
  } catch {
    throw new Error(`${legacyKey} must be configured in machine scope only`);
  }
}

/** Pick the manifest timeout value or validated legacy snapshot, else fallback. */
function selectTimeoutSetting(primary: unknown, legacy: unknown, fallback: number): unknown {
  if (primary !== undefined) return primary;
  return legacy !== undefined ? legacy : fallback;
}

/**
 * Snapshot a machine-scope-verified `server.args` array by index before any
 * further `config.get`/`config.inspect` calls run. Later configuration reads
 * execute host-controlled functions that could otherwise mutate the verified
 * backing array in place between machine-scope cross-checking and spawn
 * validation (cross-key TOCTOU). Never invokes `Symbol.iterator`. Oversized or
 * non-array values are passed through unchanged so `validateServerConfig`
 * rejects them with its standard validation error.
 */
function snapshotVerifiedArgs(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  let length: unknown;
  try {
    length = value.length;
  } catch {
    throw new Error("server.args must be configured in machine scope only");
  }
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0 || length > MAX_SERVER_ARGS) {
    return value;
  }
  const snapshot: unknown[] = [];
  try {
    for (let index = 0; index < length; index += 1) {
      snapshot.push(value[index]);
    }
  } catch {
    throw new Error("server.args must be configured in machine scope only");
  }
  return snapshot;
}

function readServerCapabilities(client: LanguageClient): unknown {
  try {
    const api = client as unknown as {
      initializeResult?: { capabilities?: unknown };
      _initializeResult?: { capabilities?: unknown };
      serverCapabilities?: unknown;
    };
    return api.initializeResult?.capabilities ?? api._initializeResult?.capabilities ?? api.serverCapabilities;
  } catch {
    // A hostile capability accessor must fail closed, not look like an absent
    // capability set (which would default to UTF-16 and be accepted).
    return false;
  }
}

function getServerProcessRef(client: LanguageClient): ServerProcessRef | undefined {
  try {
    return (
      client as unknown as {
        _serverProcess?: ServerProcessRef;
      }
    )._serverProcess;
  } catch {
    return undefined;
  }
}

function readServerProcessRef(
  client: LanguageClient,
): { ref: ServerProcessRef | undefined; unreadable: boolean } {
  try {
    const ref = (
      client as unknown as {
        _serverProcess?: ServerProcessRef;
      }
    )._serverProcess;
    return { ref, unreadable: false };
  } catch {
    // An unreadable process handle cannot prove the server is alive.
    return { ref: undefined, unreadable: true };
  }
}

/** Remember the last readable child handle/PID for fail-closed teardown. */
function rememberServerProcess(server: ActiveServer, client: LanguageClient): void {
  const observed = readServerProcessRef(client);
  if (observed.unreadable || !observed.ref) return;
  server.processRef = observed.ref;
  const pid = snapshotProcessPid(observed.ref);
  if (pid !== undefined) server.fallbackPid = pid;
  const remembered = server.processRefs.find((entry) => entry.ref === observed.ref);
  if (remembered) {
    if (pid !== undefined) remembered.pid = pid;
  } else if (server.processRefs.length < MAX_REMEMBERED_PROCESS_REFS) {
    server.processRefs.push({ ref: observed.ref, pid });
  }
}

interface ObservedProcessEvent {
  callback: () => void;
  listener: () => void;
}

let observedProcessRefs = new WeakMap<object, Map<string, ObservedProcessEvent>>();
// Bounded map of clients with live observation hooks. Entries are removed by
// detachClientObservedRef on finalize/replace, allowing reset to detach every
// hook even on process refs whose removeListener throws or is missing.
let observedClientRefs = new Map<object, object>();

/** Detach all observation hooks installed on a superseded child process. */
function detachObservedProcessRef(ref: object): void {
  const events = observedProcessRefs.get(ref);
  if (!events) return;
  for (const [event, entry] of events) {
    try {
      (ref as ServerProcessRef).removeListener?.(event, entry.listener);
    } catch {
      // Best-effort stale listener removal.
    }
  }
  observedProcessRefs.delete(ref);
}

function detachClientObservedRef(client: LanguageClient): void {
  const previous = observedClientRefs.get(client);
  if (!previous) return;
  observedClientRefs.delete(client);
  detachObservedProcessRef(previous);
}

/**
 * Register process exit/error hooks and then re-read process state. Reading
 * state only before installing listeners leaves a TOCTOU window in which an
 * exit between the check and listener registration is missed.
 */
function observeServerProcess(
  client: LanguageClient,
  onExit: () => void,
  checkClientState = true,
): { attached: boolean; exited: boolean; clientStopped: boolean } {
  const processRef = readServerProcessRef(client);
  if (processRef.unreadable) {
    detachClientObservedRef(client);
    // Fail closed: unreadable process state cannot prove the child is alive.
    return {
      attached: false,
      exited: true,
      clientStopped: checkClientState && isClientStopped(client),
    };
  }
  const ref = processRef.ref;
  if (!ref) {
    detachClientObservedRef(client);
    return {
      attached: false,
      // Before start() a not-yet-spawned process ref is normal; after start()
      // it means no child can be observed, so fail closed.
      exited: checkClientState,
      clientStopped: checkClientState && isClientStopped(client),
    };
  }
  let attached = false;
  let attachedTermination = false;
  let attachedError = false;
  let onceHook: ((event: string, cb: () => void) => void) | undefined;
  let removeListenerHook: ((event: string, cb: () => void) => unknown) | undefined;
  try {
    const onceFn = ref.once;
    if (typeof onceFn === "function") {
      // Never use `.bind` on an untrusted hook: a hostile `bind` own-property
      // could return a silent no-op wrapper and hide the child's exit.
      onceHook = (event, cb) => {
        Reflect.apply(onceFn as (...args: unknown[]) => unknown, ref, [event, cb]);
      };
    }
  } catch {
    // Optional observation hook; startup fails closed when it is unusable.
  }
  try {
    const removeFn = ref.removeListener;
    if (typeof removeFn === "function") {
      removeListenerHook = (event, cb) => {
        Reflect.apply(removeFn as (...args: unknown[]) => unknown, ref, [event, cb]);
      };
    }
  } catch {
    // Optional listener cleanup.
  }
  try {
    const canObserve = typeof ref === "object" || typeof ref === "function";
    let observationKey: object | undefined;
    let observedEvents: Map<string, ObservedProcessEvent> | undefined;
    if (canObserve) {
      const key = ref as unknown as object;
      observationKey = key;
      // A client that swaps its child process must not keep exit hooks on the
      // superseded child: a late exit from the old process would otherwise
      // finalize a healthy replacement server.
      const previousRef = observedClientRefs.get(client);
      if (previousRef && previousRef !== key) detachObservedProcessRef(previousRef);
      observedClientRefs.set(client, key);
      observedEvents = observedProcessRefs.get(key);
      if (!observedEvents) {
        observedEvents = new Map<string, ObservedProcessEvent>();
        observedProcessRefs.set(key, observedEvents);
      }
    }
    const isCurrentObservation = () =>
      observationKey === undefined ||
      (observedClientRefs.get(client) === observationKey &&
        observedProcessRefs.get(observationKey) === observedEvents);
    // A primitive ref (for example a string with a monkey-patched once() on
    // its prototype) cannot be tracked in the observation registry, so its
    // wrapper listener would silently drop every exit. Fail closed by never
    // claiming attached hooks for such a ref.
    if (onceHook && observedEvents !== undefined) {
      // Attach each hook independently: a hostile/broken once() for one event
      // must not prevent the remaining exit/error/close observation hooks.
      // Track the attached wrapper per event so repeated post-start
      // observations do not accumulate duplicate listeners, while a process
      // ref reused by a new server instance replaces the stale callback. The
      // wrapper drops its own registry entry when the event fires so a later
      // observation re-attaches instead of trusting a already-consumed once().
      for (const event of ["exit", "error", "close"] as const) {
        // A sibling event hook may have finalized/replaced the server while
        // firing synchronously; never attach further hooks to a stale ref.
        if (!isCurrentObservation()) break;
        const previous = observedEvents?.get(event);
        if (previous && previous.callback === onExit) {
          attached = true;
          if (event !== "error") attachedTermination = true;
          if (event === "error") attachedError = true;
          continue;
        }
        if (previous) {
          try {
            removeListenerHook?.(event, previous.listener);
          } catch {
            // Best-effort stale listener removal.
          }
        }
        const listener = () => {
          // Ignore stale listeners that were superseded, detached, or reset
          // (for example when removeListener threw during detach). Only the
          // currently registered, still-current observation may react to exit.
          if (observedEvents?.get(event)?.listener !== listener) return;
          observedEvents.delete(event);
          if (!isCurrentObservation()) return;
          onExit();
        };
        observedEvents?.set(event, { callback: onExit, listener });
        try {
          onceHook(event, listener);
          if (!isCurrentObservation()) {
            // The event fired synchronously and finalized/replaced the server
            // during registration, detaching the registry before the wrapper
            // ran. Remove this just-attached hook and stop attaching more.
            try {
              removeListenerHook?.(event, listener);
            } catch {
              // Best-effort cleanup of the synchronously fired hook.
            }
            if (observedEvents?.get(event)?.listener === listener) {
              observedEvents.delete(event);
            }
            break;
          }
          attached = true;
          if (event !== "error") attachedTermination = true;
          if (event === "error") attachedError = true;
        } catch {
          // Retry this event on the next observation; other events still attach.
          if (observedEvents?.get(event)?.listener === listener) {
            observedEvents.delete(event);
          }
        }
      }
    }
  } catch {
    // Best-effort observation; state is still re-read below.
  }
  // Re-read both process and client state after listener registration to close
  // the TOCTOU window where an exit happens between the pre-attach check and
  // listener installation. Unreadable process state fails closed (treated as
  // exited) so a hostile getter cannot make a dead/unknown process look alive.
  // Likewise, if no process hook could be installed at all, a later crash
  // would be unobservable, so startup must fail closed instead of running a
  // server whose exit cannot be detected.
  const exitState = readProcessExitState(ref);
  const clientStopped = checkClientState && isClientStopped(client);
  // Re-read the client's process handle after listener registration as well:
  // if the host/client swapped `_serverProcess` during attachment, the hooks
  // above observe the wrong child and the real child's exit can be missed.
  // An unreadable or changed handle cannot prove a live, observable child, so
  // fail closed instead of marking a detached/unobserved process as running.
  const currentProcess = readServerProcessRef(client);
  return {
    attached,
    // A process whose actual exit/close cannot be observed must fail closed;
    // an error-only hook is not enough to prove the child is still running.
    // Likewise, without an error hook a later child "error" event would be an
    // unhandled EventEmitter crash, so require it as well.
    exited:
      exitState.exited ||
      exitState.unreadable ||
      currentProcess.unreadable ||
      currentProcess.ref !== ref ||
      !attached ||
      !attachedTermination ||
      !attachedError,
    clientStopped,
  };
}

function isClientStopped(client: LanguageClient): boolean {
  try {
    const state = (client as unknown as { state?: unknown }).state;
    // Fail closed: after start resolves, only vscode-languageclient's explicit
    // State.Running (2) proves the server is alive. Stopped (1), Starting (3),
    // StartFailed (4), and any malformed/unknown value are not running.
    return state !== 2;
  } catch {
    // Fail closed: unreadable client state cannot prove the server is alive.
    return true;
  }
}

/**
 * Safely read a nested stream handle from a hostile/untrusted transport
 * object. Every property access is isolated so a throwing getter cannot leak
 * an unhandled exception or trick us into accepting a non-stream value.
 */
function readByteStreamPath(
  root: unknown,
  path: readonly string[],
): import("./logic").ByteReadable | undefined {
  let current: unknown = root;
  for (const key of path) {
    if (
      current === null ||
      current === undefined ||
      (typeof current !== "object" && typeof current !== "function")
    ) {
      return undefined;
    }
    try {
      current = (current as Record<string, unknown>)[key];
    } catch {
      return undefined;
    }
  }
  if (
    current === null ||
    current === undefined ||
    (typeof current !== "object" && typeof current !== "function")
  ) {
    return undefined;
  }
  try {
    if (typeof (current as { on?: unknown }).on === "function") {
      return current as import("./logic").ByteReadable;
    }
  } catch {
    // A hostile `on` getter cannot prove this is a usable readable stream.
  }
  return undefined;
}

/**
 * Best-effort cleanup of a child spawned inside createMessageTransports when
 * the frame-size cap cannot be enforced. Real language clients spawn the child
 * before returning its transports; if no readable stdout can be discovered,
 * fail-closed startup must still terminate any safe PID exposed on the
 * transports or client handle so the unobservable child cannot leak.
 */
function cleanupUnobservableTransportProcess(
  transports: unknown,
  processRef: ServerProcessRef | undefined,
): void {
  const candidates: (ServerProcessRef | undefined)[] = [processRef];
  const holders: unknown[] = [];
  if (transports && (typeof transports === "object" || typeof transports === "function")) {
    holders.push(transports);
    // A hostile transport factory may expose the spawned child on its reader
    // wrapper (or on a stream attached to it) rather than on transports itself.
    let reader: unknown;
    try {
      reader = (transports as Record<string, unknown>).reader;
    } catch {
      reader = undefined;
    }
    if (reader && (typeof reader === "object" || typeof reader === "function")) {
      holders.push(reader);
    }
  }
  let inspected = 0;
  for (const holder of holders) {
    const record = holder as Record<string, unknown>;
    for (const key of [
      "child",
      "process",
      "serverProcess",
      "readable",
      "_readable",
      "stream",
      "_stream",
    ]) {
      if (++inspected > 32) break;
      let value: unknown;
      try {
        value = record[key];
      } catch {
        continue;
      }
      if (value && (typeof value === "object" || typeof value === "function")) {
        candidates.push(value as ServerProcessRef);
      }
    }
  }
  let checked = 0;
  for (const candidate of candidates) {
    if (++checked > 8) break;
    const pid = resolveChildPid(candidate);
    if (pid === undefined) continue;
    if (process.platform === "win32") {
      runWindowsTaskkill(pid, true, WINDOWS_TREE_KILL_TIMEOUT_MS, (ok) => {
        if (!ok) signalSingleProcess(pid, "SIGKILL");
      });
      continue;
    }
    if (!signalProcessGroup(pid, "SIGKILL")) signalSingleProcess(pid, "SIGKILL");
  }
}

/**
 * Replace the language client's default unbounded message reader with a
 * frame-size-limited reader. This enforces MAX_LSP_RESPONSE_BYTES on the raw
 * Content-Length header *before* JSON.parse materializes the payload.
 * Falls back gracefully when a host/mock does not expose createMessageTransports.
 */
function attachBoundedTransport(client: LanguageClient): void {
  let current: object | null = client;
  let original: unknown;
  const seenPrototypes = new Set<object>();
  // A hostile Proxy prototype whose getPrototypeOf trap returns itself must
  // never trap startup in an infinite loop: bound the walk and fail closed.
  try {
    while (current && seenPrototypes.size <= MAX_TRANSPORT_PROTOTYPE_DEPTH) {
      if (seenPrototypes.has(current)) break;
      seenPrototypes.add(current);
      if (Object.prototype.hasOwnProperty.call(current, "createMessageTransports")) {
        original = (current as { createMessageTransports?: unknown }).createMessageTransports;
        if (typeof original === "function") break;
      }
      current = Object.getPrototypeOf(current);
    }
  } catch {
    throw new Error("cannot enforce LSP response size limit: transport prototype is unreadable");
  }
  if (typeof original !== "function") {
    // Fail closed: without a transport hook we cannot enforce the frame-size
    // cap and a hostile server could OOM the extension host.
    throw new Error("cannot enforce LSP response size limit: createMessageTransports unavailable");
  }
  const createTransports = original as (...args: unknown[]) => Promise<any>;
  Object.defineProperty(client, "createMessageTransports", {
    configurable: true,
    value: async function (this: LanguageClient, ...args: unknown[]) {
      const encoding = args[0];
      // Snapshot-invoke via Reflect.apply: a hostile own `apply` property on the
      // transport factory must not fake a bounded-cap-compliant transfer or
      // bypass the real transport creation.
      const transports = await Reflect.apply(createTransports, this, args);
      if (!transports || typeof transports !== "object") {
        throw new Error("cannot enforce LSP response size limit: server transports are unavailable");
      }
      const processRef = getServerProcessRef(this) as
        | (ServerProcessRef & { stdout?: import("./logic").ByteReadable })
        | undefined;
      let originalReader:
        | { dispose?: () => void; readable?: import("./logic").ByteReadable }
        | undefined;
      try {
        // A hostile transports getter can throw while we snapshot the original
        // reader. Fail closed and still kill any child spawned by the factory.
        originalReader = transports.reader as
          | { dispose?: () => void; readable?: import("./logic").ByteReadable }
          | undefined;
      } catch {
        cleanupUnobservableTransportProcess(transports, getServerProcessRef(this));
        throw new Error("cannot enforce LSP response size limit: transport reader is unreadable");
      }
      // Real vscode-languageclient versions may publish the spawned child on
      // the returned transports (`child`/`process`/`serverProcess`) or expose
      // the underlying stream on the reader (`readable`/`_readable`/`stream`)
      // before the client assigns `_serverProcess`. Accept any observable
      // stream while failing closed when none exists. Read every candidate via
      // guarded property access so hostile getters cannot bypass the cap.
      const stdout =
        readByteStreamPath(processRef, ["stdout"]) ??
        readByteStreamPath(transports, ["child", "stdout"]) ??
        readByteStreamPath(transports, ["process", "stdout"]) ??
        readByteStreamPath(transports, ["serverProcess", "stdout"]) ??
        readByteStreamPath(transports, ["stdout"]) ??
        readByteStreamPath(originalReader, ["readable"]) ??
        readByteStreamPath(originalReader, ["_readable"]) ??
        readByteStreamPath(originalReader, ["stream"]) ??
        readByteStreamPath(originalReader, ["_stream"]) ??
        readByteStreamPath(originalReader, ["input"]);
      // Fail closed when the frame-size cap cannot be enforced: returning an
      // unbounded reader would let a hostile server OOM the extension host
      // before any post-deserialization limit is reached.
      if (!stdout) {
        cleanupUnobservableTransportProcess(transports, getServerProcessRef(this));
        throw new Error("cannot enforce LSP response size limit: server stdout is unavailable");
      }
      // Enforce frame-size cap at the transport layer before JSON.parse so a
      // hostile server cannot OOM the extension host with an oversized response.
      // Non-string encodings are rejected fail-closed by the reader constructor.
      const transportEncoding =
        encoding === undefined ? "utf8" : typeof encoding === "string" ? encoding : "";
      let boundedReader: BoundedStreamMessageReader;
      try {
        boundedReader = new BoundedStreamMessageReader(
          stdout,
          MAX_LSP_RESPONSE_BYTES,
          transportEncoding,
        );
      } catch (error) {
        // A rejected encoding/limit fails closed, but the underlying transport
        // has already spawned its child: kill it before propagating so startup
        // cannot leave an unobservable server process behind.
        cleanupUnobservableTransportProcess(transports, getServerProcessRef(this));
        throw error;
      }
      try {
        Object.defineProperty(transports, "reader", {
          configurable: true,
          writable: true,
          value: boundedReader,
        });
      } catch {
        cleanupUnobservableTransportProcess(transports, getServerProcessRef(this));
        throw new Error("cannot enforce LSP response size limit: transport reader is immutable");
      }
      let attachedReader: unknown;
      try {
        attachedReader = transports.reader;
      } catch {
        cleanupUnobservableTransportProcess(transports, getServerProcessRef(this));
        throw new Error("cannot enforce LSP response size limit: transport reader is unreadable");
      }
      if (attachedReader !== boundedReader) {
        cleanupUnobservableTransportProcess(transports, getServerProcessRef(this));
        throw new Error("cannot enforce LSP response size limit: transport reader was replaced");
      }
      // Dispose the original unbounded reader only after replacement has been
      // verified, so a failed attach leaves the transport state untouched for
      // the caller's fail-closed teardown path.
      if (originalReader) {
        // Snapshot the disposal hook once and invoke it with Reflect.apply:
        // a hostile dispose getter or spoofed `.call` must neither crash the
        // already-bounded startup nor skip real cleanup.
        let disposeReader: unknown;
        try {
          disposeReader = originalReader.dispose;
        } catch {
          disposeReader = undefined;
        }
        if (typeof disposeReader === "function") {
          try {
            Reflect.apply(disposeReader as (...args: unknown[]) => unknown, originalReader, []);
          } catch {
            // Best-effort cleanup of the unbounded reader.
          }
        }
      }
      return transports;
    },
  });
}

/**
 * Best-effort bounded client.stop() used on startup failure/cleanup paths.
 * Registers cancellation with the active server so deactivate/dispose can
 * abort a hung stop immediately instead of waiting for the bound.
 */
async function stopClientForCleanup(
  server: ActiveServer,
  client: LanguageClient,
  stopTimeoutMs: number,
): Promise<void> {
  if (extensionDisposed || server.finalized) return;
  let abortCleanup: ((error?: Error) => void) | undefined;
  const cancelCleanup = () => {
    try {
      abortCleanup?.(new CancelledError("server cleanup cancelled"));
    } catch {
      // Cancellation is best-effort.
    }
  };
  server.pending.add(cancelCleanup);
  try {
    await withTimeout(
      Promise.resolve().then(() => client.stop()),
      Math.min(stopTimeoutMs, 1000),
      "server cleanup",
      undefined,
      MAX_STOP_TIMEOUT_MS,
      (abort) => {
        abortCleanup = abort;
      },
    );
  } catch {
    // finalizeServer deterministically disposes the client and kills the process.
  } finally {
    server.pending.delete(cancelCleanup);
  }
}

async function startServer(context: vscode.ExtensionContext): Promise<void> {
  if (extensionDisposed) throw new Error("Redblue extension has been disposed");
  if (activeServer && !activeServer.finalized) return;
  if (activeServer && activeServer.finalized) activeServer = undefined;
  if (!lifecycle) lifecycle = new ServerLifecycle();

  // Never spawn a machine-scoped executable unless workspace trust is explicit.
  if (!isTrustedWorkspace(vscode.workspace)) {
    throw new Error("Redblue language server cannot start in an untrusted workspace");
  }

  const config = readConfig();
  // Snapshot each machine-scoped manifest key exactly once and cross-check the
  // returned value against its inspection record so a workspace override can
  // never hide behind a clean inspect()/get() TOCTOU window. Always validate
  // both legacy keys too, even when a manifest timeout key is present.
  const serverPath = readMachineScopedConfigValue(config, "server.path", "rb");
  const serverArgs = snapshotVerifiedArgs(
    readMachineScopedConfigValue(config, "server.args", ["lsp"]),
  );
  const startPrimary = readMachineScopedConfigValue(config, "server.startTimeoutMs", undefined);
  const stopPrimary = readMachineScopedConfigValue(config, "server.stopTimeoutMs", undefined);
  const startLegacy = readLegacyTimeoutSetting(config, "startTimeoutMs");
  const stopLegacy = readLegacyTimeoutSetting(config, "stopTimeoutMs");
  const startTimeoutRaw = selectTimeoutSetting(
    startPrimary,
    startLegacy,
    DEFAULT_START_TIMEOUT_MS,
  );
  const stopTimeoutRaw = selectTimeoutSetting(
    stopPrimary,
    stopLegacy,
    DEFAULT_STOP_TIMEOUT_MS,
  );
  const validated = validateServerConfig(
    serverPath,
    serverArgs,
    startTimeoutRaw,
    stopTimeoutRaw,
  );

  // Transition to "starting" only after configuration passed fail-closed
  // validation: a throwing config getter must not leave the lifecycle stuck
  // in "starting" with no active server.
  lifecycle.handle("startRequested");
  const serverOptions = {
    command: validated.command,
    args: validated.args,
    options: {
      shell: false,
      windowsHide: true,
      // Discard child stderr explicitly: the language client only consumes
      // stdout frames, and an unread stderr pipe can accumulate arbitrarily
      // large output from a hostile/crashing server.
      stdio: ["pipe", "pipe", "ignore"],
      // Give each server its own process group so tree cleanup can signal
      // grandchildren along with the child itself.
      detached: process.platform !== "win32",
    },
  } as ServerOptions;

  let watcher: vscode.Disposable | undefined;
  let client: LanguageClient | undefined;
  let server: ActiveServer | undefined;
  try {
    const fileWatcher = vscode.workspace.createFileSystemWatcher("**/*.{rbl,redblue}");
    watcher = fileWatcher;
    const documentSelector = SUPPORTED_LANGUAGES.flatMap((language) => [
      { scheme: "file", language },
      { scheme: "untitled", language },
    ]);
    const clientOptions = {
      documentSelector,
      synchronize: { fileEvents: fileWatcher },
      // Pin LSP 3.17 position encoding to UTF-16 (VS Code's native encoding).
      positionEncoding: PINNED_POSITION_ENCODING,
      middleware: {
        initialize: async (params: any, next: (p: any) => Promise<any>) => {
          // Build a fresh request instead of mutating potentially frozen or
          // hostile containers supplied by the host.
          const pinned = [PINNED_POSITION_ENCODING];
          let safeParams: Record<string, any> = {
            capabilities: { general: { positionEncodings: pinned } },
          };
          try {
            if (params && typeof params === "object" && !Array.isArray(params)) {
              safeParams = { ...params };
            }
            const rawCapabilities = safeParams.capabilities;
            const capabilities =
              rawCapabilities && typeof rawCapabilities === "object" && !Array.isArray(rawCapabilities)
                ? { ...rawCapabilities }
                : {};
            const rawGeneral = capabilities.general;
            const general =
              rawGeneral && typeof rawGeneral === "object" && !Array.isArray(rawGeneral)
                ? { ...rawGeneral }
                : {};
            general.positionEncodings = pinned;
            general.positionEncoding = PINNED_POSITION_ENCODING;
            capabilities.general = general;
            safeParams.capabilities = capabilities;
          } catch {
            safeParams = {
              capabilities: { general: { positionEncodings: pinned } },
            };
          }
          return next(safeParams);
        },
      },
    } as LanguageClientOptions;

    client = new LanguageClient(
      "redblue",
      "Redblue Language Server",
      serverOptions,
      clientOptions,
    );
    server = {
      client,
      resources: [fileWatcher],
      finalized: false,
      pending: new Set(),
      activeFormatRequests: 0,
      processRefs: [],
    };
    rememberServerProcess(server, client);
    attachBoundedTransport(client);
  } catch (error) {
    if (watcher) disposeResource(watcher);
    // attachBoundedTransport/startup wiring may have created a process ref;
    // dispose best-effort to avoid leaking a child on fail-closed startup.
    if (client) {
      try {
        const teardown = disposeClient(
          client,
          server?.processRef,
          server?.fallbackPid,
          server?.processRefs,
        );
        trackTeardown(teardown);
        await teardown;
      } catch {
        // ignore
      }
    }
    lifecycle.handle("serverExited");
    throw error;
  }
  activeServer = server;
  let serverReady = false;
  const handleClientExit = () => {
    finalizeServer(server);
  };

  // Wire state/process exit notifications so a crashed server is observed
  // immediately and lifecycle.isRunning() becomes false. Property access on a
  // hostile client may throw, so every hook lookup fails closed independently.
  const eventApi = client as unknown as {
    onDidChangeState?: (listener: (event: unknown) => void) => vscode.Disposable;
    onDidExit?: (listener: (...args: unknown[]) => void) => vscode.Disposable;
  };
  try {
    const registerStateHook = eventApi.onDidChangeState;
    if (typeof registerStateHook === "function") {
      // Invoke through Reflect.apply: a hostile `call` own-property on the
      // hook must not prevent state observation after startup.
      const listener = Reflect.apply(
        registerStateHook as (...args: unknown[]) => unknown,
        eventApi,
        [(event: unknown) => {
          try {
            const state =
              typeof event === "number"
                ? event
                : event && typeof event === "object"
                  ? (event as { newState?: unknown }).newState
                  : undefined;
            // vscode-languageclient State.Stopped === 1, State.StartFailed === 4.
            // Once ready, any transition away from Running (2) - including a
            // malformed/unknown state - must fail closed and finalize the server.
            if (state === 1 || state === 4 || (serverReady && state !== 2)) handleClientExit();
          } catch {
            // A hostile/unreadable state event cannot prove the server is still
            // running once startup completed; fail closed instead of letting a
            // throwing getter escape the host listener or skip teardown.
            if (serverReady) handleClientExit();
          }
        }],
      ) as vscode.Disposable | undefined;
      if (listener && typeof listener.dispose === "function") server.resources.push(listener);
    }
  } catch {
    // Older/newer client versions may not expose this hook; fall back to
    // start/stop failures and process exit handling below.
  }
  try {
    const registerExitHook = eventApi.onDidExit;
    if (typeof registerExitHook === "function") {
      const listener = Reflect.apply(
        registerExitHook as (...args: unknown[]) => unknown,
        eventApi,
        [() => handleClientExit()],
      ) as vscode.Disposable | undefined;
      if (listener && typeof listener.dispose === "function") server.resources.push(listener);
    }
  } catch {
    // Optional hook.
  }

  // Attach process-level exit listeners before start and recheck state after
  // registration to close the TOCTOU window where a child exits between an
  // initial state read and listener installation. Do not consult the client's
  // public state yet: vscode-languageclient reports State.Stopped (1) for a
  // freshly constructed, not-yet-started client, which is not a crash.
  let processObservation = observeServerProcess(client, handleClientExit, false);
  rememberServerProcess(server, client);
  if (processObservation.exited || server.finalized || activeServer !== server) {
    await finalizeServer(server);
    throw new Error("Redblue language server exited during startup");
  }

  let startSettled = false;
  let abortStart: ((error?: Error) => void) | undefined;
  const cancelStart = () => {
    if (startSettled) return;
    startSettled = true;
    try {
      abortStart?.(new CancelledError("server start cancelled"));
    } catch {
      // Cancellation is best-effort.
    }
  };
  server.pending.add(cancelStart);
  const startPromise = Promise.resolve().then(() => client.start());
  // A start that settles after timeout or cancellation can spawn a child after
  // teardown has already run. Clean up any process exposed by such a late
  // start so an aborted start can never leak a live server process.
  startPromise.then(
    () => {
      if (!server.finalized && !extensionDisposed) return;
      try {
        const lateRef = getServerProcessRef(client);
        // Only a genuinely new child exposed after teardown needs cleanup;
        // handles already remembered were torn down (with trusted PIDs) by
        // finalizeServer. Never read a fresh `pid` getter here, which could
        // alternate and redirect process-group signals at an unrelated PID.
        if (!lateRef || server.processRefs.some((entry) => entry.ref === lateRef)) return;
        const lateTeardown = disposeClient(
          client,
          server.processRef,
          server.fallbackPid,
          server.processRefs,
          false,
        );
        trackTeardown(lateTeardown);
      } catch {
        // Best-effort cleanup of a late-spawned child.
      }
    },
    () => {
      // startPromise rejections are surfaced via withTimeout below.
    },
  );
  try {
    await withTimeout(
      startPromise,
      validated.startTimeoutMs,
      "server start",
      undefined,
      MAX_START_TIMEOUT_MS,
      (abort) => {
        abortStart = abort;
      },
    );
    startSettled = true;
    server.pending.delete(cancelStart);
  } catch (error) {
    startSettled = true;
    server.pending.delete(cancelStart);
    // Bounded best-effort teardown of a partially started client. When the
    // extension is being disposed, finalizeServer handles deterministic
    // disposal/process kill without waiting for a hung stop. The cleanup wait
    // is registered as cancellable so disposal mid-cleanup also aborts it.
    await stopClientForCleanup(server, client, validated.stopTimeoutMs);
    await finalizeServer(server);
    throw error;
  }

  if (server.finalized || activeServer !== server) {
    await finalizeServer(server);
    throw new Error("Redblue language server exited during startup");
  }

  // Re-attach process hooks after start resolved (the real client spawns its
  // child during start) and recheck state after registration (TOCTOU guard).
  // Do not overwrite a previously observed exit with a later "not exited"
  // snapshot: once exited, the server must never be marked running.
  processObservation = observeServerProcess(client, handleClientExit);
  rememberServerProcess(server, client);
  if (
    processObservation.exited ||
    processObservation.clientStopped ||
    server.finalized ||
    activeServer !== server ||
    isClientStopped(client)
  ) {
    await finalizeServer(server);
    throw new Error("Redblue language server exited during startup");
  }

  // Reject servers that negotiated a non-UTF-16 position encoding.
  if (!validateServerPositionEncoding(readServerCapabilities(client))) {
    await stopClientForCleanup(server, client, validated.stopTimeoutMs);
    await finalizeServer(server);
    throw new Error("Redblue language server negotiated an unsupported position encoding");
  }

  // Final post-start state recheck: listeners were attached after start and
  // we re-read process/lifecycle state here to catch exits that raced startup.
  processObservation = observeServerProcess(client, handleClientExit);
  rememberServerProcess(server, client);
  if (
    processObservation.exited ||
    processObservation.clientStopped ||
    server.finalized ||
    activeServer !== server ||
    isClientStopped(client) ||
    (lifecycle && lifecycle.isRunning() === false && lifecycle.state.state === "stopped")
  ) {
    await finalizeServer(server);
    throw new Error("Redblue language server exited during startup");
  }

  serverReady = true;
  lifecycle.handle("serverReady");
  // One last post-ready recheck closes the window where an exit raced the
  // ready transition after the final observer snapshot.
  processObservation = observeServerProcess(client, handleClientExit);
  rememberServerProcess(server, client);
  if (
    processObservation.exited ||
    processObservation.clientStopped ||
    server.finalized ||
    activeServer !== server ||
    isClientStopped(client)
  ) {
    await finalizeServer(server);
    throw new Error("Redblue language server exited during startup");
  }
}

async function stopServer(): Promise<void> {
  if (lifecycle) lifecycle.handle("stopRequested");
  const server = activeServer;
  if (!server) {
    if (lifecycle) lifecycle.handle("serverExited");
    return;
  }

  cancelPending(server);

  let stopTimeoutMs = DEFAULT_STOP_TIMEOUT_MS;
  try {
    const config = readConfig();
    const stopPrimary = readMachineScopedConfigValue(config, "server.stopTimeoutMs", undefined);
    const stopLegacy = readLegacyTimeoutSetting(config, "stopTimeoutMs");
    stopTimeoutMs =
      normalizeTimeoutMs(
        selectTimeoutSetting(stopPrimary, stopLegacy, DEFAULT_STOP_TIMEOUT_MS),
        DEFAULT_STOP_TIMEOUT_MS,
        MAX_STOP_TIMEOUT_MS,
      ) ?? DEFAULT_STOP_TIMEOUT_MS;
  } catch {
    // Ignore workspace-scoped stop timeout overrides.
  }
  if (extensionDisposed) {
    stopTimeoutMs = Math.min(stopTimeoutMs, MAX_DISPOSE_STOP_WAIT_MS);
  }

  let abortStop: ((error?: Error) => void) | undefined;
  const cancelStop = () => {
    try {
      abortStop?.(new CancelledError("server stop cancelled"));
    } catch {
      // Cancellation is best-effort.
    }
  };
  server.pending.add(cancelStop);
  const stopPromise = Promise.resolve().then(() => server.client.stop());
  const boundedStop = withTimeout(
    stopPromise,
    stopTimeoutMs,
    "server stop",
    undefined,
    MAX_STOP_TIMEOUT_MS,
    (abort) => {
      abortStop = abort;
    },
  );
  // If the extension is already disposing or the server was finalized while
  // the stop timeout was being read, do not wait for a hung stop at all:
  // client.stop() has still been invoked, and teardown below forcibly kills the
  // child process.
  if (extensionDisposed || server.finalized) {
    // A server created while disposal raced activation must also have its
    // in-flight start/formatting work cancelled, not just the stop bound.
    cancelPending(server);
    cancelStop();
  }
  try {
    await boundedStop;
  } catch (error) {
    if (!(error instanceof CancelledError)) reportError("server stop failed", error);
  } finally {
    server.pending.delete(cancelStop);
    await finalizeServer(server);
  }
}

function runFormatting(
  server: ActiveServer,
  document: vscode.TextDocument,
  version: number,
  timeoutMs: number,
  generation: number,
): Promise<vscode.TextEdit[]> {
  return (async () => {
    let cts: vscode.CancellationTokenSource | undefined;
    try {
      cts = typeof vscode.CancellationTokenSource === "function" ? new vscode.CancellationTokenSource() : undefined;
    } catch {
      cts = undefined;
    }
    let cancelled = false;
    let abortRequest: ((error?: Error) => void) | undefined;
    const cancel = () => {
      if (cancelled) return;
      cancelled = true;
      try {
        cts?.cancel();
      } catch {
        // Ignore cancellation failures.
      }
      try {
        abortRequest?.(new CancelledError("formatting request cancelled"));
      } catch {
        // Ignore abort failures.
      }
    };
    // Track in-flight formatting requests on a dedicated counter rather than
    // `server.pending.size`: `cancelPending` clears `server.pending` during stop
    // and non-formatting cancellation hooks share that set, either of which
    // would otherwise skew `canStartFormatting` admission decisions.
    server.activeFormatRequests += 1;
    server.pending.add(cancel);
    try {
      const raw = await withTimeout(
        Promise.resolve().then(() =>
          server.client.sendRequest<unknown>(
            "textDocument/formatting",
            {
              textDocument: { uri: document.uri.toString() },
              options: { tabSize: 4, insertSpaces: true },
            },
            cts?.token,
          ),
        ),
        timeoutMs,
        "formatting request",
        cancel,
        MAX_FORMAT_TIMEOUT_MS,
        (abort) => {
          abortRequest = abort;
        },
      );

      // Discard results if the server, lifecycle generation, or document
      // changed while the request was in flight.
      if (!lifecycle || !lifecycle.isRunning()) return [];
      if (lifecycle.state.generation !== generation) return [];
      if (server.finalized || activeServer !== server) return [];
      if (document.isClosed || document.version !== version) return [];
      // Bounded response check happens before document harvesting/validation
      // so an oversized payload cannot force large allocations or traversal.
      if (!isWithinFormattingResponseLimit(raw)) return [];
      // Empty/null formatting responses cannot produce edits; skip the
      // bounded-but-expensive document harvest entirely.
      if (raw === null || raw === undefined) return [];
      if (Array.isArray(raw) && raw.length === 0) return [];

      // Enforce the hard harvested-line cap before iterating document.lineAt;
      // a hostile document must never force unbounded iteration/allocation.
      const lineCount = document.lineCount;
      if (
        !Number.isSafeInteger(lineCount) ||
        lineCount < 0 ||
        lineCount > MAX_HARVESTED_DOCUMENT_LINES
      ) {
        return [];
      }
      const bounds = harvestDocumentLines(document, lineCount);
      if (!bounds) return [];
      // Re-check after reading document lines: hostile accessors may have
      // mutated the document or triggered disposal during the synchronous walk.
      if (!lifecycle || !lifecycle.isRunning()) return [];
      if (lifecycle.state.generation !== generation) return [];
      if (server.finalized || activeServer !== server) return [];
      if (document.isClosed || document.version !== version || document.lineCount !== lineCount) return [];
      if (
        bounds.lineCount > MAX_HARVESTED_DOCUMENT_LINES ||
        (bounds.lineLengths?.length ?? 0) > MAX_HARVESTED_DOCUMENT_LINES ||
        (bounds.lineTexts?.length ?? 0) > MAX_HARVESTED_DOCUMENT_LINES
      ) {
        return [];
      }
      if (!validateDocumentBounds(bounds)) return [];
      // Re-check the negotiated encoding before applying edits: a server that
      // mutates its capabilities mid-flight (or a hostile capability getter)
      // must never have UTF-8/UTF-32 positions interpreted as UTF-16.
      if (validateServerPositionEncoding(readServerCapabilities(server.client)) !== PINNED_POSITION_ENCODING) {
        return [];
      }
      const validation = validateLspTextEdits(raw, bounds);
      if (validation.rejected) {
        console.warn("[redblue] rejected malformed formatting edits from language server");
        return [];
      }
      return validation.edits.map(
        (edit) =>
          new vscode.TextEdit(
            new vscode.Range(
              new vscode.Position(edit.range.start.line, edit.range.start.character),
              new vscode.Position(edit.range.end.line, edit.range.end.character),
            ),
            edit.newText,
          ),
      );
    } catch {
      // Timeouts, request errors, crashes, and disposal during formatting
      // resolve to no edits instead of failing the save.
      return [];
    } finally {
      server.activeFormatRequests = Math.max(0, server.activeFormatRequests - 1);
      server.pending.delete(cancel);
      try {
        cts?.dispose();
      } catch {
        // Ignore token source disposal failures.
      }
    }
  })();
}

/**
 * A start cancelled/timed out by teardown may settle concurrently with
 * deactivate/activate and register a late child cleanup on `pendingTeardowns`.
 * Drain a bounded number of microtasks so those handlers run before we await
 * the active teardowns. Never wait on a start promise that never settles.
 */
async function drainPendingTeardowns(): Promise<void> {
  const drainActive = async () => {
    if (pendingTeardowns.size > 0) {
      await Promise.all(Array.from(pendingTeardowns));
    }
  };
  for (let i = 0; i < 4; i += 1) {
    await drainActive();
    await Promise.resolve();
  }
  await drainActive();
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  // A second activation without an intervening deactivate must never leave the
  // previous child, file watcher, or exit hooks attached to a discarded
  // lifecycle. Tear down any surviving server and wait for its SIGTERM/SIGKILL
  // escalation before creating the replacement.
  const activationDisposeEpoch = disposeEpoch;
  const activationRequestId = ++activationSequence;
  // Detach stale save/restart handlers immediately so a replacement activation
  // cannot register duplicates while the old server is tearing down. The old
  // teardown hook remains active until the new activation commits, so disposing
  // the context subscriptions during this await still aborts the activation.
  disposeActivationHandlers();
  try {
    if (activeServer && !activeServer.finalized) {
      // Mark disposed for the duration of the teardown so a hung stop() cancels
      // immediately and finalizeServer forcibly kills a SIGTERM-ignoring child.
      extensionDisposed = true;
      cancelPending(activeServer);
      await enqueue(() => stopServer());
      await drainPendingTeardowns();
    } else {
      await drainPendingTeardowns();
    }
  } finally {
    // Never leave the extension permanently marked disposed if a teardown
    // throws; the next activation must still be able to start a fresh server.
    // If deactivate()/subscription disposal ran during this activation, keep
    // the disposed flag set so startServer cannot spawn a post-disposal child.
    if (disposeEpoch === activationDisposeEpoch) extensionDisposed = false;
  }
  // Bail out before resetting lifecycle or registering any handlers if a
  // concurrent deactivate()/subscription disposal or newer activation won.
  if (
    disposeEpoch !== activationDisposeEpoch ||
    extensionDisposed ||
    activationRequestId !== activationSequence
  ) {
    return;
  }
  activeActivationId = activationRequestId;
  lifecycle = new ServerLifecycle();

  const saveDisposable = vscode.workspace.onWillSaveTextDocument((event) => {
    try {
      const server = activeServer;
      if (!server || !lifecycle || server.finalized) return;
      const config = readConfig();
      const enabled = config.get<unknown>("formatOnSave", true);
      const timeoutMs = config.get<unknown>("formatTimeoutMs", DEFAULT_FORMAT_TIMEOUT_MS);
      const supported = isSupportedLanguage(event.document.languageId);
      const version = event.document.version;
      const decision = decideFormatOnSave(
        enabled === true,
        supported,
        lifecycle,
        true,
        timeoutMs as number,
        version,
      );
      if (!decision.shouldFormat) return;
      // Bound concurrent in-flight LSP requests so a slow server cannot accumulate
      // unlimited pending promises, cancellation tokens, and listeners. Admission
      // check and the counter increment inside `runFormatting` both execute in
      // this synchronous tick before any `await`.
      if (!canStartFormatting(server.activeFormatRequests)) return;

      const generation = lifecycle.state.generation;
      const editPromise = runFormatting(server, event.document, decision.version, decision.timeoutMs, generation);
      event.waitUntil(editPromise);
    } catch {
      // Hostile or malformed save events fail closed without throwing.
    }
  });
  activationHandlers.push(saveDisposable);
  context.subscriptions.push(saveDisposable);

  const restartDisposable = vscode.commands.registerCommand("redblue.restartServer", async () => {
    return enqueue(async () => {
      await stopServer();
      try {
        await startServer(context);
      } catch (error) {
        reportError("server restart failed", error);
      }
    });
  });
  activationHandlers.push(restartDisposable);
  context.subscriptions.push(restartDisposable);
  const previousTeardownDisposable = activationTeardownDisposable;
  const teardownDisposable: vscode.Disposable = {
    dispose: () => {
      if (activeActivationId !== activationRequestId) return;
      activeActivationId = 0;
      disposeEpoch += 1;
      extensionDisposed = true;
      disposeActivationHandlers();
      if (activeServer) cancelPending(activeServer);
      void enqueue(() => stopServer()).catch(() => undefined);
    },
  };
  activationTeardownDisposable = teardownDisposable;
  context.subscriptions.push(teardownDisposable);
  if (previousTeardownDisposable) disposeResource(previousTeardownDisposable);

  try {
    await enqueue(() => startServer(context));
  } catch (error) {
    // Keep activation alive so save/restart handlers remain usable.
    reportError("server start failed", error);
  }
}

export async function deactivate(): Promise<void> {
  disposeEpoch += 1;
  extensionDisposed = true;
  activeActivationId = 0;
  disposeActivationHandlers();
  if (activeServer) cancelPending(activeServer);
  await enqueue(() => stopServer());
  // Wait for any child-process SIGTERM->SIGKILL escalation (including a late
  // cancelled start's child) to finish so the extension host cannot exit while
  // a hostile server is still alive.
  await drainPendingTeardowns();
  if (lifecycle) lifecycle.handle("serverExited");
}

/** Test-only lifecycle snapshot for verifying fail-closed startup state. */
export function __lifecycleSnapshotForTests() {
  return lifecycle?.state;
}

/** Test-only reset of module-level state. */
export function __resetForTests(): void {
  for (const client of Array.from(observedClientRefs.keys())) {
    try {
      detachClientObservedRef(client as LanguageClient);
    } catch {
      // Best-effort detach before dropping registries.
    }
  }
  const staleHandlers = activationHandlers;
  activationHandlers = [];
  for (const handler of staleHandlers) disposeResource(handler);
  activationTeardownDisposable = undefined;
  activeActivationId = 0;
  activationSequence = 0;
  lifecycle = undefined;
  activeServer = undefined;
  operationQueue = Promise.resolve();
  pendingTeardowns.clear();
  extensionDisposed = false;
  disposeEpoch = 0;
  observedProcessRefs = new WeakMap<object, Map<string, ObservedProcessEvent>>();
  observedClientRefs = new Map<object, object>();
}
