export type ServerState = "stopped" | "starting" | "running" | "stopping";
export type ServerEvent = "startRequested" | "serverReady" | "stopRequested" | "serverExited";

export interface ServerSnapshot {
  state: ServerState;
  generation: number;
  exits: number;
}

export const DEFAULT_FORMAT_TIMEOUT_MS = 1000;
export const MAX_FORMAT_TIMEOUT_MS = 60000;
export const DEFAULT_START_TIMEOUT_MS = 10000;
export const MAX_START_TIMEOUT_MS = 120000;
export const DEFAULT_STOP_TIMEOUT_MS = 5000;
export const MAX_STOP_TIMEOUT_MS = 30000;

export const MAX_LSP_EDITS = 10000;
export const MAX_LSP_NEW_TEXT_CHARS = 262144;
export const MAX_LSP_TOTAL_NEW_TEXT_CHARS = 1048576;
export const MAX_SERVER_ARGS = 256;
export const MAX_CONCURRENT_FORMATTING_REQUESTS = 4;
export const MAX_LSP_RESPONSE_BYTES = 4 * 1024 * 1024;
export const MAX_DOCUMENT_LINES = 100000;
export const MAX_DOCUMENT_LINE_LENGTH = 1000000;
export const MAX_DOCUMENT_TOTAL_CHARS = 10000000;
/** Bounded enumeration of machine-scoped configuration inspection records. */
export const MAX_CONFIG_INSPECTION_KEYS = 256;
export const MAX_CONFIG_INSPECTION_PROTOTYPES = 16;

/** Languages registered by the extension and mirrored by modules/VscodeClient.rbl. */
export const SUPPORTED_LANGUAGES = ["redblue", "rbl"] as const;

export function isSupportedLanguage(language: unknown): boolean {
  return typeof language === "string" && (SUPPORTED_LANGUAGES as readonly string[]).includes(language);
}

/** LSP 3.17 position encodings. The client pins UTF-16 (VS Code native). */
export type PositionEncoding = "utf-16" | "utf-8" | "utf-32";
export const PINNED_POSITION_ENCODING: PositionEncoding = "utf-16";

/**
 * Validate the server's negotiated positionEncoding capability. LSP defaults to
 * UTF-16 when the field is absent; any other encoding is rejected because the
 * extension validates and applies edits in UTF-16 code units. Malformed
 * capability objects (including throwing getters) fail closed.
 */
export function validateServerPositionEncoding(capabilities: unknown): PositionEncoding | undefined {
  if (capabilities === undefined || capabilities === null) return PINNED_POSITION_ENCODING;
  if (!isRecord(capabilities)) return undefined;
  try {
    const encoding = capabilities.positionEncoding;
    if (encoding !== undefined) {
      if (encoding !== PINNED_POSITION_ENCODING) return undefined;
    }
    const general = capabilities.general;
    if (general !== undefined) {
      if (!isRecord(general)) return undefined;
      const generalEncoding = general.positionEncoding;
      if (generalEncoding !== undefined) {
        if (generalEncoding !== PINNED_POSITION_ENCODING) return undefined;
      }
      const generalEncodings = general.positionEncodings;
      if (generalEncodings !== undefined) {
        if (!onlyPinnedEncodings(generalEncodings)) return undefined;
      }
    }
    const legacyEncodings = capabilities.positionEncodings;
    if (legacyEncodings !== undefined) {
      if (!onlyPinnedEncodings(legacyEncodings)) return undefined;
    }
  } catch {
    return undefined;
  }
  return PINNED_POSITION_ENCODING;
}

/**
 * Snapshot length once and validate indexed entries, ignoring any custom
 * iterator a hostile array-like may define to hide non-UTF-16 entries.
 */
function onlyPinnedEncodings(encodings: unknown): boolean {
  if (!Array.isArray(encodings)) return false;
  const length = encodings.length;
  if (!Number.isSafeInteger(length) || length === 0 || length > 16) return false;
  for (let i = 0; i < length; i += 1) {
    if (encodings[i] !== PINNED_POSITION_ENCODING) return false;
  }
  // Re-check the declared length after the indexed walk so a hostile array
  // that mutates its shape mid-scan cannot hide a later non-UTF-16 entry.
  if (encodings.length !== length) return false;
  return true;
}

/** Deterministic lifecycle transitions, matching modules/VscodeClient.rbl. */
export class ServerLifecycle {
  private snapshot: ServerSnapshot = { state: "stopped", generation: 0, exits: 0 };

  get state(): ServerSnapshot {
    return { ...this.snapshot };
  }

  handle(event: ServerEvent): ServerSnapshot {
    const next = { ...this.snapshot };
    switch (event) {
      case "startRequested":
        if (next.state === "stopped") next.state = "starting";
        break;
      case "serverReady":
        if (next.state === "starting") {
          next.state = "running";
          next.generation += 1;
        }
        break;
      case "stopRequested":
        if (next.state === "running" || next.state === "starting") next.state = "stopping";
        break;
      case "serverExited":
        if (next.state !== "stopped") {
          next.state = "stopped";
          next.exits += 1;
        }
        break;
    }
    this.snapshot = next;
    return this.state;
  }

  isRunning(): boolean {
    return this.snapshot.state === "running";
  }
}

export interface FormatDecision {
  shouldFormat: boolean;
  reason:
    | "not_save"
    | "disabled"
    | "unsupported_language"
    | "server_not_running"
    | "invalid_timeout"
    | "invalid_version"
    | "format";
  timeoutMs: number;
  version: number;
}

/**
 * Validate and bound a timeout setting. Returns undefined for wrong types,
 * non-finite values, and non-positive values. Valid values are clamped to max.
 */
export function normalizeTimeoutMs(value: unknown, fallback: number, max: number): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  if (!Number.isFinite(fallback) || Math.floor(fallback) <= 0) return undefined;
  if (!Number.isFinite(max) || Math.floor(max) <= 0) return undefined;
  const floored = Math.floor(value);
  if (floored <= 0) return undefined;
  return Math.min(floored, Math.floor(max));
}

export function normalizeDocumentVersion(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  if (!Number.isSafeInteger(value) || value < 0) return undefined;
  return value;
}

/** Fail closed: only an explicitly trusted workspace may spawn a local server. */
export function isTrustedWorkspace(workspace: unknown): boolean {
  try {
    return isRecord(workspace) && workspace.isTrusted === true;
  } catch {
    return false;
  }
}

export interface ConfigInspection {
  defaultValue?: unknown;
  globalValue?: unknown;
  workspaceValue?: unknown;
  workspaceFolderValue?: unknown;
  [key: string]: unknown;
}

export interface ScopedConfig {
  get<T>(key: string, defaultValue: T): T;
  /** Required at runtime as well: missing/throwing inspectors are rejected. */
  inspect(key: string): ConfigInspection | undefined;
}

/**
 * Reject machine-scoped server settings that were overridden in workspace or
 * workspace-folder scope. Repository content must never be able to redirect
 * which executable the extension spawns, even if a host ignores `scope: machine`.
 *
 * Fail-closed contract: throws `${key} must be configured in machine scope only`
 * when `inspect` is missing, non-function, throws, returns a non-record/array/
 * thenable, exposes any workspace* field or accessor, or exceeds enumeration caps.
 */
export function assertMachineScopedConfig(config: unknown, key: string): void {
  // Fail closed: if we cannot inspect the configuration scopes, a workspace
  // override could be hiding behind the unreadable inspector.
  if (!isRecord(config)) {
    throw new Error(`${key} must be configured in machine scope only`);
  }
  let inspect: unknown;
  try {
    inspect = config.inspect;
  } catch {
    throw new Error(`${key} must be configured in machine scope only`);
  }
  if (typeof inspect !== "function") {
    throw new Error(`${key} must be configured in machine scope only`);
  }
  let inspected: unknown;
  try {
    // Invoke through Reflect.apply rather than `inspect.call`: a hostile
    // inspector function can define its own `call` property that returns a
    // clean record while the real inspector reports a workspace override.
    inspected = Reflect.apply(inspect as (...args: unknown[]) => unknown, config, [key]);
  } catch {
    throw new Error(`${key} must be configured in machine scope only`);
  }
  assertMachineScopedInspectionRecord(key, inspected);
}

function configValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  try {
    const aLength = a.length;
    const bLength = b.length;
    if (
      !Number.isSafeInteger(aLength) ||
      aLength !== bLength ||
      aLength < 0 ||
      aLength > MAX_SERVER_ARGS
    ) {
      return false;
    }
    for (let i = 0; i < aLength; i += 1) {
      if (!Object.is(a[i], b[i])) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Clone a configuration value exactly once into plain data. Array entries are
 * read once in bounded index order into a plain array so a getter/Proxy-backed
 * array cannot return clean arguments during validation and attacker-controlled
 * entries when the caller snapshots or spawns later (TOCTOU).
 */
function snapshotConfigValue(key: string, value: unknown): unknown {
  let isArray: boolean;
  try {
    isArray = Array.isArray(value);
  } catch {
    throw new Error(`${key} must be configured in machine scope only`);
  }
  if (!isArray) return value;
  let length: unknown;
  try {
    length = (value as unknown[]).length;
  } catch {
    throw new Error(`${key} must be configured in machine scope only`);
  }
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0) {
    throw new Error(`${key} must be configured in machine scope only`);
  }
  if (length > MAX_SERVER_ARGS + 1) {
    // Distinct sentinel so an unbounded/hostile array can never compare equal
    // to a validated machine candidate and is never traversed beyond bounds.
    return { __redblueInvalidConfigArray: true };
  }
  const snapshot: unknown[] = [];
  try {
    for (let index = 0; index < length; index += 1) {
      snapshot.push((value as unknown[])[index]);
    }
  } catch {
    throw new Error(`${key} must be configured in machine scope only`);
  }
  return snapshot;
}

const MACHINE_SCOPE_CANDIDATE_FIELDS = [
  "globalValue",
  "defaultValue",
  "globalLanguageValue",
  "defaultLanguageValue",
] as const;

const WORKSPACE_SCOPE_FIELDS = [
  "workspaceValue",
  "workspaceFolderValue",
  "workspaceLanguageValue",
  "workspaceFolderLanguageValue",
] as const;

function assertNoInspectionAccessor(key: string, inspected: object, field: PropertyKey): void {
  try {
    let holder: object | null = inspected;
    const seen = new Set<object>();
    let depth = 0;
    while (holder && !seen.has(holder)) {
      if (++depth > MAX_CONFIG_INSPECTION_PROTOTYPES + 1) {
        throw new Error("configuration inspection prototype chain too deep");
      }
      seen.add(holder);
      const descriptor = Reflect.getOwnPropertyDescriptor(holder, field);
      if (descriptor) {
        if (
          ("get" in descriptor || "set" in descriptor) &&
          !(holder === Object.prototype && field === "__proto__")
        ) {
          throw new Error("configuration inspection exposes an accessor field");
        }
        return;
      }
      holder = Object.getPrototypeOf(holder);
    }
  } catch {
    throw new Error(`${key} must be configured in machine scope only`);
  }
}

function readInspectionField(
  key: string,
  inspected: Record<string, unknown>,
  field: string,
): unknown {
  assertNoInspectionAccessor(key, inspected, field);
  try {
    // Read exactly once after descriptor validation; the returned value is
    // snapshotted/cloned by the caller and never re-read from the live record.
    return inspected[field];
  } catch {
    throw new Error(`${key} must be configured in machine scope only`);
  }
}

/**
 * Validate an inspection record and snapshot all fields that participate in
 * machine-scope enforcement exactly once. Accessors on any inspection field
 * (including machine candidates) are rejected, and candidate arrays are cloned
 * so later mutation cannot change the validated value.
 */
function snapshotMachineScopedInspection(key: string, inspected: unknown): Record<string, unknown> {
  if (!isRecord(inspected)) {
    throw new Error(`${key} must be configured in machine scope only`);
  }
  // An async/thenable inspector result is not a valid VS Code inspection
  // record; treating it as an empty record would fail open.
  let thenValue: unknown;
  try {
    thenValue = (inspected as { then?: unknown }).then;
  } catch {
    throw new Error(`${key} must be configured in machine scope only`);
  }
  if (typeof thenValue === "function") {
    throw new Error(`${key} must be configured in machine scope only`);
  }

  const checkedWorkspaceFields = new Map<string, unknown>();
  for (const scope of WORKSPACE_SCOPE_FIELDS) {
    const scopedValue = readInspectionField(key, inspected, scope);
    checkedWorkspaceFields.set(scope, scopedValue);
    if (scopedValue !== undefined) {
      throw new Error(`${key} must be configured in machine scope only`);
    }
  }

  // Reject any workspace-derived inspection field, including future or exotic
  // scope names a host/config shim might expose, including non-enumerable
  // inherited getters that the fixed scope list above would miss.
  // Bound both the key count and the prototype walk so a hostile inspector
  // cannot force unbounded enumeration work before startup fails closed.
  const inspectedKeys = new Set<string>();
  try {
    const addKeys = (candidates: readonly PropertyKey[]): void => {
      // Count every scanned key, including symbols, so a hostile inspector
      // cannot force unbounded enumeration with non-string keys that are then
      // silently skipped.
      let scanned = 0;
      for (const candidate of candidates) {
        scanned += 1;
        if (scanned > MAX_CONFIG_INSPECTION_KEYS) {
          throw new Error("too many configuration inspection fields");
        }
        if (typeof candidate !== "string") continue;
        inspectedKeys.add(candidate);
        if (inspectedKeys.size > MAX_CONFIG_INSPECTION_KEYS) {
          throw new Error("too many configuration inspection fields");
        }
      }
    };
    addKeys(Reflect.ownKeys(inspected));
    let enumerableScanned = 0;
    for (const candidate in inspected) {
      enumerableScanned += 1;
      if (enumerableScanned > MAX_CONFIG_INSPECTION_KEYS) {
        throw new Error("too many configuration inspection fields");
      }
      inspectedKeys.add(candidate);
      if (inspectedKeys.size > MAX_CONFIG_INSPECTION_KEYS) {
        throw new Error("too many configuration inspection fields");
      }
    }
    // Also inspect every prototype in the chain for non-enumerable inherited
    // fields: Reflect.ownKeys/for..in would otherwise miss a hostile inherited
    // scope or accessor and fail open.
    let prototype = Object.getPrototypeOf(inspected);
    const seenPrototypes = new Set<object>();
    let depth = 0;
    while (prototype && !seenPrototypes.has(prototype)) {
      if (++depth > MAX_CONFIG_INSPECTION_PROTOTYPES) {
        throw new Error("configuration inspection prototype chain too deep");
      }
      seenPrototypes.add(prototype);
      addKeys(Object.getOwnPropertyNames(prototype));
      prototype = Object.getPrototypeOf(prototype);
    }
  } catch {
    throw new Error(`${key} must be configured in machine scope only`);
  }

  for (const scopeKey of inspectedKeys) {
    // Real VS Code inspection records expose plain data fields. Fail closed on
    // any accessor field anywhere in the record, not just workspace scopes.
    assertNoInspectionAccessor(key, inspected, scopeKey);
    if (!/^workspace/i.test(scopeKey)) continue;
    const scopedValue = checkedWorkspaceFields.has(scopeKey)
      ? checkedWorkspaceFields.get(scopeKey)
      : readInspectionField(key, inspected, scopeKey);
    if (scopedValue !== undefined) {
      throw new Error(`${key} must be configured in machine scope only`);
    }
  }

  const snapshot: Record<string, unknown> = Object.create(null);
  for (const field of MACHINE_SCOPE_CANDIDATE_FIELDS) {
    const candidate = readInspectionField(key, inspected, field);
    if (candidate !== undefined) {
      snapshot[field] = snapshotConfigValue(key, candidate);
    }
  }
  return snapshot;
}

/**
 * Cross-check a value obtained from `config.get()` against its already
 * validated inspection snapshot. A hostile host shim can otherwise return a
 * clean inspection record and then a workspace-derived value on `get()` (or
 * vice versa), bypassing machine-scope enforcement.
 *
 * Fail-closed contract: when the inspection record has no machine/default
 * candidate, only `undefined` or the explicit fallback passed by the caller is
 * accepted. Any other value without a validated candidate is rejected because
 * an empty/`{ key }` inspection cannot prove machine scope.
 */
function assertMachineScopedSnapshotMatchesValue(
  key: string,
  inspectionSnapshot: Record<string, unknown>,
  valueSnapshot: unknown,
  fallbackProvided: boolean,
  fallbackSnapshot: unknown,
): void {
  let sawMachineCandidate = false;
  for (const field of MACHINE_SCOPE_CANDIDATE_FIELDS) {
    const candidate = inspectionSnapshot[field];
    if (candidate === undefined) continue;
    sawMachineCandidate = true;
    if (configValuesEqual(valueSnapshot, candidate)) return;
  }
  if (sawMachineCandidate) {
    throw new Error(`${key} must be configured in machine scope only`);
  }
  if (valueSnapshot === undefined) return;
  if (fallbackProvided && configValuesEqual(valueSnapshot, fallbackSnapshot)) return;
  throw new Error(`${key} must be configured in machine scope only`);
}

export function assertMachineScopedValueMatchesInspection(
  key: string,
  inspected: unknown,
  value: unknown,
  fallback?: unknown,
): void {
  const inspectionSnapshot = snapshotMachineScopedInspection(key, inspected);
  const valueSnapshot = snapshotConfigValue(key, value);
  const fallbackProvided = arguments.length >= 4;
  const fallbackSnapshot = fallbackProvided
    ? snapshotConfigValue(key, fallback)
    : undefined;
  assertMachineScopedSnapshotMatchesValue(
    key,
    inspectionSnapshot,
    valueSnapshot,
    fallbackProvided,
    fallbackSnapshot,
  );
}

/**
 * Read a machine-scoped configuration value and validate its inspection record
 * exactly once. The value and inspection are snapshotted in the same call so a
 * hostile alternating config cannot pass inspection with a safe value and then
 * substitute a workspace override on a later `get()`. The returned value is
 * the cloned snapshot, never the live host value/array.
 */
export function readMachineScopedConfigValue(
  config: unknown,
  key: string,
  fallback: unknown,
): unknown {
  if (!isRecord(config)) {
    throw new Error(`${key} must be configured in machine scope only`);
  }
  let get: unknown;
  let inspect: unknown;
  try {
    get = config.get;
    inspect = config.inspect;
  } catch {
    throw new Error(`${key} must be configured in machine scope only`);
  }
  if (typeof get !== "function" || typeof inspect !== "function") {
    throw new Error(`${key} must be configured in machine scope only`);
  }
  let rawValue: unknown;
  let inspected: unknown;
  try {
    rawValue = Reflect.apply(get as (...args: unknown[]) => unknown, config, [key, fallback]);
  } catch {
    throw new Error(`${key} must be configured in machine scope only`);
  }
  // Snapshot the live value before invoking inspect(), which is host-controlled
  // code that could mutate a shared backing array.
  const value = snapshotConfigValue(key, rawValue);
  try {
    inspected = Reflect.apply(inspect as (...args: unknown[]) => unknown, config, [key]);
  } catch {
    throw new Error(`${key} must be configured in machine scope only`);
  }
  const inspectionSnapshot = snapshotMachineScopedInspection(key, inspected);
  const fallbackSnapshot = snapshotConfigValue(key, fallback);
  assertMachineScopedSnapshotMatchesValue(
    key,
    inspectionSnapshot,
    value,
    true,
    fallbackSnapshot,
  );
  return value;
}

/**
 * Legacy timeout keys are not declared in package.json: real VS Code returns
 * undefined from inspect() for an unset unregistered key. Snapshot both the
 * live value and inspection exactly once, accept undefined only when both are
 * absent, and never return a live config value/array.
 */
export function readLegacyMachineScopedConfigValue(
  config: unknown,
  key: string,
): unknown {
  if (!isRecord(config)) {
    throw new Error(`${key} must be configured in machine scope only`);
  }
  let get: unknown;
  let inspect: unknown;
  try {
    get = config.get;
    inspect = config.inspect;
  } catch {
    throw new Error(`${key} must be configured in machine scope only`);
  }
  if (typeof get !== "function" || typeof inspect !== "function") {
    throw new Error(`${key} must be configured in machine scope only`);
  }
  let rawValue: unknown;
  let inspected: unknown;
  try {
    rawValue = Reflect.apply(get as (...args: unknown[]) => unknown, config, [key, undefined]);
  } catch {
    throw new Error(`${key} must be configured in machine scope only`);
  }
  const value = snapshotConfigValue(key, rawValue);
  try {
    inspected = Reflect.apply(inspect as (...args: unknown[]) => unknown, config, [key]);
  } catch {
    throw new Error(`${key} must be configured in machine scope only`);
  }
  if (inspected === undefined) {
    if (value !== undefined) {
      throw new Error(`${key} must be configured in machine scope only`);
    }
    return undefined;
  }
  const inspectionSnapshot = snapshotMachineScopedInspection(key, inspected);
  assertMachineScopedSnapshotMatchesValue(key, inspectionSnapshot, value, false, undefined);
  return value;
}

/**
 * Validate an already-obtained inspection snapshot fail-closed. Keeping this
 * separate lets callers that already invoked `inspect()` validate the exact
 * returned snapshot without a second call that a hostile alternating inspector
 * could use to swap a workspace override for a clean record.
 */
export function assertMachineScopedInspectionRecord(key: string, inspected: unknown): void {
  snapshotMachineScopedInspection(key, inspected);
}

/** Bound concurrent in-flight formatting requests per server instance. */
export function canStartFormatting(activeRequests: number): boolean {
  return (
    Number.isSafeInteger(activeRequests) &&
    activeRequests >= 0 &&
    activeRequests < MAX_CONCURRENT_FORMATTING_REQUESTS
  );
}

export interface ValidatedServerConfig {
  command: string;
  args: string[];
  startTimeoutMs: number;
  stopTimeoutMs: number;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) return true;
    if (code === 0x2028 || code === 0x2029) return true;
  }
  return false;
}

