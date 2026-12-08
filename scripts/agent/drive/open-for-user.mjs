#!/usr/bin/env bun
/**
 * Opens the running worktree app for the user to drive after an agent hands off a change.
 *
 * Usage: bun scripts/agent/drive/open-for-user.mjs --host web|electron [--path /route]
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { isPidAlive } from "../agent-down.mjs";
import { MANAGED_DESKTOP_SESSION_FILE } from "../managed-desktop.mjs";
import { parsePidFile } from "../runtime-processes.mjs";
import { assertRuntimeFileSafe, getRuntimePaths, resolveRepoRoot } from "../runtime-contract.mjs";
import { openSession } from "./session.mjs";
import { setElectronWindowState } from "./window-state.mjs";

const USAGE = "Usage: bun scripts/agent/drive/open-for-user.mjs --host web|electron [--path /route]";

/**
 * The web browser records its PID here because agent:down stops every PID file in .dev/pids,
 * so stopping the runtime also closes a browser the user left open.
 */
export const HANDOFF_BROWSER_PID_FILE = "handoff-browser.pid";

/**
 * Parses the opener's arguments and throws a usage error for anything it cannot open safely.
 *
 * @param {string[]} argv arguments after the script path
 * @returns {{ host: "web" | "electron", path: string | null }}
 */
export function parseOpenForUserArgs(argv) {
  const values = readFlagValues(argv);
  if (values.host !== "web" && values.host !== "electron") {
    throw new Error(`--host must be web or electron, got '${values.host ?? ""}'. ${USAGE}`);
  }
  if (values.path !== undefined) assertAppPath(values.path);
  return { host: values.host, path: values.path ?? null };
}

function readFlagValues(argv) {
  const values = { host: undefined, path: undefined };
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index].replace(/^--/, "");
    if (!argv[index].startsWith("--") || !(name in values)) throw new Error(`Unknown argument '${argv[index]}'. ${USAGE}`);
    if (values[name] !== undefined) throw new Error(`--${name} was given twice. ${USAGE}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`--${name} needs a value. ${USAGE}`);
    values[name] = value;
  }
  return values;
}

function assertAppPath(path) {
  // A path that names a scheme or another host would point the user's window away from this worktree's app.
  if (!path.startsWith("/") || path.includes("://") || /^\/[/\\]/.test(path)) {
    throw new Error(`--path must be an app route starting with one '/', got '${path}'.`);
  }
}

async function openWebForUser(repoRoot, path) {
  const pidFile = NodePath.join(getRuntimePaths(repoRoot).pidsDir, HANDOFF_BROWSER_PID_FILE);
  assertNoLiveHandoffBrowser(pidFile);
  const session = await openSession({ repoRoot, host: "web", visible: true });
  const browser = session.page.context().browser();
  const closed = new Promise((resolveClosed) => browser.on("disconnected", resolveClosed));
  // Closing the only window ends the page before Chromium exits; close the browser so this process exits too.
  session.page.on("close", () => void browser.close().catch(() => {}));
  NodeFS.writeFileSync(pidFile, `${process.pid}\n`, { mode: 0o600 });
  const removePidFile = () => removeOwnPidFile(pidFile);
  process.on("exit", removePidFile);
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => void session.close().finally(() => process.exit(0)));
  if (path) await session.page.goto(appRouteUrl(session.page.url(), path).href, { waitUntil: "domcontentloaded" });
  const shown = new URL(session.page.url());
  console.log(`Opened ${shown.origin}${shown.pathname} for you. Close the browser window when you are done.`);
  await closed;
}

function assertNoLiveHandoffBrowser(pidFile) {
  assertRuntimeFileSafe(pidFile, "handoff browser PID file", true);
  if (!NodeFS.existsSync(pidFile)) return;
  let pid = null;
  try {
    pid = parsePidFile(pidFile);
  } catch {
    // A malformed record names no process to protect; the new browser replaces it.
  }
  if (pid !== null && isPidAlive(pid)) {
    throw new Error(`A handoff browser is already open (PID ${pid}). Close its window, or run 'bun run --shell system agent:down'.`);
  }
}

function removeOwnPidFile(pidFile) {
  try {
    if (parsePidFile(pidFile) === process.pid) NodeFS.rmSync(pidFile);
  } catch {
    // agent:down already removed the file when it stopped this process.
  }
}

async function openElectronForUser(repoRoot, path) {
  const session = await openSession({ repoRoot, host: "electron", visible: true });
  try {
    setElectronWindowState(readManagedDesktopPid(repoRoot), "normal");
    await session.page.bringToFront();
    // Keep the query string: Electron's app URL carries the server address it signs in with.
    if (path) await session.page.goto(appRouteUrl(session.page.url(), path).href, { waitUntil: "domcontentloaded" });
    console.log("Restored the Mcode desktop window for you. It keeps running under the runtime.");
  } finally {
    await session.close();
  }
}

function readManagedDesktopPid(repoRoot) {
  const sessionFile = NodePath.join(getRuntimePaths(repoRoot).devDir, MANAGED_DESKTOP_SESSION_FILE);
  return JSON.parse(NodeFS.readFileSync(sessionFile, "utf8")).pid;
}

function appRouteUrl(currentUrl, path) {
  const url = new URL(currentUrl);
  const target = new URL(path, url.origin);
  url.pathname = target.pathname;
  url.hash = target.hash;
  if (target.search) url.search = target.search;
  return url;
}

if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  try {
    const { host, path } = parseOpenForUserArgs(process.argv.slice(2));
    const repoRoot = resolveRepoRoot();
    await (host === "web" ? openWebForUser(repoRoot, path) : openElectronForUser(repoRoot, path));
    process.exit(0);
  } catch (error) {
    process.stderr.write(`open-for-user: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
