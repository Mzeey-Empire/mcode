import { Notification } from "electron";
import {
  applyChannelConfig,
  type ReleaseLine,
} from "../policy/release-line.js";
import { isTransientNetworkError } from "../policy/network-errors.js";
import {
  type UpdaterSettings,
  type UpdaterSettingsReader,
  intervalToMs,
} from "../configuration/settings.js";
import {
  type ApplicationWindowProvider,
  type UpdateStatus,
  type UpdateStatusState,
} from "../state/update-status.js";
import type { InstallationLifecycle } from "./installation.js";

/** Minimal electron-updater contract owned by one Application Updates instance. */
export interface UpdaterClient {
  channel: string | null;
  allowPrerelease: boolean;
  allowDowngrade: boolean;
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  forceDevUpdateConfig: boolean;
  setFeedURL?(options: { provider: "generic"; url: string }): void;
  on(event: string, listener: (...args: unknown[]) => void): void;
  removeAllListeners(): void;
  checkForUpdates(): Promise<unknown>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(): unknown;
}

/** Application lifecycle operations needed by update checks and installation. */
export interface ApplicationLifecycle {
  isPackaged: boolean;
  getVersion(): string;
  on(event: "before-quit", listener: (event: unknown) => void): void;
  removeListener(event: "before-quit", listener: (event: unknown) => void): void;
  quit(): void;
}

