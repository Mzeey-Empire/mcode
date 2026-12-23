import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import { readPortsFile, readRecordedRuntimeMode } from "../runtime-contract.mjs";
import { MANAGED_DESKTOP_SESSION_FILE } from "../managed-desktop.mjs";
import { connectElectronSession, disconnectElectronSession, reloadElectronAppPage } from "./electron-session.mjs";
import { WEB_RECORDING_ARGS } from "./record-web-tab.mjs";
import { setElectronWindowSize, setElectronWindowState } from "./window-state.mjs";

/**
 * Attaches a browser client to an already running worktree runtime. `deviceScaleFactor` applies to
 * the web host only: 2 doubles the pixels of its screenshots and recordings.
 */
export async function openSession({ repoRoot, host, visible = false, deviceScaleFactor = 1 }) {
  if (host !== "web" && host !== "electron") throw new Error("host must be web or electron");
  const startCommand = `bun run --shell system agent:up${host === "electron" ? " --desktop" : ""}`;
  const ports = readSessionRuntime(repoRoot, host, startCommand);
  await requireRuntimeHealth(ports, startCommand);
  const playwright = NodeModule.createRequire(NodePath.join(repoRoot, ".dev", "playwright-scratch", "package.json"))("playwright");
  if (host === "web") {
    const client = await openWebSession({ playwright, ports, visible, deviceScaleFactor });
    return {
      host,
      repoRoot: NodePath.resolve(repoRoot),
      page: client.page,
      async reload() {
        await client.page.reload({ waitUntil: "domcontentloaded" });
        await waitForShell(client.page);
      },
      resize: (size) => client.page.setViewportSize(size),
      capture: (outputPath) => client.page.screenshot({ path: outputPath }),
      close: () => client.browser.close(),
    };
  }
  const sessionFile = NodePath.join(repoRoot, ".dev", MANAGED_DESKTOP_SESSION_FILE);
  if (!NodeFS.existsSync(sessionFile)) throw new Error(`Managed Electron is not running. Run '${startCommand}', then 'bun run agent:ready'.`);
  const session = await connectElectronSession({ playwright, repoRoot, sessionFileName: MANAGED_DESKTOP_SESSION_FILE });
  try {
    if (!visible) setElectronWindowState(session.pid, "minimized");
    await waitForShell(session.page);
  } catch (error) {
    await disconnectElectronSession(session);
    throw error;
  }
  return {
    host,
    repoRoot: session.repoRoot,
    get page() { return session.page; },
    /** Restores the owned desktop window and reports whether Windows gave it foreground focus. */
    async showForUser() {
      setElectronWindowState(session.pid, "normal");
      await session.page.bringToFront();
      await session.page.evaluate(() => {
        window.focus();
      });
      // Renderer focus can be true while another native window still owns the foreground.
      const state = setElectronWindowState(session.pid, "foreground");
      return { foreground: state === "foreground" };
    },
    async reload() {
      session.page = await reloadElectronAppPage(session.context, session.page, session.appUrl);
      await waitForShell(session.page);
    },
    async resize(size) {
      setElectronWindowState(session.pid, "normal");
      await setElectronWindowSize(session.page, size);
      if (!visible) setElectronWindowState(session.pid, "minimized");
    },
    capture: (outputPath) => session.page.screenshot({ path: outputPath }),
    close: () => disconnectElectronSession(session),
  };
}

function readSessionRuntime(repoRoot, host, startCommand) {
  const mode = readRecordedRuntimeMode(repoRoot);
  if (mode === null) throw new Error(`No runtime is running. Run '${startCommand}', then 'bun run agent:ready'.`);
  if (host === "electron" && mode !== "desktop") {
    throw new Error("Electron requires desktop mode. Run 'bun run --shell system agent:down', then 'bun run --shell system agent:up --desktop' and 'bun run agent:ready'.");
  }
  const ports = readPortsFile(repoRoot);
  if (host === "web" && mode === "desktop" && ports.serverPort === null) {
    throw new Error("Electron has not published its server port. Run 'bun run agent:ready' after 'bun run --shell system agent:up --desktop'.");
  }
  if (!ports.appUrl) throw new Error(`A web app is required. Run 'bun run --shell system agent:down', then '${startCommand}' and 'bun run agent:ready'.`);
  return ports;
}

async function requireRuntimeHealth(ports, startCommand) {
  let healthy = false;
  try {
    healthy = (await fetch(ports.healthUrl, { signal: AbortSignal.timeout(3000) })).ok;
  } catch {
    // A stopped runtime can leave its ports contract behind.
  }
  if (!healthy) throw new Error(`No runtime is running at the recorded endpoint. Run '${startCommand}', then 'bun run agent:ready'.`);
}

/** Launches the shared web client, allowing journey hooks before the first navigation. */
export async function openWebSession({ playwright, ports, visible = false, deviceScaleFactor = 1, executablePath = findChromiumPath(), beforeNavigate }) {
  const browser = await playwright.chromium.launch({ headless: !visible, executablePath, args: WEB_RECORDING_ARGS });
  try {
    const context = await browser.newContext({ deviceScaleFactor });
    await context.addCookies([{ name: ports.seedLogin.cookieName, value: ports.seedLogin.token, url: ports.appUrl }]);
    await beforeNavigate?.(context);
    const page = await context.newPage();
    // A cold Vite optimizer bundles dependencies on the first request; that took about 50s on 2026-12-08.
    await page.goto(ports.appUrl, { waitUntil: "domcontentloaded", timeout: 120_000 });
    await waitForShell(page);
    return { host: "web", browser, context, page };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

async function waitForShell(page) {
  try {
    await page.locator('[data-testid="sidebar"][data-hydrated="true"]').waitFor({ state: "visible", timeout: 30_000 });
  } catch (cause) {
    if (cause.name !== "TimeoutError") throw cause;
    throw new Error("Mcode sidebar never finished loading its workspaces and threads (data-hydrated stayed false).", { cause });
  }
}

function findChromiumPath() {
  return ["C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"].find((path) => NodeFS.existsSync(path));
}
