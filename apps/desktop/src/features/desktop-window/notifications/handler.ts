import { ipcMain, Notification, type BrowserWindow } from "electron";
import type { BoundaryRunner } from "@mcode/shared/effect";
import { Effect } from "effect";

import { parseThreadNotificationRequest, ThreadNotifications } from "./thread-notifications.js";

/** Register `notifications:show`, accepted only from the main window's renderer. */
export function registerThreadNotificationHandler(getMainWindow: () => BrowserWindow | null, runner?: BoundaryRunner<never>): { dispose: () => void; closeWindow: (window: BrowserWindow) => void } {
  let owner: BrowserWindow | null = null;
  let notifications = makeNotifications();
  function makeNotifications() { return new ThreadNotifications({
    getMainWindow,
    notification: {
      isSupported: () => Notification.isSupported(),
      create: (options) => new Notification(options),
    },
  }); }
  const show = (event: Electron.IpcMainInvokeEvent, input: unknown) => {
    const mainWindow = getMainWindow();
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
      throw new Error("Thread notifications require the main renderer");
    }
    if (owner !== mainWindow) {
      notifications.dispose();
      owner = mainWindow;
      notifications = makeNotifications();
    }
    notifications.show(parseThreadNotificationRequest(input));
  };
  ipcMain.handle("notifications:show", (event, input: unknown) => runner ? runner.run(Effect.sync(() => show(event, input))) : show(event, input));
  return {
    dispose: () => { ipcMain.removeHandler("notifications:show"); notifications.dispose(); },
    closeWindow: (window) => { if (owner === window) { notifications.dispose(); owner = null; } },
  };
}