/** Timer operations injected so feature resources can be fully owned and tested. */
export interface UpdateTimer {
  setTimeout(callback: () => void, delay: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(callback: () => void, delay: number): unknown;
  clearInterval(handle: unknown): void;
  setImmediate(callback: () => void): unknown;
}

/** Dependencies for one updater lifecycle instance. */
export interface UpdaterDependencies {
  updater: UpdaterClient;
  application: ApplicationLifecycle;
  windows: ApplicationWindowProvider;
  timer: UpdateTimer;
  settings: UpdaterSettingsReader;
  status: UpdateStatusState;
  installation: InstallationLifecycle;
}

/** Updater operations exposed by the Application Updates feature seam. */
export interface UpdaterLifecycle {
  isEnabled(): boolean;
  initialize(): void;
  cleanup(): void;
  checkForUpdatesNow(): Promise<UpdateStatus>;
  downloadUpdate(): Promise<void>;
  applyReleaseLineSwitch(
    releaseLine: ReleaseLine,
    options?: { allowDowngrade?: boolean },
  ): Promise<UpdateStatus>;
}

/** Normalize electron-updater release notes into a renderer-safe string. */
function stringifyReleaseNotes(
  notes:
    | string
    | Array<{ version: string; note: string | null }>
    | null
    | undefined,
): string | undefined {
  if (!notes) return undefined;
  if (typeof notes === "string") return notes;
  return notes
    .map((entry) => entry.note?.trim())
    .filter((note): note is string => Boolean(note))
    .join("\n\n");
}

/** Build the update lifecycle from explicit process and feature dependencies. */
export function createUpdaterLifecycle(
  dependencies: UpdaterDependencies,
): UpdaterLifecycle {
  const {
    updater,
    application,
    windows,
    timer,
    settings,
    status,
    installation,
  } = dependencies;
  let initialized = false;
  let checkIntervalId: unknown = null;
  let initialCheckTimeoutId: unknown = null;
  let inFlightCheck: Promise<UpdateStatus> | null = null;
  let inFlightReleaseLineSwitch: Promise<UpdateStatus> | null = null;
  let generation = 0;

  // electron-updater's channel setter turns allowDowngrade on, which would offer an older build
  // as an update. Only a release-line switch that asks for a downgrade may allow one.
  const applyReleaseLine = (releaseLine: ReleaseLine): void => {
    const allowDowngrade = updater.allowDowngrade;
    applyChannelConfig(updater, releaseLine);
    updater.allowDowngrade = allowDowngrade;
  };

  const applyUpdaterChannelFromSettings = (
    updaterSettings: UpdaterSettings,
  ): void => {
    applyReleaseLine(updaterSettings.releaseLine);
  };

  // electron-updater keeps its download cache per app name, which a dev build shares with the
  // installed Mcode, so a dev build installing on quit could run whatever that cache holds.
  const installsOnQuit = (updaterSettings: UpdaterSettings): boolean =>
    application.isPackaged && updaterSettings.autoInstallOnQuit;

  const focusMainWindow = (): void => {
    const win = windows.getFocusedWindow() ?? windows.getAllWindows()[0];
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  };

  // A check that fails on a network blip is retried by the next scheduled check, so it stays quiet.
  // A download that fails mid-way is surfaced either way, or the half-done download would vanish.
  const publishFailure = (error: unknown, failedOperation: "check" | "download"): void => {
    const message = error instanceof Error ? error.message : String(error);
    if (failedOperation === "check" && isTransientNetworkError(error)) {
      console.warn("[auto-updater] Transient network failure, will retry:", message);
      status.publish({ state: "idle" });
      return;
    }
    console.error(`[auto-updater] Update ${failedOperation} failed:`, message);
    status.publish({ state: "error", message, failedOperation });
  };

  // Scheduled checks would replace download progress or an armed install with "checking".
  const runScheduledCheck = (): void => {
    const current = status.get().state;
    if (current === "downloading" || current === "downloaded") return;
    void checkForUpdatesNow();
  };

  const checkForUpdatesNow = (): Promise<UpdateStatus> => {
    if (!initialized) {
      return Promise.resolve({
        state: "not-available",
        version: application.getVersion(),
      });
    }
    if (inFlightCheck) return inFlightCheck;
    const operationGeneration = generation;
    inFlightCheck = (async () => {
      try {
        const updaterSettings = settings();
        applyUpdaterChannelFromSettings(updaterSettings);
        updater.autoDownload = updaterSettings.autoDownload;
        updater.autoInstallOnAppQuit = installsOnQuit(updaterSettings);

        status.publish({ state: "checking" });
        await updater.checkForUpdates();
      } catch (err) {
        if (operationGeneration !== generation || !initialized) {
          return status.get();
        }
        publishFailure(err, "check");
      } finally {
        if (operationGeneration === generation) inFlightCheck = null;
      }
      return status.get();
    })();
    return inFlightCheck;
  };

  const applyReleaseLineSwitch = async (
    releaseLine: ReleaseLine,
    options: { allowDowngrade?: boolean } = {},
  ): Promise<UpdateStatus> => {
    const operationGeneration = generation;
    const runSwitch = async () => {
      applyReleaseLine(releaseLine);
      const previousAllowDowngrade = updater.allowDowngrade;
      if (options.allowDowngrade) updater.allowDowngrade = true;
      try {
        return await checkForUpdatesNow();
      } finally {
        if (operationGeneration === generation) {
          updater.allowDowngrade = previousAllowDowngrade;
        }
      }
    };
    // Switches run in request order so the last line asked for is the one the updater ends on.
    // With none running the switch starts now, so its "checking" status publishes synchronously.
    const previousSwitch = inFlightReleaseLineSwitch;
    // A switch queued before cleanup must not touch the reinitialised updater: it would skip restoring allowDowngrade.
    const runQueuedSwitch = () =>
      operationGeneration === generation && initialized ? runSwitch() : Promise.resolve(status.get());
    const thisSwitch = previousSwitch
      ? previousSwitch.catch(() => undefined).then(runQueuedSwitch)
      : runSwitch();
    inFlightReleaseLineSwitch = thisSwitch;
    try {
      return await thisSwitch;
    } finally {
      if (operationGeneration === generation && inFlightReleaseLineSwitch === thisSwitch) {
        inFlightReleaseLineSwitch = null;
      }
    }
  };

  const downloadUpdate = async (): Promise<void> => {
    if (!initialized) return;
    const current = status.get();
    if (current.state !== "available" && !(current.state === "error" && current.failedOperation === "download")) return;
    const operationGeneration = generation;
    status.publish({ state: "downloading", percent: 0 });
    try {
      await updater.downloadUpdate();
    } catch (err) {
      if (operationGeneration !== generation || !initialized) return;
      publishFailure(err, "download");
    }
  };

  const initialize = (): void => {
    if (initialized) return;
    initialized = true;
    status.initialize();
    installation.register();

    if (!application.isPackaged) {
      updater.forceDevUpdateConfig = true;
      const feedUrl = process.env.MCODE_DEV_UPDATE_FEED_URL;
      if (feedUrl) updater.setFeedURL?.({ provider: "generic", url: feedUrl });
    }
    updater.allowDowngrade = false;

    const updaterSettings = settings();
    applyUpdaterChannelFromSettings(updaterSettings);
    updater.autoDownload = updaterSettings.autoDownload;
    updater.autoInstallOnAppQuit = installsOnQuit(updaterSettings);

    updater.on("checking-for-update", () => {
      status.publish({ state: "checking" });
    });
    updater.on("update-available", (info) => {
      const update = info as {
        version: string;
        releaseNotes?:
          | string
          | Array<{ version: string; note: string | null }>
          | null;
      };
      status.publish({
        state: "available",
        version: update.version,
        releaseNotes: stringifyReleaseNotes(update.releaseNotes),
      });
    });
    updater.on("update-not-available", (info) => {
      const update = info as { version?: string } | undefined;
      status.publish({
        state: "not-available",
        version: update?.version ?? application.getVersion(),
      });
    });
    updater.on("download-progress", (progress) => {
      const download = progress as {
        percent?: number;
        bytesPerSecond?: number;
      };
      status.publish({
        state: "downloading",
        percent: Math.round(download.percent ?? 0),
        bytesPerSecond: download.bytesPerSecond,
      });
    });
    updater.on("update-downloaded", (info) => {
      const update = info as {
        version: string;
        releaseNotes?:
          | string
          | Array<{ version: string; note: string | null }>
          | null;
      };
      const releaseNotes = stringifyReleaseNotes(update.releaseNotes);
      status.publish({
        state: "downloaded",
        version: update.version,
        releaseNotes,
        installWhenIdle: false,
      });

      if (Notification.isSupported()) {
        const notification = new Notification({
          title: "Mcode update ready",
          body: `Version ${update.version} has been downloaded. Restart to install.`,
        });
        notification.on("click", () => focusMainWindow());
        notification.show();
      }
    });
    // With auto-download on, a download can fail before its first progress event, while still "available".
    updater.on("error", (error) => {
      const { state } = status.get();
      publishFailure(error, state === "downloading" || state === "available" ? "download" : "check");
    });

    initialCheckTimeoutId = timer.setTimeout(runScheduledCheck, 10_000);

    const intervalMs = intervalToMs(updaterSettings.checkInterval);
    if (isFinite(intervalMs)) {
      checkIntervalId = timer.setInterval(runScheduledCheck, intervalMs);
    }
  };

  const cleanup = (): void => {
    if (!initialized) {
      installation.cleanup();
      status.cleanup();
      return;
    }
    initialized = false;
    generation += 1;
    inFlightCheck = null;
    inFlightReleaseLineSwitch = null;
    if (initialCheckTimeoutId !== null) {
      timer.clearTimeout(initialCheckTimeoutId);
      initialCheckTimeoutId = null;
    }
    if (checkIntervalId !== null) {
      timer.clearInterval(checkIntervalId);
      checkIntervalId = null;
    }
    updater.removeAllListeners();
    installation.cleanup();
    status.cleanup();
  };

  return {
    isEnabled: () => initialized,
    initialize,
    cleanup,
    checkForUpdatesNow,
    downloadUpdate,
    applyReleaseLineSwitch,
  };
}
