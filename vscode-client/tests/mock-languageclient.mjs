let __makeClient;
try {
  ({ __makeClient } = await import("vscode-mock"));
} catch {
  __makeClient = () => {
    throw new Error("vscode-mock unavailable (load tests via the mock loader)");
  };
}

export class LanguageClient {
  constructor(_id, _name, serverOptions, clientOptions) {
    const client = __makeClient(serverOptions, clientOptions);
    return client;
  }
}

// Type-only exports in TS, but node strip-types may import as values; provide dummies.
export const LanguageClientOptions = {};
export const ServerOptions = {};