/**
 * Reject relative executable paths (for example `./evil`) while allowing bare
 * command names resolved through PATH and absolute executable paths. Path
 * traversal segments are rejected even in absolute paths.
 */
function isSafeServerCommand(command: string): boolean {
  if (command.includes("/") || command.includes("\\")) {
    const absolute = command.startsWith("/") || /^[A-Za-z]:[\\/]/.test(command) || command.startsWith("\\\\");
    if (!absolute) return false;
    const segments = command.split(/[\\/]+/);
    if (segments.some((segment) => segment === "." || segment === "..")) return false;
    return true;
  }
  // Reject option-like names (e.g. `--lsp`) and relative dot segments so
  // spawn(..., { shell: false }) cannot confuse argv[0] with a flag.
  return (
    !command.startsWith("-") &&
    command !== "." &&
    command !== ".." &&
    /^[A-Za-z0-9._+-]+$/.test(command)
  );
}

/** Validate machine-scoped server settings before spawning a process. */
export function validateServerConfig(
  commandRaw: unknown,
  argsRaw: unknown,
  startTimeoutRaw?: unknown,
  stopTimeoutRaw?: unknown,
): ValidatedServerConfig {
  if (typeof commandRaw !== "string") {
    throw new Error("redblue.server.path must be a non-empty string");
  }
  // Bound the scan itself before walking untrusted input character-by-character.
  if (commandRaw.length > 4096) {
    throw new Error("redblue.server.path must be a non-empty string without control characters");
  }
  if (hasControlChars(commandRaw)) {
    throw new Error("redblue.server.path must be a non-empty string without control characters");
  }
  const command = commandRaw.trim();
  if (!command) {
    throw new Error("redblue.server.path must be a non-empty string without control characters");
  }
  if (!isSafeServerCommand(command)) {
    throw new Error("redblue.server.path must be a safe absolute executable path or command name");
  }
  let isArgsArray: boolean;
  try {
    isArgsArray = Array.isArray(argsRaw);
  } catch {
    // A revoked proxy or hostile exotic array-like throws during brand check.
    throw new Error("redblue.server.args must be an array of strings");
  }
  if (!isArgsArray) {
    throw new Error("redblue.server.args must be an array of strings");
  }
  // Snapshot length and index entries directly. A hostile array may define a
  // custom Symbol.iterator that yields more entries than .length, bypassing
  // the MAX_SERVER_ARGS cap if iterated with for..of.
  let argsLength: number;
  try {
    argsLength = (argsRaw as unknown[]).length;
  } catch {
    throw new Error("redblue.server.args must be an array of strings");
  }
  if (!Number.isSafeInteger(argsLength) || argsLength < 0 || argsLength > MAX_SERVER_ARGS) {
    throw new Error("redblue.server.args must be an array of strings");
  }
  const args: string[] = [];
  for (let index = 0; index < argsLength; index += 1) {
    let arg: unknown;
    try {
      arg = (argsRaw as unknown[])[index];
    } catch {
      throw new Error("redblue.server.args entries must be strings without control characters");
    }
    if (typeof arg !== "string" || arg.length > 4096 || hasControlChars(arg)) {
      throw new Error("redblue.server.args entries must be strings without control characters");
    }
    args.push(arg);
  }
  const startTimeoutMs =
    startTimeoutRaw === undefined
      ? DEFAULT_START_TIMEOUT_MS
      : normalizeTimeoutMs(startTimeoutRaw, DEFAULT_START_TIMEOUT_MS, MAX_START_TIMEOUT_MS);
  if (startTimeoutMs === undefined) {
    throw new Error("redblue.server.startTimeoutMs must be a positive finite number");
  }
  const stopTimeoutMs =
    stopTimeoutRaw === undefined
      ? DEFAULT_STOP_TIMEOUT_MS
      : normalizeTimeoutMs(stopTimeoutRaw, DEFAULT_STOP_TIMEOUT_MS, MAX_STOP_TIMEOUT_MS);
  if (stopTimeoutMs === undefined) {
    throw new Error("redblue.server.stopTimeoutMs must be a positive finite number");
  }
  return { command, args, startTimeoutMs, stopTimeoutMs };
}

