import { afterEach, describe, expect, it, vi } from "vitest";

import type { ReleaseLine } from "../../policy/release-line";
import { createUpdateStatusState } from "../../state/update-status";
import { createUpdaterLifecycle } from "../updater";

const { notificationMock } = vi.hoisted(() => ({
  notificationMock: {
    on: vi.fn(),
    show: vi.fn(),
  },
}));

vi.mock("electron", () => ({
  Notification: Object.assign(function Notification() {
    return notificationMock;
  }, {
    isSupported: vi.fn(() => true),
  }),
}));

function createLifecycle({ isPackaged = false }: { isPackaged?: boolean } = {}) {
  const listeners = new Map<string, (...args: unknown[]) => void>();
  let channel: string | null = null;
  const updater = {
    get channel() {
      return channel;
    },
    // Like electron-updater, setting the channel turns allowDowngrade on.
    set channel(value: string | null) {
      channel = value;
      this.allowDowngrade = true;
    },
    allowPrerelease: false,
    allowDowngrade: false,
    autoDownload: true,
    autoInstallOnAppQuit: true,
    forceDevUpdateConfig: false,
    checkForUpdates: vi.fn().mockResolvedValue(undefined),
    downloadUpdate: vi.fn().mockResolvedValue(undefined),
    quitAndInstall: vi.fn(),
    on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      listeners.set(event, listener);
    }),
    removeAllListeners: vi.fn(() => listeners.clear()),
  };
  const application = {
    isPackaged,
    getVersion: vi.fn(() => "0.13.0"),
    on: vi.fn(),
    removeListener: vi.fn(),
    quit: vi.fn(),
  };
  const window = {
    isDestroyed: vi.fn(() => false),
    isMinimized: vi.fn(() => true),
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    webContents: { send: vi.fn() },
  };
  const windows = {
    getAllWindows: vi.fn(() => [window]),
    getFocusedWindow: vi.fn(() => null),
  };
  const timer = {
    setTimeout: vi.fn((callback: () => void) => setTimeout(callback, 10_000)),
    clearTimeout: vi.fn((handle: unknown) => clearTimeout(handle as NodeJS.Timeout)),
    setInterval: vi.fn((callback: () => void, delay: number) =>
      setInterval(callback, delay),
    ),
    clearInterval: vi.fn((handle: unknown) => clearInterval(handle as NodeJS.Timeout)),
    setImmediate: vi.fn((callback: () => void) => setImmediate(callback)),
  };
  const status = createUpdateStatusState(windows);
  const installation = {
    register: vi.fn(),
    cleanup: vi.fn(),
    createBeforeInstallHook: vi.fn(),
    setBeforeInstallHook: vi.fn(),
    installUpdate: vi.fn(),
    installWhenIdle: vi.fn(),
    cancelInstallWhenIdle: vi.fn(),
  };
  const settings = vi.fn(() => ({
    releaseLine: "stable" as ReleaseLine,
    autoDownload: true,
    autoInstallOnQuit: true,
    checkInterval: "never",
  }));
  const lifecycle = createUpdaterLifecycle({
    updater,
    application,
    windows,
    timer,
    settings,
    status,
    installation,
  });
  lifecycle.initialize();
  return { lifecycle, updater, listeners, status, timer, installation, settings };
}

