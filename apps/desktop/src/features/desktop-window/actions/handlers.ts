import { BrowserWindow, ipcMain } from "electron";
import type { BoundaryRunner } from "@mcode/shared/effect";
import { Effect } from "effect";

import {
  DESKTOP_WINDOW_ACTIONS,
  performDesktopWindowAction,
  type DesktopWindowAction,
} from "./window-actions.js";

/** Register the authorized IPC bridge for native window actions. */
export function registerDesktopWindowActionHandler(runner?: BoundaryRunner<never>): () => void {
  const perform = (event: Electron.IpcMainInvokeEvent, action: unknown) => {
    if (
      typeof action !== "string" ||
      !DESKTOP_WINDOW_ACTIONS.has(action as DesktopWindowAction)
    ) {
      throw new Error("Invalid desktop window action");
    }
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window || window.isDestroyed()) return;
    performDesktopWindowAction(window, action as DesktopWindowAction);
  };
  ipcMain.handle("window:perform", (event, action: unknown) => runner ? runner.run(Effect.sync(() => perform(event, action))) : perform(event, action));
  return () => ipcMain.removeHandler("window:perform");
}
