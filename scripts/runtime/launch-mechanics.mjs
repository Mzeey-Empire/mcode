import * as NodeModule from "node:module";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import { assertRuntimeDirectorySafe } from "../agent/runtime-contract.mjs";

// A measured cold server start took 73,041 ms, and cold Vite optimization took about 50 s.
const HTTP_STARTUP_TIMEOUT_MS = 180_000;

/** Resolve the local Electron executable for the workspace. */
export function resolveElectronBinary(rootDir) {
  try {
    const desktopRequire = NodeModule.createRequire(NodePath.resolve(rootDir, "apps", "desktop", "package.json"));
    const electronPath = desktopRequire("electron");
    return NodeFS.existsSync(electronPath) ? electronPath : null;
  } catch {
    return null;
  }
}

/** Resolve the Bun executable that runs the backend server. */
export function resolveBunBinary() {
  if (process.versions.bun && NodeFS.existsSync(process.execPath)) return process.execPath;
  if (process.env.BUN && NodeFS.existsSync(process.env.BUN)) return process.env.BUN;
  throw new Error("Bun executable not found. Run this launcher with Bun or set BUN to its absolute path.");
}

/** Ensure the runtime directories required by a launcher exist. */
export function prepareRuntimeDirectories(paths) {
  for (const directory of [
    paths.dbDir,
    paths.logsDir,
    paths.pidsDir,
    paths.playwrightScratchDir,
    paths.electronDir,
  ]) {
    assertRuntimeDirectorySafe(directory, "runtime directory", true);
    NodeFS.mkdirSync(directory, { recursive: true });
  }
}

/** Poll an HTTP endpoint until it returns a successful response. */
export async function waitForHttpOk(
  url,
  label,
  timeoutMs = HTTP_STARTUP_TIMEOUT_MS,
  { fetchImpl = globalThis.fetch, intervalMs = 300, probeTimeoutMs = 1_000, signal } = {},
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    throwIfStartupAborted(signal);
    if (await probeHttpOk(url, { fetchImpl, probeTimeoutMs, deadline, signal })) {
      throwIfStartupAborted(signal);
      return;
    }
    throwIfStartupAborted(signal);
    await waitForNextHttpProbe(intervalMs, signal);
  }
  throw new Error(`${label} did not become reachable: ${url}`);
}

function throwIfStartupAborted(signal) {
  signal?.throwIfAborted();
}

async function probeHttpOk(url, { fetchImpl, probeTimeoutMs, deadline, signal }) {
  const controller = new AbortController();
  const remainingMs = Math.max(1, deadline - Date.now());
  const probeTimer = setTimeout(() => controller.abort(), Math.min(probeTimeoutMs, remainingMs));
  try {
    const probeSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    return (await fetchImpl(url, { signal: probeSignal })).ok;
  } catch {
    // Retry until the startup deadline.
    return false;
  } finally {
    clearTimeout(probeTimer);
  }
}

async function waitForNextHttpProbe(intervalMs, signal) {
  try {
    await NodeTimersPromises.setTimeout(intervalMs, undefined, { signal });
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  }
}