export function decideFormatOnSave(
  enabled: boolean,
  languageSupported: boolean,
  lifecycle: ServerLifecycle,
  isSave: boolean,
  timeoutMs: number,
  version: number,
): FormatDecision {
  if (!isSave) {
    return {
      shouldFormat: false,
      reason: "not_save",
      timeoutMs: normalizeTimeoutMs(timeoutMs, DEFAULT_FORMAT_TIMEOUT_MS, MAX_FORMAT_TIMEOUT_MS) ?? DEFAULT_FORMAT_TIMEOUT_MS,
      version: normalizeDocumentVersion(version) ?? 0,
    };
  }
  if (enabled !== true) {
    return {
      shouldFormat: false,
      reason: "disabled",
      timeoutMs: normalizeTimeoutMs(timeoutMs, DEFAULT_FORMAT_TIMEOUT_MS, MAX_FORMAT_TIMEOUT_MS) ?? DEFAULT_FORMAT_TIMEOUT_MS,
      version: normalizeDocumentVersion(version) ?? 0,
    };
  }
  if (languageSupported !== true) {
    return {
      shouldFormat: false,
      reason: "unsupported_language",
      timeoutMs: normalizeTimeoutMs(timeoutMs, DEFAULT_FORMAT_TIMEOUT_MS, MAX_FORMAT_TIMEOUT_MS) ?? DEFAULT_FORMAT_TIMEOUT_MS,
      version: normalizeDocumentVersion(version) ?? 0,
    };
  }
  const normalizedTimeout = normalizeTimeoutMs(timeoutMs, DEFAULT_FORMAT_TIMEOUT_MS, MAX_FORMAT_TIMEOUT_MS);
  const normalizedVersion = normalizeDocumentVersion(version);
  if (normalizedTimeout === undefined) {
    return {
      shouldFormat: false,
      reason: "invalid_timeout",
      timeoutMs: DEFAULT_FORMAT_TIMEOUT_MS,
      version: normalizedVersion ?? 0,
    };
  }
  if (normalizedVersion === undefined) {
    return {
      shouldFormat: false,
      reason: "invalid_version",
      timeoutMs: normalizedTimeout,
      version: 0,
    };
  }
  if (!lifecycle.isRunning()) {
    return {
      shouldFormat: false,
      reason: "server_not_running",
      timeoutMs: normalizedTimeout,
      version: normalizedVersion,
    };
  }
  return {
    shouldFormat: true,
    reason: "format",
    timeoutMs: normalizedTimeout,
    version: normalizedVersion,
  };
}

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspTextEdit {
  range: { start: LspPosition; end: LspPosition };
  newText: string;
}

export interface EditValidationResult {
  edits: LspTextEdit[];
  rejected: boolean;
}

export interface DocumentBounds {
  lineCount: number;
  /** UTF-16 code-unit length of each line. */
  lineLengths?: number[];
  /** Optional line text used to reject positions that split surrogate pairs. */
  lineTexts?: string[];
}

/** Hard bounds for harvested document snapshots used by formatting validation. */
export const MAX_HARVESTED_DOCUMENT_LINES = MAX_DOCUMENT_LINES;
export const MAX_HARVESTED_DOCUMENT_LINE_LENGTH = MAX_DOCUMENT_LINE_LENGTH;
export const MAX_HARVESTED_DOCUMENT_TOTAL_CHARS = MAX_DOCUMENT_TOTAL_CHARS;

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  try {
    // Array.isArray throws on a revoked Proxy; fail closed instead of leaking
    // an exception from validation helpers.
    return !Array.isArray(value);
  } catch {
    return false;
  }
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function splitsSurrogatePair(text: string, character: number): boolean {
  if (character <= 0 || character >= text.length) return false;
  return isHighSurrogate(text.charCodeAt(character - 1)) && isLowSurrogate(text.charCodeAt(character));
}

function isValidLineLength(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Validate document bounds supplied with an edit-validation request. */
export function validateDocumentBounds(bounds: unknown): boolean {
  try {
    return isRecord(bounds) && snapshotEditBounds(bounds) !== undefined;
  } catch {
    return false;
  }
}

function isWellFormedUtf16(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (isHighSurrogate(code)) {
      if (i + 1 >= text.length || !isLowSurrogate(text.charCodeAt(i + 1))) return false;
      i += 1;
    } else if (isLowSurrogate(code)) {
      return false;
    }
  }
  return true;
}

/**
 * Bounded harvest of UTF-16 line text/lengths from a VS Code-like document.
 * Enforces hard caps on line count, per-line length, and total characters
 * before calling `lineAt` or allocating harvest arrays, so a hostile
 * `lineCount` cannot force unbounded iteration or memory growth. Returns
 * undefined on any cap violation or hostile/throwing document accessor.
 */
