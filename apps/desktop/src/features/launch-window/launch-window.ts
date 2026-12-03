import { BrowserWindow, nativeTheme, screen } from "electron";
import * as NodePath from "node:path";
import { readWindowThemeHint, windowBackgroundColor } from "../desktop-window/lifecycle/window-theme.js";

/** Create the isolated launch renderer, centred in the primary display's usable area. */
export function createLaunchWindow(options: { themeHintPath: string; quit(): void; isReady(): boolean }): BrowserWindow {
  const area = screen.getPrimaryDisplay().workArea;
  const window = new BrowserWindow({
    width: 480, height: 160, x: Math.round(area.x + (area.width - 480) / 2), y: Math.round(area.y + (area.height - 160) / 2),
    frame: false, titleBarStyle: "hidden", resizable: false, maximizable: false, fullscreenable: false, show: false,
    backgroundColor: windowBackgroundColor(readWindowThemeHint(options.themeHintPath), nativeTheme.shouldUseDarkColors),
    webPreferences: { preload: NodePath.join(__dirname, "../preload/preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  window.once("ready-to-show", () => window.show());
  window.on("close", () => { if (!options.isReady()) options.quit(); });
  if (process.env.ELECTRON_RENDERER_URL) {
    const url = new URL(process.env.ELECTRON_RENDERER_URL);
    url.searchParams.set("surface", "launch");
    void window.loadURL(url.toString());
  } else void window.loadFile(NodePath.join(__dirname, "../renderer/index.html"), { search: "surface=launch" });
  return window;
}
