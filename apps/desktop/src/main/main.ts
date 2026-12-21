/**
 * Electron main process entry point.
 * Thin shell that spawns the Mcode server as a child process and
 * bridges native OS features (dialogs, clipboard, shell, editors)
 * to the renderer via IPC.
 */

import {
  app,
  BrowserWindow,
  clipboard,
  crashReporter,
  dialog,
  ipcMain,
  Notification,
  powerMonitor,
  powerSaveBlocker,
  session,
  shell,
} from "electron";
import { autoUpdater } from "electron-updater";
import type { LaunchFailure } from "@mcode/contracts/launch";
import { LaunchController } from "../features/launch-window/launch-controller.js";
import { DesktopLaunch, DesktopLaunchLive } from "../features/launch-window/scope.js";
import { createLaunchWindow, resizeLaunchWindow } from "../features/launch-window/launch-window.js";
import { registerLaunchIpc } from "../features/launch-window/launch-ipc.js";
import { classifyLaunch } from "../features/launch-window/launch-version.js";
import * as NodeOS from "node:os";
import * as NodeFS from "node:fs";
import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import { appendLogSync, getLogPath, getMcodeDir, getRecentLogs, logger } from "@mcode/shared";
import { makeBoundaryRunner, startInterval, startTimeout } from "@mcode/shared/effect";
import { Effect, Layer, ManagedRuntime } from "effect";
import { DesktopServerSupervisionLive } from "../features/server-runtime/supervision.js";
import { createServerQuitHandler } from "../features/server-runtime/quit.js";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { appDisplayName, resolveBuildStage } from "@mcode/contracts/build-stage";

import {
  OpenIn,
  makeOpenInLayer,
} from "../features/open-in/scope.js";
import { ServerRuntime } from "../features/server-runtime/index.js";
import { ServerStartupRefusedError } from "../features/server-runtime/process/startup-failure.js";
import { createLaunchRecord } from "../features/launch-record/launch-record.js";
import { LaunchRecord, makeLaunchRecordLayer } from "../features/launch-record/scope.js";
import {
  type ApplicationLifecycle,
  type UpdateTimer,
  type ApplicationUpdateIpc,
} from "../features/application-updates/index.js";
import { ApplicationUpdates, ApplicationUpdatesLive } from "../features/application-updates/scope.js";
import {
  loadUpdaterSettings,
  readPersistedSettings,
} from "../features/application-updates/configuration/settings.js";
import {
  resolveHardwareAccelerationMode,
  type HardwareAccelerationMode,
} from "./hardware-acceleration.js";
import type { ApplicationWindowProvider } from "../features/application-updates/state/update-status.js";
import {
  keepReleaseNotesForInstall,
  readInstalledReleaseNotes,
  registerWhatsNewHandlers,
} from "../features/application-updates/whats-new.js";
import { setupSpellcheck } from "./spellcheck.js";
import { registerVisualPreviewHandlers } from "../features/visual-preview/index.js";
import {
  registerPreviewBrowserHandlers,
  disposeBrowserAutomationForWindow,
  disposePreviewForWindow,
  resolveMcodeWorkspacePreviewUrl,
  hardenPreviewWebviewAttachment,
  resolvePreviewGuestPreloadPath,
} from "../features/preview/index.js";
import {
  DesktopWindow,
  DesktopWindowLive,
  getWindowIconPath,
  type DesktopWindowFeature,
} from "../features/desktop-window/index.js";
import { DesktopAttachments, DesktopAttachmentsLive } from "../features/attachments/index.js";
import { isDesktopDev } from "./is-desktop-dev.js";
import { shouldPrintVersion } from "./cli-args.js";
import { crashDumpOptions, crashDumpsTotalBytes, deleteCrashDumps } from "./crash-dumps.js";

// Imports evaluate before any statement here, wherever they sit in the file,
// so this marks the end of main's module loading.
const MAIN_MODULE_START = Date.now();
const launchId = crypto.randomUUID();