export function harvestDocumentLines(
  document: unknown,
  lineCount: number,
): DocumentBounds | undefined {
  if (
    !Number.isSafeInteger(lineCount) ||
    lineCount < 0 ||
    lineCount > MAX_HARVESTED_DOCUMENT_LINES
  ) {
    return undefined;
  }
  const bounds: DocumentBounds = {
    lineCount,
    lineLengths: [],
    lineTexts: [],
  };
  const lengths = bounds.lineLengths!;
  const texts = bounds.lineTexts!;
  let totalChars = 0;
  try {
    if (!isRecord(document)) return undefined;
    // Snapshot the method once and invoke through Reflect.apply: a hostile
    // own `call`/`bind` property on lineAt must not fake a clean line or skip
    // the real document accessor.
    const lineAt = document.lineAt;
    if (typeof lineAt !== "function") return undefined;
    const harvestLimit = Math.min(lineCount, MAX_HARVESTED_DOCUMENT_LINES);
    for (let line = 0; line < harvestLimit; line += 1) {
      // Defense in depth: never allocate beyond the hard line cap even if a
      // hostile document mutates state during the synchronous walk.
      if (
        texts.length >= MAX_HARVESTED_DOCUMENT_LINES ||
        lengths.length >= MAX_HARVESTED_DOCUMENT_LINES
      ) {
        return undefined;
      }
      const lineObj = Reflect.apply(lineAt as (...args: unknown[]) => unknown, document, [line]);
      const text = lineObj?.text;
      if (typeof text !== "string" || !Number.isSafeInteger(text.length)) return undefined;
      if (text.length > MAX_HARVESTED_DOCUMENT_LINE_LENGTH) return undefined;
      totalChars += text.length;
      if (totalChars > MAX_HARVESTED_DOCUMENT_TOTAL_CHARS) return undefined;
      texts.push(text);
      lengths.push(text.length);
    }
  } catch {
    return undefined;
  }
  if (texts.length !== lineCount || lengths.length !== lineCount) return undefined;
  return bounds;
}

/**
 * Cheap bounded shape check for an LSP formatting response before full edit
 * validation. Rejects oversized arrays/strings without allocating new arrays.
 */
export function isWithinFormattingResponseLimit(raw: unknown): boolean {
  try {
    if (raw === null || raw === undefined) return true;
    if (!Array.isArray(raw)) return false;
    const length = raw.length;
    if (!Number.isSafeInteger(length) || length < 0 || length > MAX_LSP_EDITS) return false;
    let totalChars = 0;
    let previous: LspTextEdit | undefined;
    for (let i = 0; i < length; i += 1) {
      const item = raw[i];
      if (!isRecord(item)) return false;
      // Reject structurally malformed edits here so the extension never
      // harvests document lines for a response that validation would discard.
      const range = item.range;
      if (!isRecord(range)) return false;
      const start = range.start;
      const end = range.end;
      if (!isRecord(start) || !isRecord(end)) return false;
      const positions: LspPosition[] = [];
      for (const position of [start, end]) {
        const line = position.line;
        const character = position.character;
        if (
          typeof line !== "number" ||
          !Number.isSafeInteger(line) ||
          line < 0 ||
          line >= MAX_DOCUMENT_LINES
        ) {
          return false;
        }
        if (
          typeof character !== "number" ||
          !Number.isSafeInteger(character) ||
          character < 0 ||
          character > MAX_DOCUMENT_LINE_LENGTH
        ) {
          return false;
        }
        positions.push({ line, character });
      }
      const [startPos, endPos] = positions as [LspPosition, LspPosition];
      if (comparePositions(startPos, endPos) > 0) return false;
      if (previous !== undefined) {
        // Overlap check also rejects any edit sharing the start of a non-empty
        // replacement, while allowing zero-width inserts before a replacement.
        if (comparePositions(startPos, previous.range.end) < 0) return false;
      }
      const newText = item.newText;
      if (typeof newText !== "string") return false;
      if (!isWellFormedUtf16(newText)) return false;
      if (newText.length > MAX_LSP_NEW_TEXT_CHARS) return false;
      totalChars += newText.length;
      if (totalChars > MAX_LSP_TOTAL_NEW_TEXT_CHARS) return false;
      previous = { range: { start: startPos, end: endPos }, newText };
    }
    // A hostile array may mutate its `length` while indexed entries are being
    // read; fail closed instead of accepting a response whose bounds changed
    // after the cap check.
    if (raw.length !== length) return false;
    return true;
  } catch {
    return false;
  }
}

interface EditBoundsSnapshot {
  lineCount: number;
  lineLengths: number[];
  lineTexts: string[];
}

/**
 * Snapshot and validate bounds once before edit validation so hostile getters
 * cannot pass validation and then mutate values between reads (TOCTOU).
 */
function snapshotEditBounds(bounds: unknown): EditBoundsSnapshot | undefined {
  if (!isRecord(bounds)) return undefined;
  try {
    const lineCount = bounds.lineCount;
    if (
      typeof lineCount !== "number" ||
      !Number.isSafeInteger(lineCount) ||
      lineCount < 0 ||
      lineCount > MAX_DOCUMENT_LINES
    ) {
      return undefined;
    }
    const lineLengths = bounds.lineLengths;
    const lineTexts = bounds.lineTexts;
    if (!Array.isArray(lineLengths) || !Array.isArray(lineTexts)) return undefined;
    if (lineLengths.length !== lineCount || lineTexts.length !== lineCount) return undefined;
    const lengths: number[] = [];
    const texts: string[] = [];
    let totalChars = 0;
    for (let i = 0; i < lineCount; i += 1) {
      const len = lineLengths[i];
      const text = lineTexts[i];
      if (!isValidLineLength(len) || len > MAX_DOCUMENT_LINE_LENGTH) return undefined;
      if (typeof text !== "string" || text.length !== len) return undefined;
      totalChars += len;
      if (totalChars > MAX_DOCUMENT_TOTAL_CHARS) return undefined;
      lengths.push(len);
      texts.push(text);
    }
    // Re-check array lengths after enumeration so a hostile getter that mutates
    // bounds mid-walk cannot bypass the line/total-char caps.
    if (lineLengths.length !== lineCount || lineTexts.length !== lineCount) return undefined;
    return { lineCount, lineLengths: lengths, lineTexts: texts };
  } catch {
    return undefined;
  }
}

function validatePosition(raw: unknown, bounds?: EditBoundsSnapshot): LspPosition | undefined {
  if (!isRecord(raw)) return undefined;
  const line = raw.line;
  const character = raw.character;
  if (
    typeof line !== "number" ||
    !Number.isSafeInteger(line) ||
    line < 0 ||
    line >= MAX_DOCUMENT_LINES
  ) {
    return undefined;
  }
  if (
    typeof character !== "number" ||
    !Number.isSafeInteger(character) ||
    character < 0 ||
    character > MAX_DOCUMENT_LINE_LENGTH
  ) {
    return undefined;
  }
  if (bounds !== undefined) {
    if (line >= bounds.lineCount) return undefined;
    const max = bounds.lineLengths[line];
    const text = bounds.lineTexts[line];
    // Fail closed on malformed bounds (NaN/float/negative/string) so a bad
    // line length cannot bypass the UTF-16 character boundary check.
    if (!isValidLineLength(max) || typeof text !== "string" || text.length !== max) return undefined;
    if (character > max) return undefined;
    // Reject positions that would split a UTF-16 surrogate pair (emoji, etc.).
    if (splitsSurrogatePair(text, character)) return undefined;
  }
  return { line, character };
}

function comparePositions(a: LspPosition, b: LspPosition): number {
  if (a.line !== b.line) return a.line < b.line ? -1 : 1;
  if (a.character !== b.character) return a.character < b.character ? -1 : 1;
  return 0;
}

/**
 * Strictly validate an LSP formatting response. Malformed, out-of-document,
 * overlapping, unsorted, or oversized edit payloads are rejected as a whole
 * rather than partially applied.
 *
 * LSP 3.17 permits multiple zero-width inserts at the same position followed
 * by a single replace/remove beginning at that position; array order defines
 * the insertion order and replacement order. Any edit that overlaps a
 * previous edit or appears after a same-start replacement is rejected.
 */
export function validateLspTextEdits(raw: unknown, bounds?: DocumentBounds): EditValidationResult {
  try {
    return validateLspTextEditsUnsafe(raw, bounds);
  } catch {
    // Hostile objects with throwing getters or proxies fail closed.
    return { edits: [], rejected: true };
  }
}

