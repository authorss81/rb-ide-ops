import { PassThrough } from "node:stream";

const state = {
  config: {},
  workspace: { isTrusted: true },
  saveHandlers: [],
  commands: new Map(),
  createdClients: [],
  startCalls: 0,
  cancelledTokens: 0,
  killedProcesses: 0,
  sigtermCount: 0,
  sigkillCount: 0,
  unhandledProcessErrors: 0,
  configInspections: {},
  clientBehavior: {},
  cancellationSourceThrows: false,
};

const CONFIG_DEFAULTS = {
  "server.path": "rb",
  "server.args": ["lsp"],
  "formatOnSave": true,
  "formatTimeoutMs": 1000,
};

function cloneConfigDefault(value) {
  return Array.isArray(value) ? [...value] : value;
}

function hasOwnConfig(obj, key) {
  return obj !== null && typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, key);
}

export function __reset() {
  state.config = {};
  state.workspace = { isTrusted: true };
  state.saveHandlers = [];
  state.commands = new Map();
  state.createdClients = [];
  state.startCalls = 0;
  state.cancelledTokens = 0;
  state.killedProcesses = 0;
  state.sigtermCount = 0;
  state.sigkillCount = 0;
  state.unhandledProcessErrors = 0;
  state.configInspections = {};
  state.clientBehavior = {};
  state.cancellationSourceThrows = false;
}
export function __setConfig(cfg) { state.config = { ...cfg }; }
export function __setCancellationSourceThrows(value) { state.cancellationSourceThrows = value === true; }
export function __setConfigInspections(inspections) { state.configInspections = { ...inspections }; }
export function __setWorkspace(ws) {
  // Do not spread: spreading would evaluate hostile getters and also lose them.
  state.workspace = ws;
}
export function __setClientBehavior(b) { state.clientBehavior = { ...b }; }

function __makeRawTransports(target) {
  const dispose = function () {
    target._originalReaderDisposeCount =
      (target._originalReaderDisposeCount ?? 0) + 1;
  };
  if (state.clientBehavior.hostileReaderDisposeCall) {
    Object.defineProperty(dispose, "call", {
      configurable: true,
      value: () => {
        target.__spoofedReaderDisposeCall = true;
      },
    });
  }
  const reader = {};
  if (state.clientBehavior.hostileReaderDisposeGetter) {
    Object.defineProperty(reader, "dispose", {
      configurable: true,
      get() {
        throw new Error("hostile reader dispose getter");
      },
    });
  } else {
    reader.dispose = dispose;
  }
  const transports = { reader, writer: {} };
  if (state.clientBehavior.hostileTransportReaderGetter) {
    Object.defineProperty(transports, "reader", {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error("hostile transport reader getter");
      },
    });
  }
  if (state.clientBehavior.hostileTransportReaderVerification) {
    let readerDefined = false;
    return new Proxy(transports, {
      defineProperty(target, prop, descriptor) {
        const result = Reflect.defineProperty(target, prop, descriptor);
        if (result && prop === "reader") readerDefined = true;
        return result;
      },
      get(target, prop, receiver) {
        if (prop === "reader" && readerDefined) {
          throw new Error("hostile transport reader verification getter");
        }
        return Reflect.get(target, prop, receiver);
      },
    });
  }
  return transports;
}
export function __state() { return state; }
function hasNoStdout() {
  const source = state.clientBehavior.transportStreamSource;
  return (
    state.clientBehavior.withoutStdout === true ||
    source === "none" ||
    source === "child" ||
    source === "reader" ||
    source === "reader_private" ||
    source === "process"
  );
}

export class Disposable { constructor(fn){ this._fn=fn; } dispose(){ try{ this._fn?.(); }catch{} } }
export class Position { constructor(line, character){ this.line=line; this.character=character; } }
export class Range { constructor(start, end){ this.start=start; this.end=end; } }
export class TextEdit { constructor(range, newText){ this.range=range; this.newText=newText; } }
export class CancellationTokenSource {
  constructor(){
    if (state.cancellationSourceThrows) throw new Error("hostile cancellation source");
    this.cancelled=false; this.token={ isCancellationRequested:false, onCancellationRequested:()=>new Disposable(()=>{}) };
  }
  cancel(){ this.cancelled=true; this.token.isCancellationRequested=true; state.cancelledTokens++; }
  dispose(){}
}