// Isolate dev's Electron userData (cache, cookies, localStorage, IndexedDB)
// from the installed prod build. Without this, both share %APPDATA%/Mcode/
// and the running prod instance holds locks on the disk cache, which makes
// dev fail to start with "Unable to move the cache: Access is denied" and
// a black renderer. Server data is already split via getMcodeDir(), but
// Electron's userData is derived from app.getName() and must be set here,
// before app.whenReady() and any other path-dependent call.
//
// Dev launchers put userData under the checkout's `.dev/electron`. The shared
// `Mcode-Dev` directory remains only for launches that bypass them (`prod:desktop`
// and a bare `electron .`), which have no per-checkout directory to use.
const harnessUserDataDir = process.env.MCODE_ELECTRON_USER_DATA_DIR?.trim();
const harnessCapabilityPath = process.env.MCODE_RELIABILITY_CAPABILITY_PATH?.trim();
if (harnessUserDataDir && harnessCapabilityPath && NodePath.isAbsolute(harnessUserDataDir)) {
  app.setPath("userData", harnessUserDataDir);
} else if (!app.isPackaged) {
  const agentUserDataDir =
    process.env.MCODE_AGENT_RUNTIME === "1"
      ? process.env.MCODE_ELECTRON_USER_DATA_DIR?.trim()
      : undefined;
  app.setPath(
    "userData",
    agentUserDataDir || NodePath.join(app.getPath("appData"), "Mcode-Dev"),
  );
}

const persistedSettings = readPersistedSettings();
const CRASH_DUMPS_ENABLED_AT_LAUNCH = persistedSettings?.settings.diagnostics.crashDumps ?? false;

// Crashpad watches only processes created after it starts. Start it after the
// userData override so dumps land in this launch's userData folder.
const dumpOptions = crashDumpOptions(
  app.isPackaged,
  persistedSettings?.settings.diagnostics.crashDumps ?? null,
);
if (dumpOptions !== null) {
  crashReporter.start(dumpOptions);
}

const printsVersion = shouldPrintVersion(process.argv);
if (printsVersion) {
  console.log(app.getVersion());
  app.exit(0);
}

// The startup lock, server stderr log and capture spills write straight into the
// data directory, and the logger no longer creates it at import.
NodeFS.mkdirSync(getMcodeDir(), { recursive: true });

// ---------------------------------------------------------------------------
// Application state
// ---------------------------------------------------------------------------

const APP_ID = "com.mzeey.mcode";
const HARDWARE_ACCELERATION_MODE = resolveHardwareAccelerationMode(
  process.env,
  persistedSettings?.settings.graphics.hardwareAcceleration ?? null,
);
let desktopWindow: DesktopWindowFeature | null = null;

function getMainWindow(): BrowserWindow | null {
  return desktopWindow?.getMainWindow() ?? null;
}

/** Channel available only to the maintained frontend performance runner. */
export const FRONTEND_PERFORMANCE_METRICS_CHANNEL = "performance:get-app-metrics";
export const FRONTEND_PERFORMANCE_QUIT_CHANNEL = "performance:quit";

function isFrontendPerformanceRun(): boolean {
  return (
    process.env.MCODE_FRONTEND_PERFORMANCE_MODE === "profiling" ||
    process.env.MCODE_FRONTEND_PERFORMANCE_MODE === "production"
  );
}

function finiteMetric(value: number | undefined): number | null {
  return Number.isFinite(value) ? value! : null;
}

/** Returns bounded Electron process metrics for an authorized performance run. */
export function getFrontendPerformanceMetrics(): {
  readonly packaged: boolean;
  readonly accelerationMode: HardwareAccelerationMode;
  readonly gpuFeatureStatus: ReturnType<typeof app.getGPUFeatureStatus>;
  readonly devToolsOpen: boolean;
  readonly processes: readonly {
    readonly pid: number;
    readonly creationTime: number;
    readonly type: string;
    readonly cpuPercent: number | null;
    readonly memory: {
      readonly workingSetSizeKiB: number | null;
      readonly peakWorkingSetSizeKiB: number | null;
      readonly privateBytesKiB: number | null;
    } | null;
  }[];
} {
  return {
    packaged: app.isPackaged,
    accelerationMode: HARDWARE_ACCELERATION_MODE,
    gpuFeatureStatus: app.getGPUFeatureStatus(),
    devToolsOpen: getMainWindow()?.webContents.isDevToolsOpened() ?? false,
    processes: app.getAppMetrics().map((metric) => ({
      pid: metric.pid,
      creationTime: metric.creationTime,
      type: metric.type,
      cpuPercent: finiteMetric(metric.cpu?.percentCPUUsage),
      memory: metric.memory
        ? {
            workingSetSizeKiB: finiteMetric(metric.memory.workingSetSize),
            peakWorkingSetSizeKiB: finiteMetric(metric.memory.peakWorkingSetSize),
            privateBytesKiB: finiteMetric(metric.memory.privateBytes),
          }
        : null,
    })),
  };
}

