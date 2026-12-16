import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Effect, Scope } from "effect";
import type { UpdaterSettingsReader } from "./configuration/settings.js";
import {
  registerApplicationUpdateHandlers,
  type ApplicationUpdateIpc,
} from "./ipc/handlers.js";
import {
  createInstallationLifecycle,
  type InstallUpdateRequest,
  type InstallUpdateResult,
} from "./lifecycle/installation.js";
import {
  createUpdaterLifecycle,
  type ApplicationLifecycle,
  type UpdateTimer,
  type UpdaterClient,
} from "./lifecycle/updater.js";
import {
  createUpdateStatusState,
  type ApplicationWindowProvider,
  type UpdateStatus,
} from "./state/update-status.js";

/** Dependencies supplied by desktop composition for Application Updates. */
export interface ApplicationUpdatesDependencies {
  /** electron-updater instance owned by the desktop process. */
  updater: UpdaterClient;
  /** Electron application lifecycle owned by the desktop process. */
  application: ApplicationLifecycle;
  /** Provider for live windows used by status delivery and focus. */
  windows: ApplicationWindowProvider;
  /** Timer implementation whose handles belong to this feature instance. */
  timer: UpdateTimer;
  /** Settings reader used by initialization and every manual check. */
  settings: UpdaterSettingsReader;
  /** IPC registry owned by the desktop process. */
  ipc: ApplicationUpdateIpc;
  /** Stop and replace the Server Runtime before installation. */
  forceReplace: () => Promise<void>;
  /** Read the server's current number of running agents. */
  getActiveAgentCount: () => Promise<number>;
}

/** Public feature API for update initialization, controls, status, and cleanup. */
export interface ApplicationUpdates {
  initialize(): void;
  cleanup(): void;
  getVersion(): string;
  getUpdateStatus(): UpdateStatus;
  /** Observe updater results, including automatic downloads. */
  subscribe(listener: (status: UpdateStatus) => void): () => void;
  checkForUpdatesNow(): Promise<UpdateStatus>;
  downloadUpdate(): Promise<void>;
  /** Install the downloaded update; answers agents-running unless the request is confirmed. */
  installUpdate(request?: InstallUpdateRequest): Promise<InstallUpdateResult>;
  /** Arm installation once running agents finish. */
  installWhenIdle(): void;
  /** Cancel a scheduled idle installation. */
  cancelInstallWhenIdle(): void;
  applyReleaseLineSwitch(
    releaseLine: "stable" | "nightly",
    options?: { allowDowngrade?: boolean },
  ): Promise<UpdateStatus>;
}

/** Create an isolated Application Updates feature instance for one process lifetime. */
export function createApplicationUpdates(
  dependencies: ApplicationUpdatesDependencies,
  lifetime?: Scope.Closeable,
  runner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
): ApplicationUpdates {
  const status = createUpdateStatusState(dependencies.windows, lifetime, runner);
  const installation = createInstallationLifecycle({
    updater: dependencies.updater,
    application: dependencies.application,
    timer: dependencies.timer,
    settings: dependencies.settings,
    getActiveAgentCount: dependencies.getActiveAgentCount,
    status,
  }, lifetime, runner);
  const updater = createUpdaterLifecycle({
    updater: dependencies.updater,
    application: dependencies.application,
    windows: dependencies.windows,
    timer: dependencies.timer,
    settings: dependencies.settings,
    status,
    installation,
  }, lifetime, runner);
  let initialized = false;
  let removeIpcHandlers: (() => void) | null = null;

  const api: ApplicationUpdates = {
    initialize: () => {
      if (lifetime?.state._tag === "Closed") throw new Error("Application updates are disposed");
      if (initialized) return;
      initialized = true;
      installation.setBeforeInstallHook(
        installation.createBeforeInstallHook(dependencies.forceReplace),
      );
      removeIpcHandlers = registerApplicationUpdateHandlers(
        dependencies.ipc,
        api,
      );
      updater.initialize();
    },
    cleanup: () => {
      if (!initialized) return;
      initialized = false;
      removeIpcHandlers?.();
      removeIpcHandlers = null;
      updater.cleanup();
      if (lifetime) installation.cleanup();
    },
    getVersion: () => dependencies.application.getVersion(),
    getUpdateStatus: () => status.get(),
    subscribe: (listener) => status.subscribe(listener),
    checkForUpdatesNow: () => updater.checkForUpdatesNow(),
    downloadUpdate: () => updater.downloadUpdate(),
    installUpdate: (request) => installation.installUpdate(request),
    installWhenIdle: () => installation.installWhenIdle(),
    cancelInstallWhenIdle: () => installation.cancelInstallWhenIdle(),
    applyReleaseLineSwitch: (releaseLine, options) =>
      updater.applyReleaseLineSwitch(releaseLine, options),
  };

  if (lifetime) runner.start(Scope.addFinalizer(lifetime, Effect.sync(() => {
    removeIpcHandlers?.();
    removeIpcHandlers = null;
    updater.cleanup();
  })));
  return api;
}

/** Public update status channel and state type. */
export {
  UPDATE_STATUS_CHANNEL,
  type UpdateStatus,
} from "./state/update-status.js";

/** Public dependency types used by the desktop composition root. */
export type { UpdaterSettingsReader } from "./configuration/settings.js";
export type {
  ApplicationLifecycle,
  UpdateTimer,
  UpdaterClient,
} from "./lifecycle/updater.js";
export type { ApplicationUpdateIpc } from "./ipc/handlers.js";