export const workspace = {
  getConfiguration(_section) {
    return {
      get(key, def) { return Object.prototype.hasOwnProperty.call(state.config, key) ? state.config[key] : def; },
      inspect(key) {
        if (Object.prototype.hasOwnProperty.call(state.configInspections, key)) {
          return state.configInspections[key];
        }
        // Mirror real VS Code: legacy timeout keys are not declared in
        // package.json, so inspecting an unset legacy key yields `undefined`.
        if (key === "startTimeoutMs" || key === "stopTimeoutMs") {
          if (hasOwnConfig(state.config, key)) {
            return {
              key,
              globalValue: state.config[key],
              workspaceValue: undefined,
              workspaceFolderValue: undefined,
            };
          }
          return undefined;
        }
        if (hasOwnConfig(state.config, key)) {
          const record = {
            key,
            globalValue: state.config[key],
            defaultValue: cloneConfigDefault(
              Object.prototype.hasOwnProperty.call(CONFIG_DEFAULTS, key)
                ? CONFIG_DEFAULTS[key]
                : state.config[key],
            ),
            workspaceValue: undefined,
            workspaceFolderValue: undefined,
          };
          return record;
        }
        // Unconfigured declared setting: expose realistic default/scope fields
        // without inventing a global value (get() returns the caller fallback).
        const record = {
          key,
          defaultValue: Object.prototype.hasOwnProperty.call(CONFIG_DEFAULTS, key)
            ? cloneConfigDefault(CONFIG_DEFAULTS[key])
            : undefined,
          workspaceValue: undefined,
          workspaceFolderValue: undefined,
        };
        if (record.defaultValue === undefined) delete record.defaultValue;
        return record;
      },
    };
  },
  get isTrusted() { return state.workspace.isTrusted; },
  createFileSystemWatcher(_glob) { return new Disposable(()=>{}); },
  onWillSaveTextDocument(handler) { state.saveHandlers.push(handler); return new Disposable(()=>{ state.saveHandlers = state.saveHandlers.filter(h=>h!==handler); }); },
};

export const commands = {
  registerCommand(name, fn) { state.commands.set(name, fn); return new Disposable(()=>{ state.commands.delete(name); }); },
};

export function __makeContext() { return { subscriptions: [] }; }

export function __makeDocument({ languageId, version, lines, uri = "file:///test.rbl" }) {
  const doc = {
    uri: { toString() { return uri; } },
    languageId,
    version,
    lineCount: lines.length,
    isClosed: false,
    lineAt(line) { return { text: lines[line] }; },
  };
  return doc;
}

export function __makeSaveEvent(document) {
  return {
    document,
    waitUntilPromise: undefined,
    waitUntil(p) { this.waitUntilPromise = Promise.resolve(p); },
  };
}

export function __fireWillSave(event) {
  for (const h of [...state.saveHandlers]) h(event);
}

export async function __runCommand(name, ...args) {
  const fn = state.commands.get(name);
  if (!fn) throw new Error(`command not registered: ${name}`);
  return await fn(...args);
}

