import { BrowserWindow, ipcMain, type IpcMainEvent } from "electron";
import { Effect } from "effect";
import { startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { BrowserAutomationKernel } from "./kernel.js";
import {
  BROWSER_AUTOMATION_HEARTBEAT_SUBSCRIBE_CHANNEL,
  BrowserAutomationHeartbeatPulse,
} from "./heartbeat-pulse.js";

let kernel: BrowserAutomationKernel | null = null;
const rendererSubscriptions = new Map<object, { windowId: number; dispose: () => void }>();

/** Registers the bounded high-level IPC surface for visible browser automation. */
export function registerBrowserAutomationHandlers(
  platform: NodeJS.Platform,
  runner: Pick<BoundaryRunner<never>, "start"> = { start: startBoundary },
): void {
  const automationKernel = new BrowserAutomationKernel(platform, runner);
  const heartbeatPulse = new BrowserAutomationHeartbeatPulse(runner);
  runner.start(Effect.scoped(Effect.gen(function* () {
    yield* Effect.acquireRelease(Effect.void, () => Effect.sync(() => {
      heartbeatPulse.dispose();
      automationKernel.dispose();
      for (const subscription of rendererSubscriptions.values()) subscription.dispose();
      ipcMain.removeListener("preview:automation.subscribe", onSubscribe);
      ipcMain.removeListener(BROWSER_AUTOMATION_HEARTBEAT_SUBSCRIBE_CHANNEL, onHeartbeatSubscribe);
    }));
    yield* Effect.never;
  })));
  kernel = automationKernel;
  ipcMain.handle("preview:automation.execute", (event, payload: unknown) => automationKernel.execute(event, payload));
  ipcMain.handle("preview:automation.begin-renderer-operation", (event, payload: unknown) => automationKernel.beginRendererOperation(event, payload));
  ipcMain.handle("preview:automation.finish-renderer-operation", (event, payload: unknown) => automationKernel.finishRendererOperation(event, payload));
  ipcMain.handle("preview:automation.cancel", (_event, requestId: unknown) => automationKernel.cancel(requestId));
  ipcMain.handle("preview:automation.interrupt", (event, target: unknown) => automationKernel.interrupt(event, target));
  ipcMain.handle("preview:automation.hand-back", (event, target: unknown) => automationKernel.handBack(event, target));
  ipcMain.handle("preview:automation.release-agent-control", (event, target: unknown) => automationKernel.releaseAgentControl(event, target));
  ipcMain.handle("preview:automation.describe-target", (event, target: unknown) => automationKernel.describeTarget(event, target));
  ipcMain.handle("preview:automation.media-source", (event, target: unknown) => automationKernel.getMediaSourceId(event, target));
  ipcMain.handle("preview:automation.recording-cursor", (event, target: unknown) => automationKernel.setRecordingCursor(event, target));
  ipcMain.handle("preview:open-guest-devtools", (event, target: unknown) => automationKernel.openDevTools(event, target));
  const onSubscribe = (event: IpcMainEvent) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return;
    if (rendererSubscriptions.has(event.sender)) return;
    const unsubscribeController = automationKernel.subscribe(win.id, (state) => {
      if (!event.sender.isDestroyed()) event.sender.send("preview:automation.controller", state);
    });
    const unsubscribePointer = automationKernel.subscribePointer(win.id, (pointer) => {
      if (!event.sender.isDestroyed()) event.sender.send("preview:automation.pointer", pointer);
    });
    const dispose = () => {
      event.sender.removeListener("destroyed", dispose);
      unsubscribeController();
      unsubscribePointer();
      rendererSubscriptions.delete(event.sender);
    };
    rendererSubscriptions.set(event.sender, { windowId: win.id, dispose });
    event.sender.once("destroyed", dispose);
  };
  const onHeartbeatSubscribe = (event: IpcMainEvent) => {
    heartbeatPulse.subscribe(event.sender);
  };
  ipcMain.on("preview:automation.subscribe", onSubscribe);
  ipcMain.on(BROWSER_AUTOMATION_HEARTBEAT_SUBSCRIBE_CHANNEL, onHeartbeatSubscribe);
}

/** Disposes browser automation resources owned by one closing BrowserWindow. */
export function disposeBrowserAutomationForWindow(windowId: number): void {
  for (const subscription of rendererSubscriptions.values()) {
    if (subscription.windowId === windowId) subscription.dispose();
  }
  getBrowserAutomationKernel().disposeWindow(windowId);
}

/** Returns bounded automation counters for diagnostics and stress tests. */
export function getBrowserAutomationCounters(): ReturnType<BrowserAutomationKernel["getCounters"]> {
  return getBrowserAutomationKernel().getCounters();
}

/** Return the configured kernel after the Electron composition root registered it. */
function getBrowserAutomationKernel(): BrowserAutomationKernel {
  if (kernel === null) throw new Error("Browser automation handlers are not registered");
  return kernel;
}
