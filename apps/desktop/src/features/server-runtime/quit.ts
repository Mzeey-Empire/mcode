interface ServerQuitDependencies {
  recordQuit(): void;
  isDev(): boolean;
  stopDevServer(): Promise<void>;
  disposeRuntime(): Promise<void>;
  quit(): void;
  logError(message: string, error: unknown): void;
}

/** Keep Electron's synchronous quit gate open until dev shutdown and bounded disposal finish. */
export function createServerQuitHandler(dependencies: ServerQuitDependencies) {
  let quitInitiated = false;
  let quitReady = false;
  return (event: { preventDefault(): void }): void => {
    dependencies.recordQuit();
    if (quitReady) return;
    event.preventDefault();
    if (quitInitiated) return;
    quitInitiated = true;
    const stopServer = dependencies.isDev() ? dependencies.stopDevServer() : Promise.resolve();
    void stopServer
      .catch((error: unknown) => dependencies.logError("Failed to stop dev server on quit", error))
      // A stuck finalizer must not block Electron's final quit.
      .then(() => Promise.race([
        dependencies.disposeRuntime(),
        new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
      ]))
      .catch((error: unknown) => dependencies.logError("Failed to dispose main runtime on quit", error))
      .finally(() => {
        quitReady = true;
        dependencies.quit();
      });
  };
}
