interface ServerQuitDependencies {
  recordQuit(): void;
  isDev(): boolean;
  stopDevServer(): Promise<void>;
  disposeRuntime(): Promise<void>;
  quit(): void;
  logError(message: string, error: unknown): void;
}

/** Defer Electron's synchronous quit gate until preparation and bounded disposal finish. */
export function createServerQuitHandler(dependencies: ServerQuitDependencies) {
  let quitInitiated = false;
  let quitReady = false;
  return (event: { preventDefault(): void }): void => {
    dependencies.recordQuit();
    if (quitReady) return;
    event.preventDefault();
    if (quitInitiated) return;
    quitInitiated = true;
    void (async () => {
      try {
        if (dependencies.isDev()) await dependencies.stopDevServer();
      } catch (error) {
        quitInitiated = false;
        dependencies.logError("Failed to stop dev server on quit", error);
        return;
      }
      // This native watchdog must outlive the runtime whose finalizers it bounds.
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          dependencies.disposeRuntime(),
          new Promise<void>((resolve) => { watchdog = setTimeout(resolve, 2_000); }),
        ]);
      } catch (error) {
        dependencies.logError("Failed to dispose main runtime on quit", error);
      } finally {
        if (watchdog !== undefined) clearTimeout(watchdog);
        quitReady = true;
        dependencies.quit();
      }
    })();
  };
}
