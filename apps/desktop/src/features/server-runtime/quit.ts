import { startTimeout } from "@mcode/shared/effect";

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
      // The service-free timer must outlive the runtime whose finalizers it bounds.
      let cancelWatchdog: (() => void) | undefined;
      try {
        await Promise.race([
          dependencies.disposeRuntime(),
          new Promise<void>((resolve) => { cancelWatchdog = startTimeout(2_000, resolve); }),
        ]);
      } catch (error) {
        dependencies.logError("Failed to dispose main runtime on quit", error);
      } finally {
        cancelWatchdog?.();
        quitReady = true;
        dependencies.quit();
      }
    })();
  };
}