/** Channel used by the renderer crash boundary to report local diagnostics. */
export const RENDERER_CRASH_REPORT_CHANNEL = "renderer:crash-report";
const RENDERER_CRASH_COMPONENT_STACK_MAX_LENGTH = 16 * 1024;
const RENDERER_CRASH_COMPONENT_FRAME_MAX_COUNT = 32;
const RENDERER_CRASH_COMPONENT_FRAME_MAX_LENGTH = 128;
const RENDERER_CRASH_MESSAGE_MAX_LENGTH = 2 * 1024;
const RENDERER_CRASH_ERROR_STACK_MAX_LENGTH = 8 * 1024;
const RENDERER_CRASH_KEYS = new Set([
  "errorName",
  "errorMessage",
  "errorStack",
  "componentStack",
]);
const RENDERER_CRASH_REPORT_LIMIT = 3;
const RENDERER_CRASH_REPORT_WINDOW_MS = 60_000;
const RENDERER_CRASH_ERROR_NAMES = new Set([
  "Error",
  "EvalError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "TypeError",
  "URIError",
  "AggregateError",
  "DOMException",
]);
const rendererCrashReportTimestamps = new Map<number, number[]>();

/** Safe renderer crash report payload accepted at the desktop IPC boundary. */
export interface RendererCrashReportPayload {
  readonly errorName: string;
  readonly errorMessage?: string;
  readonly errorStack?: string;
  readonly componentStack: string;
  readonly componentStackTruncated: boolean;
}