function validateLspTextEditsUnsafe(raw: unknown, bounds?: DocumentBounds): EditValidationResult {
  // Validate and snapshot bounds before accepting a null/empty payload:
  // malformed bounds must fail closed even when there are no edits to validate.
  let safeBounds: EditBoundsSnapshot | undefined;
  if (bounds !== undefined) {
    safeBounds = snapshotEditBounds(bounds);
    if (!safeBounds) return { edits: [], rejected: true };
  }
  if (raw === null || raw === undefined) return { edits: [], rejected: false };
  if (!Array.isArray(raw)) return { edits: [], rejected: true };
  // Snapshot length once and read entries by index rather than relying on a
  // potentially hostile custom iterator that could hide edits from validation.
  const rawLength = raw.length;
  if (!Number.isSafeInteger(rawLength) || rawLength < 0 || rawLength > MAX_LSP_EDITS) {
    return { edits: [], rejected: true };
  }

  let totalChars = 0;
  const edits: LspTextEdit[] = [];
  for (let index = 0; index < rawLength; index += 1) {
    const item = raw[index];
    if (!isRecord(item)) return { edits: [], rejected: true };
    const range = item.range;
    if (!isRecord(range)) return { edits: [], rejected: true };
    const start = validatePosition(range.start, safeBounds);
    const end = validatePosition(range.end, safeBounds);
    if (!start || !end) return { edits: [], rejected: true };
    if (comparePositions(start, end) > 0) return { edits: [], rejected: true };
    // Snapshot newText once so a hostile getter cannot pass the size cap with a
    // short string and then return oversized text when the edit is recorded.
    const newText = item.newText;
    if (typeof newText !== "string") return { edits: [], rejected: true };
    if (!isWellFormedUtf16(newText)) return { edits: [], rejected: true };
    if (newText.length > MAX_LSP_NEW_TEXT_CHARS) return { edits: [], rejected: true };
    totalChars += newText.length;
    if (totalChars > MAX_LSP_TOTAL_NEW_TEXT_CHARS) return { edits: [], rejected: true };
    const previous = edits.length > 0 ? edits[edits.length - 1] : undefined;
    if (previous && comparePositions(start, previous.range.end) < 0) {
      return { edits: [], rejected: true };
    }
    // LSP 3.17 allows multiple zero-width inserts at the same position,
    // optionally followed by a single replace/remove at that same start.
    // Array order defines insertion order; any edit after the replacement
    // overlaps (start < previous.end) and is rejected above.
    edits.push({ range: { start, end }, newText });
  }
  // Fail closed if a hostile array changed its declared length during the
  // bounded indexed walk.
  if (raw.length !== rawLength) return { edits: [], rejected: true };
  return { edits, rejected: false };
}

export class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}

export class CancelledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CancelledError";
  }
}

export function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
  onTimeout?: () => void,
  maxTimeoutMs: number = MAX_FORMAT_TIMEOUT_MS,
  registerAbort?: (abort: (error?: Error) => void) => void,
): Promise<T> {
  const ms =
    normalizeTimeoutMs(timeoutMs, DEFAULT_FORMAT_TIMEOUT_MS, maxTimeoutMs) ?? DEFAULT_FORMAT_TIMEOUT_MS;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    // Keep the timer referenced so a bare host process cannot exit while a
    // bounded operation is still pending.
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (onTimeout) {
        try {
          onTimeout();
        } catch {
          // Timeout cleanup must not mask the timeout error.
        }
      }
      reject(new TimeoutError(`${label} timed out after ${ms}ms`));
    }, ms);
    if (registerAbort) {
      try {
        registerAbort((error?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(error ?? new CancelledError(`${label} cancelled`));
        });
      } catch {
        // A failing cancellation registration must not break the timeout bound.
      }
    }
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** Maximum bytes accepted for a single LSP message header block. */
export const MAX_LSP_MESSAGE_HEADER_BYTES = 8192;

/** Maximum UTF-16 code units encoded per string stream chunk slice. */
export const MAX_STRING_CHUNK_CHARS = 8192;

/** Initial body-buffer capacity; grows only as frame bytes actually arrive. */
const INITIAL_BODY_CAPACITY = 65536;

/** Minimal readable-stream surface required by BoundedStreamMessageReader. */
export interface ByteReadable {
  on(event: string, listener: (value: any) => void): unknown;
  removeListener?(event: string, listener: (value: any) => void): unknown;
  destroy?(error?: Error): unknown;
}

export interface MessageReaderDisposable {
  dispose(): void;
}

export interface MessageReaderLike {
  onError(listener: (error: Error) => void): MessageReaderDisposable;
  onClose(listener: () => void): MessageReaderDisposable;
  onPartialMessage(listener: (info: { messageToken: number; waitingTime: number }) => void): MessageReaderDisposable;
  listen(callback: (message: unknown) => void): MessageReaderDisposable;
  dispose(): void;
}

function asBytes(chunk: unknown): Uint8Array {
  if (typeof chunk === "string") return new TextEncoder().encode(chunk);
  // Zero-copy view: consume() never mutates the incoming chunk, and buffering
  // is already bounded by the declared Content-Length frame cap. Avoiding a
  // defensive copy prevents a hostile large chunk from doubling memory use.
  // Use ArrayBuffer.isView (cross-realm safe, does not invoke a `buffer` getter
  // on arbitrary duck-typed objects) rather than `instanceof` / `"buffer" in x`.
  if (ArrayBuffer.isView(chunk) && chunk instanceof Uint8Array) return chunk;
  if (
    (ArrayBuffer.isView(chunk) || (typeof chunk === "object" && chunk !== null)) &&
    "buffer" in chunk
  ) {
    // Uint8Array (cross-realm safe via ArrayBuffer.isView + instanceof fallback),
    // DataView / other typed array views, or view-like { buffer, byteOffset, byteLength }:
    // wrap strictly by byteOffset/byteLength so only the view's bytes are parsed.
    const view = chunk as unknown as {
      buffer: unknown;
      byteOffset?: unknown;
      byteLength?: unknown;
    };
    const buffer = view.buffer;
    const isArrayBuffer =
      buffer instanceof ArrayBuffer ||
      (typeof buffer === "object" &&
        buffer !== null &&
        Object.prototype.toString.call(buffer) === "[object ArrayBuffer]");
    if (!isArrayBuffer) {
      throw new Error("unsupported transport chunk");
    }
    const ab = buffer as ArrayBuffer;
    const offset = view.byteOffset ?? 0;
    const length = view.byteLength ?? ab.byteLength - (offset as number);
    if (
      typeof offset !== "number" ||
      typeof length !== "number" ||
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(length) ||
      offset < 0 ||
      length < 0 ||
      offset + length > ab.byteLength
    ) {
      throw new Error("invalid transport chunk view");
    }
    return new Uint8Array(ab, offset, length);
  }
  throw new Error("unsupported transport chunk");
}

function findHeaderSeparator(
  bytes: Uint8Array,
  fromIndex = 0,
): { index: number; length: number } | undefined {
  // Only inspect newly arrived bytes plus the 3-byte overlap needed to detect
  // a separator split across chunks. Rescanning the entire accumulated header
  // on every byte would turn a hostile byte-by-byte header into O(n^2) work.
  for (let i = fromIndex; i + 1 < bytes.length; i += 1) {
    if (bytes[i] === 0x0a && bytes[i + 1] === 0x0a) {
      return { index: i, length: 2 };
    }
    if (
      i + 3 < bytes.length &&
      bytes[i] === 0x0d &&
      bytes[i + 1] === 0x0a &&
      bytes[i + 2] === 0x0d &&
      bytes[i + 3] === 0x0a
    ) {
      return { index: i, length: 4 };
    }
  }
  return undefined;
}