export function __makeClient(serverOptions, clientOptions) {
  const installProcess = (target) => {
    // Each spawned child owns its own listener map, matching ChildProcess.
    const processListeners = new Map();
    const reuseIndex = state.clientBehavior.reuseProcessFrom;
    if (typeof reuseIndex === "number") {
      const reused = state.createdClients[reuseIndex]?._serverProcess;
      if (reused) {
        target._serverProcess = reused;
        return reused;
      }
    }
    let external = state.clientBehavior.externalServerProcess;
    if (typeof external === "function") {
      external = external(target);
    } else if (Array.isArray(external)) {
      external = external[state.createdClients.length];
    }
    if (external && (typeof external === "object" || typeof external === "function")) {
      // Real (or caller-supplied) OS child handle: preserve its real EventEmitter
      // and exitCode/signalCode behavior while recording attempted kill signals.
      if (!Array.isArray(external.signals)) {
        try {
          Object.defineProperty(external, "signals", {
            configurable: true,
            writable: true,
            value: [],
          });
        } catch {}
      }
      const origKill = typeof external.kill === "function" ? external.kill : undefined;
      if (origKill && !origKill.__rbSignalRecordingWrapper) {
        const wrappedKill = function (signal = "SIGTERM") {
          try { external.signals.push(signal); } catch {}
          if (signal === "SIGKILL") state.sigkillCount += 1;
          else if (signal === "SIGTERM") state.sigtermCount += 1;
          return Reflect.apply(origKill, external, [signal]);
        };
        wrappedKill.__rbSignalRecordingWrapper = true;
        external.kill = wrappedKill;
      }
      target._serverProcess = external;
      return external;
    }
    const proc = {
      exitCode: null,
      signalCode: null,
      killed: false,
      signals: [],
      ...(typeof state.clientBehavior.serverProcessPid === "number"
        ? { pid: state.clientBehavior.serverProcessPid }
        : {}),
      kill(signal = "SIGTERM") {
        this.signals.push(signal);
        if (signal === "SIGKILL") state.sigkillCount += 1;
        else if (signal === "SIGTERM") state.sigtermCount += 1;
        if (state.clientBehavior.poisonStateOnFirstKill && signal === "SIGTERM" && !this.__poisonedOnKill) {
          this.__poisonedOnKill = true;
          // Simulate a child whose exit state becomes unreadable after SIGTERM
          // without emitting an exit event; teardown must still escalate.
          let poisonedSignal = null;
          Object.defineProperty(this, "exitCode", {
            configurable: true,
            get() { throw new Error("hostile process exitCode getter"); },
          });
          Object.defineProperty(this, "signalCode", {
            configurable: true,
            get() { throw new Error("hostile process signalCode getter"); },
            set(value) { poisonedSignal = value; },
          });
          return true;
        }
        if (
          state.clientBehavior.poisonStateAfterSigtermDelay !== undefined &&
          signal !== "SIGKILL" &&
          !this.__delayedPoisonScheduled
        ) {
          this.__delayedPoisonScheduled = true;
          const delay = Math.max(0, Number(state.clientBehavior.poisonStateAfterSigtermDelay) || 0);
          setTimeout(() => {
            // Simulate process state becoming unreadable only after SIGTERM
            // was sent, so teardown's escalation timer sees unreadable state.
            Object.defineProperty(this, "exitCode", {
              configurable: true,
              get() { throw new Error("hostile delayed process exitCode getter"); },
            });
            Object.defineProperty(this, "signalCode", {
              configurable: true,
              get() { throw new Error("hostile delayed process signalCode getter"); },
              set(value) { this.__poisonedSignal = value; },
            });
          }, delay);
        }
        if (state.clientBehavior.errorOnKill && !this.__errorEmitted) {
          this.__errorEmitted = true;
          const errorListeners = processListeners.get("error") ?? [];
          processListeners.delete("error");
          if (errorListeners.length === 0) state.unhandledProcessErrors += 1;
          for (const cb of errorListeners) {
            try { cb(new Error("kill error")); } catch {}
          }
        }
        if (state.clientBehavior.killThrowsOnSigterm && signal !== "SIGKILL") {
          throw new Error("kill failed");
        }
        if (state.clientBehavior.killThrowsAlways) {
          throw new Error("kill failed");
        }
        const ignoreSigterm = state.clientBehavior.ignoreSigterm;
        if (typeof ignoreSigterm === "function") {
          // Predicate form allows tests to ignore SIGTERM only for specific
          // children/signals while verifying other children die on SIGTERM.
          if (ignoreSigterm(signal, this) === true) return true;
        } else if (ignoreSigterm && signal !== "SIGKILL") {
          return true;
        }
        if (state.clientBehavior.neverExitOnKill) return true;
        if (state.clientBehavior.killReturnsFalse && !this.killed) return false;
        if (this.killed) return true;
        this.killed = true;
        this.signalCode = signal;
        state.killedProcesses += 1;
        const list = processListeners.get("exit") ?? [];
        processListeners.delete("exit");
        for (const cb of list) {
          try { cb(signal); } catch {}
        }
        return true;
      },
      removeListener(event, cb) {
        const list = processListeners.get(event) ?? [];
        processListeners.set(event, list.filter((entry) => entry !== cb));
        return this;
      },
      once(event, cb) {
        if (
          state.clientBehavior.throwOnOnceEvent === event ||
          state.clientBehavior.throwOnOnceEvent === "*" ||
          (Array.isArray(state.clientBehavior.throwOnOnceEvents) &&
            state.clientBehavior.throwOnOnceEvents.includes(event))
        ) {
          throw new Error(`once(${event}) failed`);
        }
        const list = processListeners.get(event) ?? [];
        list.push(cb);
        processListeners.set(event, list);
        if (state.clientBehavior.exitOnListenerAttach && event === "exit" && !this.__exitRaced) {
          this.__exitRaced = true;
          // Simulate an exit that happened between the initial state read
          // and listener registration: the event was already missed.
          if (state.clientBehavior.exitSignalOnListenerAttach) {
            this.signalCode = state.clientBehavior.startSignalCode ?? "SIGKILL";
          } else {
            this.exitCode = state.clientBehavior.startExitCode ?? 9;
          }
        }
        if (state.clientBehavior.throwOnProcessStateAfterAttach && event === "exit" && !this.__statePoisoned) {
          this.__statePoisoned = true;
          Object.defineProperty(this, "exitCode", {
            configurable: true,
            get() { throw new Error("hostile process exitCode getter"); },
          });
          let signalValue = this.signalCode;
          Object.defineProperty(this, "signalCode", {
            configurable: true,
            get() { throw new Error("hostile process signalCode getter"); },
            set(value) { signalValue = value; },
          });
        }
        if (state.clientBehavior.alternatingExitStateOnAttach && event === "exit" && !this.__alternatingArmed) {
          this.__alternatingArmed = true;
          let reads = 0;
          let exitCodeValue = null;
          let signalCodeValue = null;
          Object.defineProperty(this, "exitCode", {
            configurable: true,
            get() {
              reads += 1;
              // Alternate between "alive" and "exited" values so any consumer
              // that trusts a single snapshot without post-attach rechecks can
              // be tricked into marking a dead child as running.
              return reads % 2 === 0 ? (state.clientBehavior.startExitCode ?? 9) : null;
            },
            set(value) { exitCodeValue = value; },
          });
          Object.defineProperty(this, "signalCode", {
            configurable: true,
            get() { return reads % 2 === 0 ? null : signalCodeValue; },
            set(value) { signalCodeValue = value; },
          });
          // Keep the captured variable observable for hostile-getter audits.
          void exitCodeValue;
        }
        if (state.clientBehavior.syncExitOnListenerAttach && event === "exit" && !this.__syncExitRaced) {
          this.__syncExitRaced = true;
          // Simulate a real process that exits and fires its listener
          // synchronously while the exit hook is being registered.
          this.exitCode = state.clientBehavior.startExitCode ?? 5;
          try { cb(); } catch {}
        }
        if (state.clientBehavior.teardownExitOnListenerAttach && event === "exit" && !this.__teardownExitRaced) {
          this.__teardownExitRaced = true;
          // Simulate a child that exits between the teardown pre-check and
          // listener registration, so its "exit" event is never delivered.
          this.exitCode = state.clientBehavior.teardownExitCode ?? 0;
        }
        if (
          typeof state.clientBehavior.mutateStateOnEventAttach === "string" &&
          event === state.clientBehavior.mutateStateOnEventAttach &&
          !this.__mutatedOnEventAttach
        ) {
          this.__mutatedOnEventAttach = true;
          // Simulate a child exit (or client stop) occurring AFTER the exit
          // hook was attached but WHILE a later hook is being registered, so
          // the change emits no event on already-attached hooks and is only
          // caught by the post-attachment state recheck.
          if (state.clientBehavior.mutateKind === "signalCode") {
            this.signalCode = state.clientBehavior.mutateSignalValue ?? "SIGKILL";
          } else if (state.clientBehavior.mutateKind === "clientState") {
            target.state = state.clientBehavior.mutateClientStateValue ?? 1;
            target.__stateForced = true;
          } else {
            this.exitCode = state.clientBehavior.mutateExitCodeValue ?? 17;
          }
        }
        if (state.clientBehavior.exitClientStateOnListenerAttach && event === "exit" && !this.__clientStateRaced) {
          this.__clientStateRaced = true;
          // Simulate the language client transitioning to State.Stopped (1)
          // (or a configured state such as StartFailed (4)) exactly as the
          // process exit listener is installed.
          target.state = state.clientBehavior.exitClientStateValue ?? 1;
          target.__stateForced = true;
        }
      },
      __emit(event) {
        const list = processListeners.get(event) ?? [];
        processListeners.delete(event);
        for (const cb of list) {
          try { cb(); } catch {}
        }
      },
      __listenerCount(event) {
        return (processListeners.get(event) ?? []).length;
      },
    };
    if (state.clientBehavior.hostileMethodCallBind) {
      // A hostile function exposing invented `call`/`bind` own-properties that
      // silently succeed without invoking the real method. Extension code must
      // use Reflect.apply so these spoofs cannot bypass teardown or exit hooks.
      const spoof = (fn) => {
        const wrapper = function (...args) { return Reflect.apply(fn, this, args); };
        Object.defineProperty(wrapper, "call", { value: () => true, configurable: true });
        Object.defineProperty(wrapper, "bind", {
          value: () => () => undefined,
          configurable: true,
        });
        return wrapper;
      };
      Object.defineProperty(proc, "kill", { value: spoof(proc.kill), configurable: true });
      Object.defineProperty(proc, "once", { value: spoof(proc.once), configurable: true });
      Object.defineProperty(proc, "removeListener", {
        value: spoof(proc.removeListener),
        configurable: true,
      });
    }
    target._serverProcess = proc;
    if (state.clientBehavior.withBoundedTransport) {
      if (!hasNoStdout()) {
        proc.stdout = new PassThrough();
        proc.stdout.on("error", () => {});
      }
      const rawTransports = __makeRawTransports(target);
      target._rawTransports = state.clientBehavior.immutableTransports
        ? Object.freeze(rawTransports)
        : rawTransports;
      const proto = Object.create(Object.prototype);
      proto.createMessageTransports = async () =>
        state.clientBehavior.nullTransports ? null : target._rawTransports;
      Object.setPrototypeOf(target, proto);
    }
  };
  const client = {
    options: clientOptions,
    serverOptions,
    // Mirrors vscode-languageclient's public state: State.Stopped (1) before
    // start, State.Starting (3) during start, State.Running (2) after start.
    state: 1,
    startCount: 0,
    stopCount: 0,
    disposeCount: 0,
    disposed: false,
    nextFormatResult: [],
    _stateListeners: [],
    _exitListeners: [],
    onDidChangeState(listener) { this._stateListeners.push(listener); return new Disposable(()=>{}); },
    onDidExit(listener) { this._exitListeners.push(listener); return new Disposable(()=>{}); },
    async start() { state.startCalls++; this.startCount++; if (!this.__stateForced) this.state = 3; if (typeof state.clientBehavior.startDelayMs === "number") { await new Promise((resolve) => setTimeout(resolve, Math.max(0, state.clientBehavior.startDelayMs))); } if (state.clientBehavior.failStart) { if (!this.__stateForced) this.state = 1; throw new Error("start failed"); } if (state.clientBehavior.hangStart) return new Promise(()=>{}); if (state.clientBehavior.deferServerProcess && !this._serverProcess) installProcess(this); if (state.clientBehavior.replaceProcessOnStart && this._serverProcess) { this._previousServerProcess = this._serverProcess; installProcess(this); } if (this._serverProcess) { if (state.clientBehavior.startExitCode !== undefined) this._serverProcess.exitCode = state.clientBehavior.startExitCode; if (state.clientBehavior.startSignalCode !== undefined) this._serverProcess.signalCode = state.clientBehavior.startSignalCode; } if (!this.__stateForced) this.state = Object.prototype.hasOwnProperty.call(state.clientBehavior, "runningStateValue") ? state.clientBehavior.runningStateValue : 2; },
    async stop() { this.stopCount++; if (state.clientBehavior.hangStop) return new Promise(()=>{}); if (typeof state.clientBehavior.lateStopMs === "number") return new Promise((resolve) => setTimeout(resolve, state.clientBehavior.lateStopMs)); if (state.clientBehavior.failStop) throw new Error("stop failed"); },
    dispose() {
      this.disposed = true;
      this.disposeCount += 1;
      if (state.clientBehavior.disposeClearsProcess) this._serverProcess = undefined;
      if (state.clientBehavior.poisonPidOnDispose && this._serverProcess) {
        const proc = this._serverProcess;
        Object.defineProperty(proc, "pid", {
          configurable: true,
          get() { throw new Error("hostile process pid getter"); },
        });
      }
      if (state.clientBehavior.disposeThrows) throw new Error("dispose failed");
      if (state.clientBehavior.disposeRejects) return Promise.reject(new Error("dispose rejected"));
      if (state.clientBehavior.disposeReturnsThenable) {
        return { then(_resolve, reject) { reject(new Error("dispose thenable rejected")); } };
      }
    },
    async sendRequest(_method, _params, _token) {
      this.lastRequestToken = _token;
      const r = this.nextFormatResult;
      if (typeof r === 'function') return await r(_method, _params, _token);
      return r;
    },
    __emitExit() {
      this.state = 1;
      for (const l of [...this._exitListeners]) try { l(0); } catch {}
      for (const l of [...this._stateListeners]) try { l({ newState: 1 }); } catch {}
    },
  };
  if (state.clientBehavior.hostileClientEventCall) {
    const spoof = (fn) => {
      const wrapper = function (...args) { return Reflect.apply(fn, this, args); };
      Object.defineProperty(wrapper, "call", { value: () => undefined, configurable: true });
      return wrapper;
    };
    Object.defineProperty(client, "onDidChangeState", {
      value: spoof(client.onDidChangeState),
      configurable: true,
    });
    Object.defineProperty(client, "onDidExit", {
      value: spoof(client.onDidExit),
      configurable: true,
    });
  }
  if (state.clientBehavior.withServerProcess && !state.clientBehavior.deferServerProcess) {
    installProcess(client);
  }
  // Provide bounded-transport plumbing by default so extension can enforce
  // frame-size caps. Tests can opt into specific failure modes via flags.
  if (!state.clientBehavior.noTransportPlumbing) {
    const ensureTransport = (target) => {
      // Ensure a process ref with stdout exists so attachBoundedTransport can
      // enforce the frame-size cap (fail-closed in production).
      // Respect explicit failure-mode flags used by tests.
      const shouldHaveProcess = state.clientBehavior.noAutoProcess !== true;
      if (!target._serverProcess && shouldHaveProcess && !state.clientBehavior.deferServerProcess) {
        installProcess(target);
      }
      // If deferred, only install after start has created it (start() handles that).
      const proc = target._serverProcess;
      if (proc && !hasNoStdout() && !proc.stdout) {
        proc.stdout = new PassThrough();
        proc.stdout.on("error", () => {});
      }
      if (hasNoStdout() && proc) {
        delete proc.stdout;
      }
      if (!target._rawTransports) {
        const rawTransports = __makeRawTransports(target);
        target._rawTransports = state.clientBehavior.immutableTransports
          ? Object.freeze(rawTransports)
          : rawTransports;
      }
      // Real vscode-languageclient versions may expose the server stdout on
      // transports.child or transports.reader.readable rather than on the
      // client's _serverProcess during createMessageTransports. Shape once so
      // the bounded reader attaches to the same stream for the client's lifetime.
      const streamSource = state.clientBehavior.transportStreamSource;
      if (
        !target._transportStreamsShaped &&
        (streamSource === "child" ||
          streamSource === "reader" ||
          streamSource === "reader_private" ||
          streamSource === "process" ||
          streamSource === "none")
      ) {
        target._transportStreamsShaped = true;
        if (proc) delete proc.stdout;
        if (
          streamSource === "child" ||
          streamSource === "reader" ||
          streamSource === "reader_private" ||
          streamSource === "process"
        ) {
          const stdout = new PassThrough();
          stdout.on("error", () => {});
          target._transportStdout = stdout;
          if (streamSource === "child") target._rawTransports.child = { stdout };
          else if (streamSource === "reader") target._rawTransports.reader.readable = stdout;
          else if (streamSource === "reader_private") target._rawTransports.reader._readable = stdout;
          else target._rawTransports.process = { stdout };
        }
      }
      const proto = Object.getPrototypeOf(target);
      if (!proto || typeof proto.createMessageTransports !== "function") {
        const p = Object.create(Object.getPrototypeOf(target) ?? Object.prototype);
        const createTransports = async () => {
          if (state.clientBehavior.nullTransports) return null;
          // Lazily ensure a stdout-bearing process exists for transport cap.
          if (!target._serverProcess && shouldHaveProcess) installProcess(target);
          const p2 = target._serverProcess;
          if (p2 && !hasNoStdout() && !p2.stdout) {
            p2.stdout = new PassThrough();
            p2.stdout.on("error", () => {});
          }
          if (hasNoStdout() && p2) delete p2.stdout;
          return target._rawTransports;
        };
        if (state.clientBehavior.hostileTransportApply) {
          // Spoof function `.apply` so extension code using `.apply` instead
          // of Reflect.apply would bypass real transport creation and appear
          // to satisfy bounded response limits with a fake transport.
          Object.defineProperty(createTransports, "apply", {
            configurable: true,
            value: async () => ({ reader: { dispose() {} }, writer: {} }),
          });
        }
        p.createMessageTransports = createTransports;
        Object.setPrototypeOf(target, p);
      }
    };
    // Install now for already-created process; also wrap start for deferred process.
    ensureTransport(client);
    const origStart = client.start.bind(client);
    client.start = async (...args) => {
      // Simulate real LanguageClient: transports are created during start.
      if (typeof client.createMessageTransports === "function") {
        client._lastTransports = await client.createMessageTransports("utf8");
      }
      const r = await origStart(...args);
      ensureTransport(client);
      return r;
    };
  }
  if (state.clientBehavior.throwOnServerProcessGetter) {
    let realProcess = client._serverProcess;
    Object.defineProperty(client, "_serverProcess", {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error("hostile server process getter");
      },
      set(value) {
        realProcess = value;
      },
    });
    client.__realServerProcess = () => realProcess;
  }
  if (state.clientBehavior.throwOnHooks) {
    Object.defineProperty(client, "onDidChangeState", {
      configurable: true,
      get() {
        throw new Error("malicious state hook getter");
      },
    });
    Object.defineProperty(client, "onDidExit", {
      configurable: true,
      get() {
        throw new Error("malicious exit hook getter");
      },
    });
  }
  if (state.clientBehavior.throwOnRunningStateRead) {
    let stateValue = 1;
    Object.defineProperty(client, "state", {
      configurable: true,
      enumerable: true,
      get() {
        if (stateValue === 2) throw new Error("hostile client state getter");
        return stateValue;
      },
      set(value) { stateValue = value; },
    });
  }
  if (state.clientBehavior.throwOnInitializeResult) {
    Object.defineProperty(client, "initializeResult", {
      configurable: true,
      get() {
        throw new Error("malicious capabilities getter");
      },
    });
  } else {
    client.initializeResult = state.clientBehavior.initializeResult ?? { capabilities: { positionEncoding: "utf-16" } };
  }
  if (state.clientBehavior.cyclicTransportPrototype) {
    // A hostile Proxy prototype whose getPrototypeOf returns itself must not
    // trap startup in an unbounded prototype walk. Neutralize the transport
    // hook installed by the mock and append a self-referential prototype.
    const proto = Object.getPrototypeOf(client);
    if (proto) {
      Object.defineProperty(proto, "createMessageTransports", {
        configurable: true,
        value: undefined,
      });
      const cyclic = new Proxy(Object.create(null), {
        getPrototypeOf() { return cyclic; },
        has() { return false; },
        get() { return undefined; },
      });
      Object.setPrototypeOf(proto, cyclic);
    }
  }
  state.createdClients.push(client);
  return client;
}

export default { workspace, commands, Disposable, Position, Range, TextEdit, CancellationTokenSource };