/** Extract bounded React frame names, dropping renderer-controlled locations and text. */
function normalizeRendererComponentStack(value: string): {
  componentStack: string;
  componentStackTruncated: boolean;
} | null {
  const framePattern = /^\s*at\s+([A-Za-z_$][A-Za-z0-9_$]*(?:[.$][A-Za-z_$][A-Za-z0-9_$]*){0,7})\s*(?:\(|$)/;
  const frames: string[] = [];
  for (const line of value.replace(/\r\n?/g, "\n").split("\n")) {
    const frameName = framePattern.exec(line)?.[1];
    if (!frameName || frameName.length > RENDERER_CRASH_COMPONENT_FRAME_MAX_LENGTH) {
      continue;
    }
    frames.push(frameName);
  }
  if (frames.length === 0) return null;
  const componentStackTruncated = frames.length > RENDERER_CRASH_COMPONENT_FRAME_MAX_COUNT;
  return {
    componentStack: frames
      .slice(0, RENDERER_CRASH_COMPONENT_FRAME_MAX_COUNT)
      .join("\n"),
    componentStackTruncated,
  };
}

/** Validate and normalize untrusted renderer crash diagnostics. */
export function normalizeRendererCrashReport(
  payload: unknown,
): RendererCrashReportPayload | null {
  if (payload === null || typeof payload !== "object") return null;
  try {
    const record = payload as Record<string, unknown>;
    if (!isRendererCrashRecord(record)) return null;
    return createRendererCrashReport(record);
  } catch {
    return null;
  }
}

type RendererCrashRecord = Record<"errorName", string> & Partial<
  Record<"componentStack" | "errorMessage" | "errorStack", string>
>;

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function isRendererCrashRecord(
  record: Record<string, unknown>,
): record is RendererCrashRecord {
  if (Object.getPrototypeOf(record) !== Object.prototype) return false;
  if (!Object.keys(record).every((key) => RENDERER_CRASH_KEYS.has(key))) return false;
  if (typeof record.errorName !== "string") return false;
  return (
    isOptionalString(record.componentStack) &&
    isOptionalString(record.errorMessage) &&
    isOptionalString(record.errorStack)
  );
}

function createRendererCrashReport(
  record: RendererCrashRecord,
): RendererCrashReportPayload | null {
  const normalizedStack = record.componentStack
    ? normalizeRendererComponentStack(
        record.componentStack.slice(0, RENDERER_CRASH_COMPONENT_STACK_MAX_LENGTH),
      )
    : null;
  if (!normalizedStack && record.errorMessage === undefined && record.errorStack === undefined) {
    return null;
  }
  const stack = normalizedStack ?? { componentStack: "", componentStackTruncated: false };
  return {
    errorName: RENDERER_CRASH_ERROR_NAMES.has(record.errorName) ? record.errorName : "Error",
    ...(record.errorMessage !== undefined
      ? { errorMessage: record.errorMessage.slice(0, RENDERER_CRASH_MESSAGE_MAX_LENGTH) }
      : {}),
    ...(record.errorStack !== undefined
      ? { errorStack: record.errorStack.slice(0, RENDERER_CRASH_ERROR_STACK_MAX_LENGTH) }
      : {}),
    ...stack,
  };
}

/** Accept an authorized, rate-limited renderer crash report and write safe fields. */
export function handleRendererCrashReport(
  event: { sender: { id: number } },
  payload: unknown,
  authorizedSender: unknown = getMainWindow()?.webContents,
): void {
  if (event.sender !== authorizedSender) return;
  const normalized = normalizeRendererCrashReport(payload);
  if (!normalized) return;
  const now = Date.now();
  const recent = (rendererCrashReportTimestamps.get(event.sender.id) ?? []).filter(
    (timestamp) => now - timestamp < RENDERER_CRASH_REPORT_WINDOW_MS,
  );
  if (recent.length >= RENDERER_CRASH_REPORT_LIMIT) return;
  recent.push(now);
  rendererCrashReportTimestamps.set(event.sender.id, recent);
  logger.info("Renderer crash report", {
    errorName: normalized.errorName,
    errorMessage: normalized.errorMessage,
    errorStack: normalized.errorStack,
    componentStack: normalized.componentStack,
    componentStackTruncated: normalized.componentStackTruncated,
  });
}
const bootAt = Date.now() - NodeOS.uptime() * 1000;
const launchRecord = createLaunchRecord({
  launchId,
  appVersion: app.getVersion(),
  t0: process.getCreationTime(),
  bootAt,
  mainModuleStart: MAIN_MODULE_START,
  now: Date.now,
  scheduleDeadline: (finish) => mainRunner.start(Effect.flatMap(LaunchRecord, (record) => record.deadline(finish))),
  fetch: async (usableAt) => {
    const result = await mainRunner.run(Effect.flatMap(LaunchRecord, (record) => record.fetchTelemetry(usableAt)).pipe(
      Effect.match({
        onFailure: (failure) => ({ ok: false as const, failure }),
        onSuccess: (response) => ({ ok: true as const, response }),
      }),
    ));
    if (!result.ok) throw result.failure.cause;
    return result.response;
  },
  write: (record) => {
    try {
      appendLogSync("Launch record", record);
    } catch (error) {
      logger.warn("Launch record write failed", { launchId: record.launchId, error: String(error) });
    }
  },
});
ipcMain.on("launch-mark", (event, name: unknown, at: unknown) => {
  launchRecord.rendererMark(event.sender, getMainWindow()?.webContents, name, at);
});

const OpenInLive = makeOpenInLayer({ platform: hostRuntime.platform });
const LaunchRecordLive = makeLaunchRecordLayer({
  record: launchRecord,
  userData: app.getPath("userData"),
  bootAt,
  fetchTelemetry: (usableAt, signal) => serverRuntime.fetchLaunchTelemetry(usableAt, signal),
});
const mainRuntime = ManagedRuntime.make(Layer.mergeAll(DesktopServerSupervisionLive, DesktopAttachmentsLive, OpenInLive, LaunchRecordLive, DesktopLaunchLive, DesktopWindowLive, ApplicationUpdatesLive));
const mainRunner = makeBoundaryRunner(mainRuntime);
mainRunner.start(Effect.flatMap(LaunchRecord, (record) => record.classifyBoot).pipe(Effect.match({
  onSuccess: (firstSinceBoot) => launchRecord.bootClassified(firstSinceBoot),
  onFailure: (failure) => logger.warn("Launch boot classification failed", { error: String(failure.cause) }),
})));
const serverRuntime = new ServerRuntime({
  runner: mainRunner,
  launch: {
    launchId,
    mark: (name) => launchRecord.mark(name),
    healthy: (serverMode) => launchRecord.serverHealthy(serverMode),
  },
  platform: hostRuntime.platform,
  ipcMain,
  getMainWindow,
  dialog: {
    showMessageBox: (window, options) =>
      dialog.showMessageBox(window as BrowserWindow, options),
  },
  app: { quit: () => app.quit() },
  notification: {
    isSupported: () => Notification.isSupported(),
    create: (options) => new Notification(options),
  },
  powerMonitor,
  powerSaveBlocker,
  getCookieStore: () => session.defaultSession.cookies,
  reliabilityHarnessCapabilityPath: process.env.MCODE_RELIABILITY_CAPABILITY_PATH,
});

const previousLaunchVersion = mainRunner.run(Effect.flatMap(LaunchRecord, (record) => record.readVersion));
const launchDatabaseExists = NodeFS.existsSync(process.env.MCODE_DB_PATH ?? NodePath.join(getMcodeDir(), "mcode.db"));

// Spawning needs no ready app, so overlap Electron startup; connectWindow reports failures after ready.
// --version exits before ready and must not leave a detached server behind.
if (!printsVersion) {
  serverRuntime.beginStart();
}

// ---------------------------------------------------------------------------
// IPC handler registration
// ---------------------------------------------------------------------------

/** Register all native-only IPC handlers. */
function registerIpcHandlers(): void {
  if (isFrontendPerformanceRun()) {
    ipcMain.handle(FRONTEND_PERFORMANCE_METRICS_CHANNEL, (event) => {
      if (event.sender !== getMainWindow()?.webContents) {
        throw new Error("Performance metrics require the main renderer");
      }
      return getFrontendPerformanceMetrics();
    });
    ipcMain.handle(FRONTEND_PERFORMANCE_QUIT_CHANNEL, async (event) => {
      if (event.sender !== getMainWindow()?.webContents) {
        throw new Error("Performance cleanup requires the main renderer");
      }
      await serverRuntime.forceReplace();
      app.quit();
    });
  }

  serverRuntime.registerConnectionHandlers();

  // Native file dialog
  ipcMain.handle(
    "show-open-dialog",
    async (_event, options: Record<string, unknown>) => {
      const mainWindow = getMainWindow();
      if (!mainWindow) return null;
      const result = await dialog.showOpenDialog(mainWindow, {
        properties: ["openDirectory"],
        title: (options?.title as string) || "Select a folder",
      });
      if (result.canceled || result.filePaths.length === 0) return null;
      return result.filePaths[0];
    },
  );

  // Log path
  ipcMain.handle("get-log-path", () => {
    return getLogPath();
  });

  // Recent log lines
  ipcMain.handle("get-recent-logs", (_event, lines: number) => {
    return getRecentLogs(lines);
  });

  // Renderer crash diagnostics are local-only and accepted only from the main app window.
  ipcMain.handle(RENDERER_CRASH_REPORT_CHANNEL, (event, payload: unknown) => {
    const mainWindow = getMainWindow();
    if (!mainWindow) return;
    handleRendererCrashReport(event, payload, mainWindow.webContents);
  });

  /** Ensure a config file exists in the mcode data dir, then open it. */
  async function ensureAndOpenConfigFile(
    fileName: string,
    defaultContent: string,
  ): Promise<string> {
    const dir = getMcodeDir();
    const filePath = NodePath.join(dir, fileName);
    if (!NodeFS.existsSync(filePath)) {
      await NodeFSPromises.mkdir(dir, { recursive: true });
      await NodeFSPromises.writeFile(filePath, defaultContent, "utf8");
    }
    const err = await shell.openPath(filePath);
    if (err) {
      throw new Error(`Failed to open ${fileName}: ${err}`);
    }
    return "";
  }

  ipcMain.handle("open-settings-file", () =>
    ensureAndOpenConfigFile("settings.json", "{}\n"),
  );

  ipcMain.handle("open-keybindings-file", () =>
    ensureAndOpenConfigFile("keybindings.json", "[]\n"),
  );

  // Spellcheck: replace misspelled word under cursor.
  // Registered here (not in setupSpellcheck) so it is only registered once,
  // avoiding "second handler" crashes on macOS window re-creation.
  ipcMain.handle("spellcheck:replace-misspelling", (_event, word: string) => {
    getMainWindow()?.webContents.replaceMisspelling(word);
  });

  // Spellcheck: add word to Chromium's custom dictionary (persists across sessions).
  ipcMain.handle("spellcheck:add-to-dictionary", (_event, word: string) => {
    session.defaultSession.addWordToSpellCheckerDictionary(word);
  });

  // Spellcheck: paste via Electron's native webContents.paste() (execCommand is unreliable).
  ipcMain.handle("spellcheck:paste", () => {
    getMainWindow()?.webContents.paste();
  });

  ipcMain.handle("accessibility:get-support", (event): boolean => {
    if (event.sender !== getMainWindow()?.webContents) {
      throw new Error("Accessibility support requires the main renderer");
    }
    const supported = app.isAccessibilitySupportEnabled();
    if (typeof supported !== "boolean") {
      throw new Error("Electron returned an invalid accessibility support value");
    }
    return supported;
  });

  ipcMain.handle("app:get-hardware-acceleration", (event) => {
    if (event.sender !== getMainWindow()?.webContents) {
      throw new Error("Hardware acceleration state requires the main renderer");
    }
    return { enabled: HARDWARE_ACCELERATION_MODE === "default" };
  });

  async function getCrashDumpsState(directory: string) {
    return {
      enabledAtLaunch: CRASH_DUMPS_ENABLED_AT_LAUNCH,
      directory,
      totalBytes: await crashDumpsTotalBytes(directory),
    };
  }

  ipcMain.handle("app:get-crash-dumps", (event) => {
    if (event.sender !== getMainWindow()?.webContents) {
      throw new Error("Crash dump state requires the main renderer");
    }
    return getCrashDumpsState(app.getPath("crashDumps"));
  });

  ipcMain.handle("app:delete-crash-dumps", async (event) => {
    if (event.sender !== getMainWindow()?.webContents) {
      throw new Error("Crash dump deletion requires the main renderer");
    }
    const directory = app.getPath("crashDumps");
    await deleteCrashDumps(directory);
    return getCrashDumpsState(directory);
  });

  ipcMain.handle("app:relaunch", (event) => {
    if (event.sender !== getMainWindow()?.webContents) {
      throw new Error("Relaunch requires the main renderer");
    }
    app.relaunch();
    app.quit();
  });

  registerPreviewBrowserHandlers(hostRuntime.platform, mainRunner);
  registerVisualPreviewHandlers(mainRunner);
}

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------

// This call must occur before app.whenReady().
if (HARDWARE_ACCELERATION_MODE === "disabled") app.disableHardwareAcceleration();

// Pre-cache compiled V8 bytecode to disk so subsequent launches skip
// re-parsing the renderer bundle (mirrors VS Code's approach).
app.commandLine.appendSwitch("v8-cache-options", "code");

// Instruct Blink to aggressively evict memory caches under idle conditions.
app.commandLine.appendSwitch("aggressive-cache-discard");

// The renderer communicates via a local WebSocket - there is no HTTP content
// worth persisting to disk. Remove the disk cache overhead.
app.commandLine.appendSwitch("disable-disk-cache");

// Cap renderer V8 heap. Browser surfaces load arbitrary third-party
// pages that can exceed 128 MB, so the limit is raised to 2 GB. The main
// renderer still benefits from young-generation capping (2 MB semi-space).
app.commandLine.appendSwitch(
  "js-flags",
  "--max-old-space-size=2048 --max-semi-space-size=2",
);

if (hostRuntime.platform === "win32") {
  app.setAppUserModelId(APP_ID);
}

// Label every surface with the stage, never through app.setName(): userData is
// derived from app.getName(), so renaming would move a packaged nightly's data.
const displayName = appDisplayName(
  resolveBuildStage({
    agentRuntime: process.env.MCODE_AGENT_RUNTIME === "1",
    version: app.getVersion(),
  }),
);
app.setAboutPanelOptions({ applicationName: displayName });

// Tag the main process so `ps`/console output distinguishes the stage.
// process.title does not change app.getName() or the userData path. On packaged
// Windows the Task Manager name comes from the exe VERSIONINFO, not this.
process.title = displayName.replace(/^Mcode/, "Mcode Desktop");

function startupFailure(error: unknown): LaunchFailure {
  if (error instanceof ServerStartupRefusedError) return { kind: "refused", refusal: error.refusal };
  return { kind: "unexpected", message: error instanceof Error ? error.message : String(error) };
}

app.whenReady().then(async () => {
  launchRecord.mark("whenReady");
  let recreateWindowOnActivate: (() => void) | undefined;
  let removeActivation: (() => void) | undefined;
  let launchController: LaunchController | undefined;
  let serverReady = false;
  try {
    console.log(
      `[perf] V8 snapshot: ${globalThis.__v8Snapshot ? "loaded" : "not available"}`,
    );
    console.log(`Mcode v${app.getVersion()} starting`);
    if (hostRuntime.platform === "darwin") {
      app.dock?.setIcon(getWindowIconPath(hostRuntime.platform));
    }
    const windows = await mainRunner.run(Effect.flatMap(DesktopWindow, (desktop) => desktop.open({
      platform: hostRuntime.platform,
      displayName,
      isDesktopDev,
      lifecycleHooks: {
        onReadyToShow: () => launchRecord.mark("readyToShow"),
        disposePreviewForWindow,
        disposeBrowserAutomationForWindow,
        hardenPreviewWebviewAttachment,
        resolvePreviewGuestPreloadPath,
        setupSpellcheck,
        attachServerWindow: (window) => serverRuntime.attachWindow(window),
      },
      closeGuard: {
        getActiveAgentCount: () => serverRuntime.getActiveAgentCount(),
        showMessageBox: (window, options) =>
          dialog.showMessageBox(window, {
            ...options,
            buttons: [...options.buttons],
          }),
        quit: () => app.quit(),
      },
      windowThemeHintPath: NodePath.join(app.getPath("userData"), "window-theme.json"),
      resolveWorkspacePreviewUrl: resolveMcodeWorkspacePreviewUrl,
    }, mainRunner)));

    await mainRunner.run(Effect.flatMap(DesktopAttachments, (attachments) => attachments.register(mainRunner)));
    await mainRunner.run(Effect.flatMap(OpenIn, (openIn) => openIn.register(mainRunner)));

    // Register IPC handlers BEFORE creating the window so the renderer can
    // invoke get-server-url as soon as it loads, without racing the handler.
    registerIpcHandlers();

    // Create window
    desktopWindow = windows;
    const userData = app.getPath("userData");
    const launchClassification = classifyLaunch({ recordedVersion: await previousLaunchVersion, currentVersion: app.getVersion(), databaseExists: launchDatabaseExists });
    let card: BrowserWindow | null = null;
    const updates = await mainRunner.run(Effect.flatMap(ApplicationUpdates, (updates) => updates.open({
      updater: autoUpdater,
      application: app as unknown as ApplicationLifecycle,
      windows: BrowserWindow as unknown as ApplicationWindowProvider,
      timer: {
        setTimeout: (callback, delay) => startTimeout(delay, callback),
        clearTimeout: (handle) => { if (typeof handle === "function") handle(); },
        setInterval: (callback, delay) => startInterval(delay, callback),
        clearInterval: (handle) => { if (typeof handle === "function") handle(); },
        setImmediate: (callback) => mainRunner.start(Effect.callback<void>((resume) => {
          const immediate = setImmediate(() => resume(Effect.sync(callback)));
          return Effect.sync(() => clearImmediate(immediate));
        })),
      } satisfies UpdateTimer,
      settings: () => loadUpdaterSettings(app.getVersion()),
      ipc: ipcMain as unknown as ApplicationUpdateIpc,
      forceReplace: () => serverRuntime.forceReplace(),
      getActiveAgentCount: () => serverRuntime.getActiveAgentCount(),
    }, mainRunner)));
    keepReleaseNotesForInstall(updates, userData);
    registerWhatsNewHandlers(ipcMain as unknown as ApplicationUpdateIpc, {
      isFreshInstall: launchClassification === "fresh",
      readNotes: () => readInstalledReleaseNotes(userData, app.getVersion()),
    });
    const session = await mainRunner.run(Effect.flatMap(DesktopLaunch, (launch) => launch.open({
      classification: launchClassification,
      createMain: (show) => { windows.createWindow({ show }); launchRecord.mark("windowCreated"); },
      revealMain: () => windows.getMainWindow()?.show(),
      hideMain: () => windows.getMainWindow()?.hide(),
      writeVersion: () => {
        mainRunner.start(Effect.flatMap(LaunchRecord, (record) => record.writeVersion(app.getVersion())).pipe(
          Effect.match({ onSuccess: () => undefined, onFailure: (failure) => console.warn("Could not record launch version", failure.cause) }),
        ));
      },
      showCard: (isReady) => {
        card = createLaunchWindow({ themeHintPath: NodePath.join(userData, "window-theme.json"), quit: () => app.quit(), isReady });
      },
      closeCard: () => { card?.close(); card = null; },
      publish: (state) => {
        if (card && !card.isDestroyed()) card.webContents.send("launch:state", state);
      },
      updates,
      connect: () => serverRuntime.connectWindow(),
      retryStart: () => serverRuntime.retryStart(),
      classifyFailure: startupFailure,
      observeStartup: (listener) => serverRuntime.observeStartup(listener),
      registerIpc: (session) => registerLaunchIpc({ ipc: ipcMain, getContents: () => card?.webContents, getState: () => session.controller.getCardState(), resize: (height) => { if (card && !card.isDestroyed() && resizeLaunchWindow(card, height, hostRuntime.platform)) session.controller.cardVisible(); }, quit: () => app.quit(), retry: session.retry, installUpdate: () => { mainRunner.start(session.installUpdate); }, dataDir: getMcodeDir(), writeClipboard: (text) => clipboard.writeText(text), openPath: (path) => shell.openPath(path) }),
    }, mainRunner)));
    const controller = session.controller;
    launchController = controller;

    // macOS: re-create window when dock icon is clicked
    recreateWindowOnActivate = () => {
      const state = controller.getState();
      if (state.kind !== "failed" && (launchClassification !== "updated" || state.kind === "ready")) windows.recreateWindowIfNeeded();
    };
    removeActivation = windows.registerActivation(recreateWindowOnActivate);

    const port = await mainRunner.run(session.connect);
    serverReady = true;
    console.log(`Server started on port ${port}`);

    serverRuntime.registerLifecycle();
  } catch (error) {
    launchRecord.failed();
    console.error("Failed to start desktop app", error);
    if (!serverReady && launchController) {
      launchController.dispatch({ type: "failed", failure: startupFailure(error) });
      return;
    }
    removeActivation?.();
    const detail =
      error instanceof Error
        ? `${error.message}\n\n${error.stack ?? ""}`
        : String(error);
    dialog.showErrorBox("Mcode failed to start", detail);
    app.quit();
  }
});

app.on("before-quit", () => launchRecord.quit());
// A pending install prevents before-quit until server replacement finishes.
// Dispose at will-quit, after that preparation and the installer's observation.
// Ordinary packaged quit retains its server; dev quit stops it before disposal.
app.on("will-quit", createServerQuitHandler({
  recordQuit: () => launchRecord.quit(),
  isDev: isDesktopDev,
  stopDevServer: () => serverRuntime.stopServerForDevQuit(),
  disposeRuntime: () => mainRuntime.dispose(),
  quit: () => app.quit(),
  logError: (message, error) => console.error(message, error),
}));