describe("updater lifecycle", () => {
  let current: ReturnType<typeof createLifecycle>;

  it("checks without accepting an older build unless a switch asks for one", async () => {
    current = createLifecycle();
    const { updater } = current;
    const checkedAllowDowngrade: boolean[] = [];
    updater.checkForUpdates.mockImplementation(() => {
      checkedAllowDowngrade.push(updater.allowDowngrade);
      return Promise.resolve();
    });

    await current.lifecycle.checkForUpdatesNow();
    await current.lifecycle.applyReleaseLineSwitch("stable", { allowDowngrade: true });
    await current.lifecycle.checkForUpdatesNow();

    expect(checkedAllowDowngrade).toEqual([false, true, false]);
  });

  it("installs on quit only from a packaged build", async () => {
    current = createLifecycle({ isPackaged: true });
    expect(current.updater.autoInstallOnAppQuit).toBe(true);
    current.lifecycle.cleanup();

    current = createLifecycle({ isPackaged: false });
    expect(current.updater.autoInstallOnAppQuit).toBe(false);
    await current.lifecycle.checkForUpdatesNow();
    expect(current.updater.autoInstallOnAppQuit).toBe(false);
  });

  afterEach(() => {
    current.lifecycle.cleanup();
  });

  it("publishes the updater event status contract", () => {
    current = createLifecycle();
    current.listeners.get("update-available")?.({
      version: "0.14.0",
      releaseNotes: "Bug fixes",
    });
    expect(current.status.get()).toEqual({
      state: "available",
      version: "0.14.0",
      releaseNotes: "Bug fixes",
    });

    current.listeners.get("download-progress")?.({
      percent: 42.4,
      bytesPerSecond: 1024,
    });
    expect(current.status.get()).toEqual({
      state: "downloading",
      percent: 42,
      bytesPerSecond: 1024,
    });

    current.listeners.get("update-downloaded")?.({
      version: "0.14.0",
      releaseNotes: [{ version: "0.14.0", note: "Bug fixes" }],
    });
    expect(current.status.get()).toEqual({
      state: "downloaded",
      version: "0.14.0",
      releaseNotes: "Bug fixes",
      installWhenIdle: false,
    });
  });

  it("deduplicates concurrent manual checks", async () => {
    current = createLifecycle();
    let resolveCheck: (() => void) | undefined;
    current.updater.checkForUpdates.mockImplementationOnce(
      () => new Promise<void>((resolve) => (resolveCheck = resolve)),
    );

    const first = current.lifecycle.checkForUpdatesNow();
    const second = current.lifecycle.checkForUpdatesNow();
    expect(second).toBe(first);
    resolveCheck?.();
    await expect(first).resolves.toEqual({ state: "checking" });
    expect(current.updater.checkForUpdates).toHaveBeenCalledOnce();
  });

  it("applies manual download errors to status", async () => {
    current = createLifecycle();
    current.listeners.get("update-available")?.({ version: "0.14.0" });
    current.updater.downloadUpdate.mockRejectedValueOnce(
      new Error("download failed"),
    );

    await current.lifecycle.downloadUpdate();

    expect(current.status.get()).toEqual({
      state: "error",
      message: "download failed",
      failedOperation: "download",
    });
    await current.lifecycle.downloadUpdate();
    expect(current.updater.downloadUpdate).toHaveBeenCalledTimes(2);
    expect(current.status.get()).toEqual({ state: "downloading", percent: 0 });
  });

  it("keeps transient check failures quiet for the next scheduled check", async () => {
    current = createLifecycle();
    current.listeners.get("error")?.(new Error("net::ERR_TIMED_OUT"));
    expect(current.status.get()).toEqual({ state: "idle" });

    current.updater.checkForUpdates.mockRejectedValueOnce(new Error("net::ERR_INTERNET_DISCONNECTED"));
    await expect(current.lifecycle.checkForUpdatesNow()).resolves.toEqual({ state: "idle" });
  });

  it.each([
    { state: "downloading", percent: 42 },
    { state: "downloaded", version: "0.14.0", installWhenIdle: true },
  ] as const)("skips scheduled checks while $state", (status) => {
    vi.useFakeTimers();
    try {
      current = createLifecycle();
      current.status.publish(status);
      vi.advanceTimersByTime(10_000);
      expect(current.updater.checkForUpdates).not.toHaveBeenCalled();
      expect(current.status.get()).toEqual(status);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { message: "signature invalid", phase: "download-progress" },
    { message: "net::ERR_TIMED_OUT", phase: "download-progress" },
    { message: "net::ERR_TIMED_OUT", phase: "update-available" },
  ] as const)("retries download-phase error events: $message after $phase", async ({ message, phase }) => {
    current = createLifecycle();
    if (phase === "download-progress") current.listeners.get(phase)?.({ percent: 42 });
    else current.listeners.get(phase)?.({ version: "0.14.0" });
    current.listeners.get("error")?.(new Error(message));

    expect(current.status.get()).toEqual({ state: "error", message, failedOperation: "download" });
    await current.lifecycle.downloadUpdate();
    expect(current.updater.downloadUpdate).toHaveBeenCalledOnce();
    expect(current.status.get()).toEqual({ state: "downloading", percent: 0 });
  });

  it("classifies rejected checks for retry through the check channel", async () => {
    current = createLifecycle();
    current.updater.checkForUpdates.mockRejectedValueOnce(new Error("check failed"));

    await expect(current.lifecycle.checkForUpdatesNow()).resolves.toEqual({
      state: "error", message: "check failed", failedOperation: "check",
    });
    await current.lifecycle.checkForUpdatesNow();
    expect(current.updater.checkForUpdates).toHaveBeenCalledTimes(2);
  });

  it("publishes a newly downloaded update with idle installation disabled", () => {
    current = createLifecycle();
    current.listeners.get("update-downloaded")?.({ version: "0.14.0", releaseNotes: "Bug fixes" });

    expect(current.status.get()).toEqual({
      state: "downloaded", version: "0.14.0", releaseNotes: "Bug fixes", installWhenIdle: false,
    });
  });

  it("does not download again from check or install errors", async () => {
    current = createLifecycle();
    current.status.publish({ state: "error", message: "check failed", failedOperation: "check" });
    await current.lifecycle.downloadUpdate();
    current.status.publish({ state: "error", message: "install failed", failedOperation: "install" });
    await current.lifecycle.downloadUpdate();

    expect(current.updater.downloadUpdate).not.toHaveBeenCalled();
  });

  it("surfaces non-transient update failures", () => {
    current = createLifecycle();
    current.listeners.get("error")?.(new Error("signature invalid"));

    expect(current.status.get()).toEqual({
      state: "error",
      message: "signature invalid",
      failedOperation: "check",
    });
  });

  it("applies a release line requested while another switch is checking", async () => {
    current = createLifecycle();
    const { updater, settings } = current;
    const checkedPrerelease: boolean[] = [];
    let resolveCheck: (() => void) | undefined;
    updater.checkForUpdates
      .mockImplementationOnce(() => {
        checkedPrerelease.push(updater.allowPrerelease);
        return new Promise<void>((resolve) => (resolveCheck = resolve));
      })
      .mockImplementationOnce(() => {
        checkedPrerelease.push(updater.allowPrerelease);
        current.status.publish({ state: "not-available", version: "0.13.0" });
        return Promise.resolve();
      });

    settings.mockReturnValue({ releaseLine: "nightly", autoDownload: true, autoInstallOnQuit: true, checkInterval: "never" });
    const nightly = current.lifecycle.applyReleaseLineSwitch("nightly");
    settings.mockReturnValue({ releaseLine: "stable", autoDownload: true, autoInstallOnQuit: true, checkInterval: "never" });
    const stable = current.lifecycle.applyReleaseLineSwitch("stable");
    resolveCheck?.();

    await expect(nightly).resolves.toEqual({ state: "checking" });
    await expect(stable).resolves.toEqual({ state: "not-available", version: "0.13.0" });
    expect(checkedPrerelease).toEqual([true, false]);
    expect(updater.allowPrerelease).toBe(false);
  });

  it("removes listeners and timers and blocks stale results after cleanup", async () => {
    current = createLifecycle();
    let resolveCheck: (() => void) | undefined;
    current.updater.checkForUpdates.mockImplementationOnce(
      () => new Promise<void>((resolve) => (resolveCheck = resolve)),
    );
    const check = current.lifecycle.checkForUpdatesNow();

    current.lifecycle.cleanup();
    resolveCheck?.();
    await check;

    expect(current.updater.removeAllListeners).toHaveBeenCalledOnce();
    expect(current.timer.clearTimeout).toHaveBeenCalledOnce();
    expect(current.installation.cleanup).toHaveBeenCalledOnce();
    expect(current.status.get()).toEqual({ state: "checking" });
  });

  it("reinitializes with fresh status and work after a pending check", async () => {
    current = createLifecycle();
    let resolveOldCheck: (() => void) | undefined;
    current.updater.checkForUpdates.mockImplementationOnce(
      () => new Promise<void>((resolve) => (resolveOldCheck = resolve)),
    );
    const oldCheck = current.lifecycle.checkForUpdatesNow();

    current.lifecycle.cleanup();
    current.lifecycle.initialize();
    expect(current.status.get()).toEqual({ state: "idle" });

    current.updater.checkForUpdates.mockResolvedValueOnce(undefined);
    const freshCheck = current.lifecycle.checkForUpdatesNow();

    expect(freshCheck).not.toBe(oldCheck);
    expect(current.status.get()).toEqual({ state: "checking" });
    resolveOldCheck?.();
    await Promise.all([oldCheck, freshCheck]);
    expect(current.updater.checkForUpdates).toHaveBeenCalledTimes(2);
  });

  it("drops a release switch queued before cleanup", async () => {
    current = createLifecycle();
    let resolveCheck: (() => void) | undefined;
    current.updater.checkForUpdates.mockImplementationOnce(
      () => new Promise<void>((resolve) => (resolveCheck = resolve)),
    );
    const running = current.lifecycle.applyReleaseLineSwitch("stable");
    const queued = current.lifecycle.applyReleaseLineSwitch("nightly", { allowDowngrade: true });

    current.lifecycle.cleanup();
    current.lifecycle.initialize();
    const channel = current.updater.channel;
    const allowPrerelease = current.updater.allowPrerelease;
    resolveCheck?.();
    await Promise.all([running, queued]);

    expect(current.updater.channel).toBe(channel);
    expect(current.updater.allowPrerelease).toBe(allowPrerelease);
    expect(current.updater.allowDowngrade).toBe(false);
    expect(current.updater.checkForUpdates).toHaveBeenCalledOnce();
  });

  it("starts a fresh release switch after cleanup cancels a pending switch", async () => {
    current = createLifecycle();
    let resolveOldCheck: (() => void) | undefined;
    current.updater.checkForUpdates.mockImplementationOnce(
      () => new Promise<void>((resolve) => (resolveOldCheck = resolve)),
    );
    const oldSwitch = current.lifecycle.applyReleaseLineSwitch("nightly");

    current.lifecycle.cleanup();
    current.lifecycle.initialize();
    expect(current.status.get()).toEqual({ state: "idle" });

    current.updater.checkForUpdates.mockResolvedValueOnce(undefined);
    const freshSwitch = current.lifecycle.applyReleaseLineSwitch("stable");

    expect(freshSwitch).not.toBe(oldSwitch);
    expect(current.status.get()).toEqual({ state: "checking" });
    resolveOldCheck?.();
    await Promise.all([oldSwitch, freshSwitch]);
    expect(current.updater.checkForUpdates).toHaveBeenCalledTimes(2);
  });
});