const HEADER_FIELD_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function parseContentLength(headerText: string): number | undefined {
  let length: number | undefined;
  let contentType: string | undefined;
  for (const rawLine of headerText.split(/\r\n|\n/)) {
    if (rawLine === "") continue;
    // Reject obs-fold/continuation lines (leading SP or HTAB) and bare CR/control
    // characters that cause parser-differential header smuggling.
    if (rawLine.startsWith(" ") || rawLine.startsWith("\t")) return undefined;
    const colon = rawLine.indexOf(":");
    if (colon <= 0) return undefined;
    const fieldName = rawLine.slice(0, colon);
    // RFC 7230 §3.5: field-name is a token with no whitespace before the colon.
    if (!HEADER_FIELD_NAME_PATTERN.test(fieldName)) return undefined;
    // RFC 7230 OWS is SP/HTAB only. Using String.prototype.trim() would also
    // strip Unicode whitespace (e.g. NBSP) and allow parser-differential
    // header smuggling between the bounded reader and downstream consumers.
    const value = rawLine.slice(colon + 1).replace(/^[ \t]+|[ \t]+$/g, "");
    for (let i = 0; i < value.length; i += 1) {
      const code = value.charCodeAt(i);
      // LSP headers are ASCII; reject controls, DEL, and obs-text so no
      // non-ASCII whitespace or smuggled bytes can alter framing decisions.
      if (code < 0x20 || code > 0x7e) return undefined;
    }
    const lowerName = fieldName.toLowerCase();
    if (lowerName === "content-length") {
      if (length !== undefined) return undefined;
      // Strict positive decimal without leading zeros ("05") so two parsers
      // cannot disagree on the frame length and desynchronize framing.
      if (!/^[1-9]\d*$/.test(value)) return undefined;
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) return undefined;
      length = parsed;
    } else if (lowerName === "content-type") {
      // Duplicate Content-Type headers enable parser-differential smuggling;
      // LSP 3.17 only permits UTF-8 bodies, so a non-UTF-8 charset must never
      // be silently ignored while the body is decoded as UTF-8.
      if (contentType !== undefined || !isValidContentType(value)) return undefined;
      contentType = value;
    }
  }
  return length;
}

/** Validate an LSP Content-Type header value, rejecting non-UTF-8 charsets. */
function isValidContentType(value: string): boolean {
  const parts = value.split(";");
  const mediaType = (parts[0] ?? "").replace(/^[ \t]+|[ \t]+$/g, "");
  if (!mediaType) return false;
  const seenParams = new Set<string>();
  for (let i = 1; i < parts.length; i += 1) {
    const param = parts[i].replace(/^[ \t]+|[ \t]+$/g, "");
    if (param === "") continue;
    const eq = param.indexOf("=");
    if (eq <= 0) return false;
    const name = param.slice(0, eq).replace(/[ \t]+$/g, "");
    if (!HEADER_FIELD_NAME_PATTERN.test(name)) return false;
    // RFC 9110: parameter names are case-insensitive and must not be repeated.
    const lowerParamName = name.toLowerCase();
    if (seenParams.has(lowerParamName)) return false;
    seenParams.add(lowerParamName);
    let paramValue = param.slice(eq + 1).replace(/^[ \t]+|[ \t]+$/g, "");
    if (paramValue.startsWith('"') && paramValue.endsWith('"') && paramValue.length >= 2) {
      paramValue = paramValue.slice(1, -1);
    } else if (paramValue.includes('"')) {
      return false;
    }
    if (name.toLowerCase() === "charset") {
      const charset = paramValue.toLowerCase();
      if (charset !== "utf-8" && charset !== "utf8") return false;
    }
  }
  return true;
}

/**
 * Bounded LSP framing reader. Enforces the Content-Length frame-size cap
 * *before* JSON.parse materializes a server response, so a hostile server
 * cannot OOM the extension host with an oversized payload.
 */
export class BoundedStreamMessageReader implements MessageReaderLike {
  private readonly errorListeners = new Set<(error: Error) => void>();
  private readonly closeListeners = new Set<() => void>();
  private readonly partialListeners = new Set<(info: { messageToken: number; waitingTime: number }) => void>();
  private readonly maxBytes: number;
  private readonly encoding: string;
  private dataListener: ((chunk: unknown) => void) | undefined;
  private endListener: (() => void) | undefined;
  private errorHandler: ((error: unknown) => void) | undefined;
  private header: Uint8Array = new Uint8Array(0);
  // Body storage is a single growth-bounded frame buffer (capacity never
  // exceeds expectedBody <= maxBytes), not an array of per-chunk views. It
  // grows only as body bytes actually arrive, so a hostile server that declares
  // a large Content-Length and then stalls cannot force an up-front allocation,
  // nor can one streaming a near-cap frame in one-byte chunks force millions of
  // retained subarray objects and OOM the extension host.
  private body: Uint8Array = new Uint8Array(0);
  private bodyBytes = 0;
  private expectedBody = -1;
  private failed = false;
  private listening = false;

