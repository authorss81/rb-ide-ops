import { register } from 'node:module';

export function createVscodeMock(overrides = {}) {
  const state = {
    workspaceConfigValues: {
      'server.path': 'rb',
      'server.args': ['lsp'],
      'server.startTimeoutMs': 10000,
      'server.stopTimeoutMs': 5000,
      'formatOnSave': true,
      'formatTimeoutMs': 1000,
      ...(overrides.config ?? {}),
    },
    workspaceConfigInspect: overrides.inspect ?? {},
    isTrusted: overrides.isTrusted ?? true,
    registeredCommands: new Map(),
    saveHandlers: [],
    createdWatchers: [],
    createdClients: [],
    shownErrors: [],
    shownWarnings: [],
    clientBehavior: overrides.clientBehavior ?? {},
    clientInitializeResult: overrides.clientInitializeResult,
  };

  class Disposable { constructor(fn=()=>{}) { this._fn=fn; this.disposed=false; } dispose(){ if(this.disposed) return; this.disposed=true; this._fn(); } }
  class Position { constructor(line, character){ if(!Number.isInteger(line)||!Number.isInteger(character)||line<0||character<0) throw new Error(`Invalid Position(${line},${character})`); this.line=line; this.character=character; } }
  class Range { constructor(start,end){ this.start=start; this.end=end; } }
  class TextEdit { constructor(range,newText){ this.range=range; this.newText=newText; } static replace(range,newText){ return new TextEdit(range,newText); } }
  class CancellationTokenSource {
    constructor(){ this.cancelled=false; this._listeners=[]; this.token={ isCancellationRequested:false, onCancellationRequested:(fn)=>{ this._listeners.push(fn); return new Disposable(()=>{ const i=this._listeners.indexOf(fn); if(i>=0) this._listeners.splice(i,1); }); } }; }
    cancel(){ if(this.cancelled) return; this.cancelled=true; this.token.isCancellationRequested=true; for(const fn of [...this._listeners]) try{ fn(); } catch {} }
    dispose(){ this._listeners.length = 0; }
  }

  const CONFIG_DEFAULTS = {
    'server.path': 'rb',
    'server.args': ['lsp'],
    'formatOnSave': true,
    'formatTimeoutMs': 1000,
  };
  const cloneDefault = (value) => Array.isArray(value) ? [...value] : value;
  function makeConfig(values) {
    return {
      get(key, def) { return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : def; },
      inspect(key) {
        if (Object.prototype.hasOwnProperty.call(state.workspaceConfigInspect, key)) {
          return state.workspaceConfigInspect[key];
        }
        if (key === 'startTimeoutMs' || key === 'stopTimeoutMs') {
          if (Object.prototype.hasOwnProperty.call(values, key)) {
            return { key, globalValue: values[key], workspaceValue: undefined, workspaceFolderValue: undefined };
          }
          return undefined;
        }
        const hasValue = Object.prototype.hasOwnProperty.call(values, key);
        if (!hasValue && !Object.prototype.hasOwnProperty.call(CONFIG_DEFAULTS, key)) {
          return { key, workspaceValue: undefined, workspaceFolderValue: undefined };
        }
        const record = {
          key,
          workspaceValue: undefined,
          workspaceFolderValue: undefined,
        };
        if (hasValue) {
          record.globalValue = values[key];
          record.defaultValue = cloneDefault(
            Object.prototype.hasOwnProperty.call(CONFIG_DEFAULTS, key)
              ? CONFIG_DEFAULTS[key]
              : values[key],
          );
        }
        return record;
      },
    };
  }

  const vscode = {
    workspace: {
      get isTrusted() { return state.isTrusted; },
      workspaceFolders: [{ uri: { fsPath: '/ws' } }],
      getConfiguration() { return makeConfig(state.workspaceConfigValues); },
      createFileSystemWatcher(glob) { const w={glob, disposed:false, dispose(){ this.disposed=true; }}; state.createdWatchers.push(w); return w; },
      onWillSaveTextDocument(handler) { state.saveHandlers.push(handler); return new Disposable(() => { const i=state.saveHandlers.indexOf(handler); if(i>=0) state.saveHandlers.splice(i,1); }); },
    },
    window: {
      showErrorMessage(msg) { state.shownErrors.push(String(msg)); },
      showWarningMessage(msg) { state.shownWarnings.push(String(msg)); },
    },
    commands: {
      registerCommand(name, fn) { state.registeredCommands.set(name, fn); return new Disposable(() => state.registeredCommands.delete(name)); },
      async executeCommand(name, ...args) { const fn = state.registeredCommands.get(name); if (!fn) throw new Error(`unknown command ${name}`); return await fn(...args); },
    },
    CancellationTokenSource,
    Position, Range, TextEdit, Disposable,
  };

  class LanguageClient {
    constructor(id, name, serverOptions, clientOptions) {
      this.id=id; this.name=name; this.serverOptions=serverOptions; this.clientOptions=clientOptions;
      this._state = 1; // stopped
      this._stateListeners = [];
      this._exitListeners = [];
      this.initializeResult = state.clientInitializeResult ?? { capabilities: { positionEncoding: 'utf-16' } };
      this.startCalls = 0; this.stopCalls = 0; this.disposeCalls = 0;
      this.sentRequests = [];
      this.behavior = { ...(state.clientBehavior ?? {}) };
      const procListeners = new Map();
      const removeProcListener = (event, fn) => {
        const list = procListeners.get(event);
        if (!list) return;
        procListeners.set(event, list.filter((entry) => entry !== fn && entry.listener !== fn));
      };
      const emitProc = (event, ...args) => {
        const list = [...(procListeners.get(event) ?? [])];
        for (const fn of list) {
          try { fn(...args); } catch {}
        }
      };
      const behavior = this.behavior;
      this._serverProcess = {
        exitCode: null, signalCode: null, killed: false, signals: [],
        kill(signal = 'SIGTERM') {
          this.signals.push(signal);
          const ignore = behavior.ignoreSigterm;
          if (typeof ignore === 'function') {
            if (ignore(signal, this) === true) return true;
          } else if (ignore && signal !== 'SIGKILL') return true;
          if (behavior.neverExitOnKill) return true;
          if (this.killed) return true;
          this.killed = true;
          this.signalCode = signal;
          emitProc('exit', null, signal);
          emitProc('close', null, signal);
          return true;
        },
        on(event, cb) {
          // Keep persistent and one-shot listeners in one registry so
          // removeListener and __listenerCount stay consistent.
          if (!procListeners.has(event)) procListeners.set(event, []);
          procListeners.get(event).push(cb);
          return this;
        },
        once(event, cb) {
          if (!procListeners.has(event)) procListeners.set(event, []);
          const wrapper = (...args) => {
            removeProcListener(event, wrapper);
            cb(...args);
          };
          wrapper.listener = cb;
          procListeners.get(event).push(wrapper);
          return this;
        },
        removeListener(event, cb) {
          removeProcListener(event, cb);
          return this;
        },
        __listenerCount(event) { return (procListeners.get(event) ?? []).length; },
        emit(event, ...args) {
          // Node ChildProcess sets exitCode/signalCode BEFORE emitting 'exit'.
          if (event === 'exit' && this.exitCode === null && this.signalCode === null) this.exitCode = 0;
          emitProc(event, ...args);
        },
        stdout: { on(){}, removeListener(){}, destroy(){} },
      };
      state.createdClients.push(this);
    }
    async createMessageTransports(_encoding) {
      return { reader: { dispose() {} }, writer: {} };
    }
    get state() { return this._state; }
    onDidChangeState(listener) { this._stateListeners.push(listener); return new Disposable(); }
    onDidExit(listener) { this._exitListeners.push(listener); return new Disposable(); }
    async start() {
      this.startCalls++;
      if (this.behavior.startDelayMs) await new Promise(r => setTimeout(r, this.behavior.startDelayMs));
      if (this.behavior.startThrow) throw this.behavior.startThrow;
      if (this.behavior.hangStart) await new Promise(() => {});
      if (this.behavior.startEmitsExitedDuringStart) {
        this._state = 1;
        for (const l of [...this._stateListeners]) l({ oldState: 2, newState: 1 });
      }
      if (this.behavior.initializeResult !== undefined) this.initializeResult = this.behavior.initializeResult;
      if (this.behavior.startExitCode !== undefined) this._serverProcess.exitCode = this.behavior.startExitCode;
      if (this.behavior.startSignalCode !== undefined) this._serverProcess.signalCode = this.behavior.startSignalCode;
      this._state = 2;
      for (const l of [...this._stateListeners]) l({ oldState: 1, newState: 2 });
    }
    async stop() {
      this.stopCalls++;
      if (this.behavior.stopDelayMs) await new Promise(r => setTimeout(r, this.behavior.stopDelayMs));
      if (this.behavior.stopThrow) throw this.behavior.stopThrow;
      if (this.behavior.hangStop) await new Promise(() => {});
      this._state = 1;
      for (const l of [...this._stateListeners]) l({ oldState: 2, newState: 1 });
    }
    dispose() { this.disposeCalls++; }
    async sendRequest(method, params, token) {
      this.sentRequests.push({ method, params, token: { isCancellationRequested: token?.isCancellationRequested ?? false } });
      if (token?.isCancellationRequested) throw Object.assign(new Error('cancelled'), { name: 'CancelledError' });
      if (this.behavior.requestDelayMs) await new Promise(r => setTimeout(r, this.behavior.requestDelayMs));
      if (this.behavior.requestThrow) throw this.behavior.requestThrow;
      if (this.behavior.hangRequest) return await new Promise((_, rej) => {
        token?.onCancellationRequested?.(() => rej(Object.assign(new Error('cancelled'), { name: 'CancelledError' })));
      });
      if (this.behavior.requestResultFactory) return this.behavior.requestResultFactory({ method, params });
      if (this.behavior.requestResult !== undefined) return this.behavior.requestResult;
      return null;
    }
    __emitExit() {
      this._state = 1;
      for (const l of [...this._exitListeners]) l(0, undefined);
      for (const l of [...this._stateListeners]) l({ oldState: 2, newState: 1 });
      this._serverProcess.exitCode = 0;
      this._serverProcess.emit('exit');
    }
  }

  state.__vscodeApi = {
    getConfiguration() { return makeConfig(state.workspaceConfigValues); },
    createFileSystemWatcher(glob) { const w={glob, disposed:false, dispose(){ this.disposed=true; }}; state.createdWatchers.push(w); return w; },
    onWillSaveTextDocument(handler) { state.saveHandlers.push(handler); return new Disposable(() => { const i=state.saveHandlers.indexOf(handler); if(i>=0) state.saveHandlers.splice(i,1); }); },
    showErrorMessage(msg) { state.shownErrors.push(String(msg)); },
    showWarningMessage(msg) { state.shownWarnings.push(String(msg)); },
    registerCommand(name, fn) { state.registeredCommands.set(name, fn); return new Disposable(() => state.registeredCommands.delete(name)); },
    async executeCommand(name, ...args) { const fn = state.registeredCommands.get(name); if (!fn) throw new Error(`unknown command ${name}`); return await fn(...args); },
    CancellationTokenSource, Position, Range, TextEdit, Disposable,
  };
  state.__langClientApi = { LanguageClient };
  state.__vscodeModule = vscode;
  state.__langClientModule = { LanguageClient };
  globalThis.__vscodeMockState = state;
  return { state, vscode, LanguageClient };
}

export function makeTextDocument({ uri='file:///a.rbl', languageId='redblue', version=1, lines=['hello'] } = {}) {
  return {
    uri: { toString() { return uri; } },
    languageId,
    version,
    isClosed: false,
    lineCount: lines.length,
    lineAt(i) {
      if (i < 0 || i >= lines.length) throw new Error('line out of range');
      return { text: lines[i] };
    },
  };
}

export async function loadExtensionFresh(mockState) {
  // Ensure mock is installed before importing extension.
  globalThis.__vscodeMockState = mockState;
  // register loader once per process; Node caches it. Import extension with cache-bust.
  const url = new URL('../src/extension.ts', import.meta.url);
  url.searchParams.set('t', String(Date.now()) + Math.random());
  return await import(url.href);
}
