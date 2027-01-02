export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'vscode') return { url: 'vscode-mock://vscode', shortCircuit: true };
  if (specifier === 'vscode-languageclient/node') return { url: 'vscode-mock://vscode-languageclient-node', shortCircuit: true };

  // extension.ts imports "./logic" (no extension).
  if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file:')) {
    if (!specifier.endsWith('.ts') && !specifier.endsWith('.js') && !specifier.endsWith('.mjs')) {
      const { existsSync } = await import('node:fs');
      const { fileURLToPath, pathToFileURL } = await import('node:url');
      const path = await import('node:path');
      const parentPath = fileURLToPath(context.parentURL);
      const candidate = path.resolve(path.dirname(parentPath), specifier + '.ts');
      if (existsSync(candidate)) {
        return { url: pathToFileURL(candidate).href, shortCircuit: true };
      }
    }
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (url === 'vscode-mock://vscode') {
    // Live bindings through global state so tests can reset state per case.
    const src = `
      const s = () => globalThis.__vscodeMockState;
      export const workspace = {
        get isTrusted() { return s().isTrusted; },
        get workspaceFolders() { return s().workspaceFolders; },
        getConfiguration() { return s().__vscodeApi.getConfiguration(); },
        createFileSystemWatcher(glob) { return s().__vscodeApi.createFileSystemWatcher(glob); },
        onWillSaveTextDocument(handler) { return s().__vscodeApi.onWillSaveTextDocument(handler); },
      };
      export const window = {
        showErrorMessage(msg) { return s().__vscodeApi.showErrorMessage(msg); },
        showWarningMessage(msg) { return s().__vscodeApi.showWarningMessage(msg); },
      };
      export const commands = {
        registerCommand(name, fn) { return s().__vscodeApi.registerCommand(name, fn); },
        executeCommand(name, ...args) { return s().__vscodeApi.executeCommand(name, ...args); },
      };
      export class CancellationTokenSource { constructor(...a){ return new (s().__vscodeApi.CancellationTokenSource)(...a); } }
      export class Position { constructor(...a){ return new (s().__vscodeApi.Position)(...a); } }
      export class Range { constructor(...a){ return new (s().__vscodeApi.Range)(...a); } }
      export class TextEdit { constructor(...a){ return new (s().__vscodeApi.TextEdit)(...a); } static replace(...a){ return s().__vscodeApi.TextEdit.replace(...a); } }
      export class Disposable { constructor(...a){ return new (s().__vscodeApi.Disposable)(...a); } }
      export default { workspace, window, commands, CancellationTokenSource, Position, Range, TextEdit, Disposable };
    `;
    return { format: 'module', shortCircuit: true, source: src };
  }
  if (url === 'vscode-mock://vscode-languageclient-node') {
    const src = `
      const s = () => globalThis.__vscodeMockState;
      export class LanguageClient { constructor(...a){ return new (s().__langClientApi.LanguageClient)(...a); } }
      export default { LanguageClient };
    `;
    return { format: 'module', shortCircuit: true, source: src };
  }
  return nextLoad(url, context);
}