  constructor(readable: ByteReadable, maxBytes: number = MAX_LSP_RESPONSE_BYTES, encoding = "utf8") {
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > MAX_LSP_RESPONSE_BYTES) {
      throw new Error("invalid bounded message size limit");
    }
    // LSP 3.17 mandates UTF-8 on the wire. Reject any other label rather than
    // handing an untrusted encoding to TextDecoder (which could fail late or
    // amplify bounded frame bytes into oversized strings).
    if (encoding !== undefined && typeof encoding !== "string") {
      throw new Error("invalid LSP transport encoding: only UTF-8 is supported");
    }
    const normalizedEncoding = (encoding ?? "utf8").toLowerCase();
    if (normalizedEncoding !== "utf8" && normalizedEncoding !== "utf-8") {
      throw new Error("invalid LSP transport encoding: only UTF-8 is supported");
    }
    this.maxBytes = maxBytes;
    this.encoding = normalizedEncoding;
    // Strict (fatal) UTF-8 decoding: LSP 3.17 mandates well-formed UTF-8 on the
    // wire. Non-fatal decoding would silently replace invalid byte sequences
    // (CESU-8 surrogate halves, overlong encodings, truncated multibyte tails)
    // with U+FFFD and deliver altered strings/URIs to JSON.parse instead of
    // failing closed on the encoding violation.
    this.headerDecoder = new TextDecoder("utf-8", { fatal: true });
    this.bodyDecoder = new TextDecoder(normalizedEncoding, { fatal: true });
    this.readable = readable;
  }

  private readonly readable: ByteReadable;
  // Reuse decoders across frames (non-streaming decode() resets internal state
  // on every call) to avoid per-message decoder allocations under load.
  private readonly headerDecoder: TextDecoder;
  private readonly bodyDecoder: TextDecoder;

  get onError() {
    return (listener: (error: Error) => void): MessageReaderDisposable => {
      this.errorListeners.add(listener);
      return { dispose: () => { this.errorListeners.delete(listener); } };
    };
  }

  get onClose() {
    return (listener: () => void): MessageReaderDisposable => {
      this.closeListeners.add(listener);
      return { dispose: () => { this.closeListeners.delete(listener); } };
    };
  }

  get onPartialMessage() {
    return (listener: (info: { messageToken: number; waitingTime: number }) => void): MessageReaderDisposable => {
      this.partialListeners.add(listener);
      return { dispose: () => { this.partialListeners.delete(listener); } };
    };
  }

  private fireError(error: Error): void {
    for (const listener of Array.from(this.errorListeners)) {
      try { listener(error); } catch { /* isolate listener failures */ }
    }
  }

  private fireClose(): void {
    for (const listener of Array.from(this.closeListeners)) {
      try { listener(); } catch { /* isolate listener failures */ }
    }
  }

  private fail(error: Error): void {
    if (this.failed) return;
    this.failed = true;
    this.dispose();
    this.fireError(error);
    // Destroy without passing the error: this reader already surfaced it via
    // fireError, and re-emitting an unhandled stream "error" after detaching
    // our listener could crash the extension host.
    try { this.readable.destroy?.(); } catch { /* best-effort stream teardown */ }
  }

  listen(callback: (message: unknown) => void): MessageReaderDisposable {
    if (this.listening || this.failed) return { dispose: () => undefined };
    this.listening = true;
    this.dataListener = (chunk: unknown) => {
      if (this.failed || !this.listening || this.dataListener !== dataListener) return;
      try {
        if (typeof chunk === "string") {
          // A hostile stream can emit a single arbitrarily large string chunk.
          // Encode and consume it in bounded slices so the temporary byte
          // allocation stays small even before the frame-size cap is reached,
          // without splitting a UTF-16 surrogate pair across slices.
          for (
            let offset = 0;
            offset < chunk.length && this.listening && !this.failed;
          ) {
            let end = Math.min(offset + MAX_STRING_CHUNK_CHARS, chunk.length);
            if (end < chunk.length) {
              const last = chunk.charCodeAt(end - 1);
              // A trailing high surrogate must stay with its low surrogate in
              // the next slice; if backing up by one reaches `offset`, keep both
              // code units together instead of isolating the lone high surrogate.
              if (last >= 0xd800 && last <= 0xdbff) {
                end -= 1;
                if (end === offset) end = offset + 2;
              }
            }
            if (end <= offset) end = offset + 1;
            this.consume(asBytes(chunk.slice(offset, end)), callback);
            offset = end;
          }
        } else {
          this.consume(asBytes(chunk), callback);
        }
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)));
      }
    };
    this.endListener = () => {
      if (this.failed || !this.listening || this.endListener !== endListener) return;
      if (this.header.length > 0 || this.bodyBytes > 0 || this.expectedBody >= 0) {
        this.fail(new Error("truncated LSP frame at end of stream"));
        return;
      }
      this.dispose();
      this.fireClose();
    };
    this.errorHandler = (error: unknown) => {
      if (this.failed || !this.listening || this.errorHandler !== errorHandler) return;
      this.fail(error instanceof Error ? error : new Error(String(error)));
    };
    // Capture the listener functions locally: a synchronous data/error event
    // during attachment may dispose the reader and clear the instance fields
    // before the remaining listeners are installed.
    const dataListener = this.dataListener;
    const endListener = this.endListener;
    const errorHandler = this.errorHandler;
    try {
      // Attach the error listener first so a hostile stream that emits
      // "error" synchronously while the remaining listeners are being
      // installed can never surface as an unhandled EventEmitter crash.
      this.readable.on("error", errorHandler);
      if (this.listening && !this.failed) this.readable.on("data", dataListener);
      if (this.listening && !this.failed) this.readable.on("end", endListener);
      if (this.listening && !this.failed) this.readable.on("close", endListener);
    } catch (error) {
      // A hostile or broken stream that cannot be observed cannot be bounded.
      // Fail closed through the normal error path so the caller does not keep
      // an unbounded reader attached.
      this.fail(error instanceof Error ? error : new Error(String(error)));
    }
    if (!this.listening || this.failed) {
      // A synchronous data/error emission or disposal during listener
      // attachment may have detached the earlier listeners before the later
      // ones were installed; clean up any listeners attached afterwards.
      // Isolate every removal so a hostile removeListener for one event cannot
      // leave listeners for the remaining events attached (leaking callbacks
      // and delivering frames after disposal).
      for (const [event, listener] of [
        ["data", dataListener],
        ["end", endListener],
        ["close", endListener],
        ["error", errorHandler],
      ] as const) {
        this.safeRemoveListener(event, listener);
      }
      this.dispose();
    }
    return { dispose: () => this.dispose() };
  }

  private safeRemoveListener(event: string, listener: ((...args: any[]) => void) | undefined): void {
    if (!listener) return;
    try {
      this.readable.removeListener?.(event, listener);
    } catch {
      // Best-effort listener cleanup; a throwing removeListener for one event
      // must not skip detaching listeners for the remaining events.
    }
  }

  dispose(): void {
    this.listening = false;
    const dataListener = this.dataListener;
    const endListener = this.endListener;
    const errorHandler = this.errorHandler;
    // Clear fields first so re-entrant calls during cleanup are idempotent.
    this.dataListener = undefined;
    this.endListener = undefined;
    this.errorHandler = undefined;
    this.header = new Uint8Array(0);
    this.body = new Uint8Array(0);
    this.bodyBytes = 0;
    this.expectedBody = -1;
    this.safeRemoveListener("data", dataListener);
    this.safeRemoveListener("end", endListener);
    this.safeRemoveListener("close", endListener);
    this.safeRemoveListener("error", errorHandler);
  }

  private consume(chunk: Uint8Array, callback: (message: unknown) => void): void {
    let pending = chunk;
    while (pending.length > 0 && this.listening && !this.failed) {
      if (this.expectedBody < 0) {
        // Only scan up to the header-size bound. A valid small header may
        // arrive in the same chunk as a large (but bounded) JSON body, so the
        // total chunk size must never be used as a header-size check.
        const maxScan = MAX_LSP_MESSAGE_HEADER_BYTES + 4;
        const room = Math.max(0, maxScan - this.header.length);
        const prefixLength = Math.min(pending.length, room);
        const scan = new Uint8Array(this.header.length + prefixLength);
        scan.set(this.header, 0);
        scan.set(pending.subarray(0, prefixLength), this.header.length);
        const sep = findHeaderSeparator(scan, Math.max(0, this.header.length - 3));
        if (sep === undefined) {
          // Allow up to 4 trailing bytes for a separator split across chunks;
          // a separator starting past the header cap is invalid even if its
          // bytes are still arriving one at a time.
          if (this.header.length + pending.length >= maxScan) {
            throw new Error("LSP message header exceeds limit");
          }
          this.header = scan;
          return;
        }
        if (sep.index > MAX_LSP_MESSAGE_HEADER_BYTES) {
          throw new Error("LSP message header exceeds limit");
        }
        const headerText = this.headerDecoder.decode(scan.subarray(0, sep.index));
        const length = parseContentLength(headerText);
        if (length === undefined) {
          throw new Error("LSP message has an invalid or missing Content-Length");
        }
        if (length > this.maxBytes) {
          throw new Error(`LSP message frame exceeds ${this.maxBytes} bytes`);
        }
        const headerEnd = sep.index + sep.length;
        const bodyStartInPending = headerEnd - this.header.length;
        this.expectedBody = length;
        // Do not allocate the declared body length up front: a hostile server
        // can advertise a near-cap frame and send nothing (or one byte),
        // forcing a large allocation before any payload exists.
        this.body = new Uint8Array(0);
        this.bodyBytes = 0;
        this.header = new Uint8Array(0);
        pending = pending.subarray(bodyStartInPending);
        continue;
      }
      const needed = this.expectedBody - this.bodyBytes;
      const take = Math.min(needed, pending.length);
      const targetLength = this.bodyBytes + take;
      if (this.body.length < targetLength) {
        const capacity = Math.min(
          this.expectedBody,
          Math.max(
            targetLength,
            Math.min(this.body.length * 2, this.expectedBody),
            Math.min(INITIAL_BODY_CAPACITY, this.expectedBody),
          ),
        );
        const grown = new Uint8Array(capacity);
        grown.set(this.body.subarray(0, this.bodyBytes), 0);
        this.body = grown;
      }
      this.body.set(pending.subarray(0, take), this.bodyBytes);
      this.bodyBytes = targetLength;
      pending = pending.subarray(take);
      if (this.bodyBytes < this.expectedBody) return;
      const frame = this.body.subarray(0, this.bodyBytes);
      this.expectedBody = -1;
      this.body = new Uint8Array(0);
      this.bodyBytes = 0;
      const parsed = JSON.parse(this.bodyDecoder.decode(frame));
      callback(parsed);
      // A callback may dispose the reader while more frames remain in the same
      // chunk; stop consuming immediately in that case.
      if (!this.listening || this.failed) return;
    }
  }
}
