import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import { Effect } from "effect";
import { DESKTOP_SHUTDOWN_DEADLINE_MS } from "@mcode/shared/node/shutdown-deadlines";
import {
  isPortInRange,
  isProcessAlive,
  isProcessGroupAlive,
  isServerLock,
  isNoSuchProcessError,
  removeServerLockIfUnchanged,
  sameOwnedServerIdentity,
  sameServerLockIdentity,
  type OwnedServerIdentity,
  type ServerLock,
} from "./lock.js";
import { runServerOperation, ServerShutdownFailed } from "./supervision-errors.js";

/** Inputs for stopping the server described by the current lock file. */
export interface StopServerOptions {
  lockPath: string;
  portMin: number;
  portMax: number;
  ownedIdentity: OwnedServerIdentity | null;
  ownedProcess: NodeChildProcess.ChildProcess | null;
  /** Platform selected by the Electron composition root. */
  platform: NodeJS.Platform;
  /** Revalidate the manager generation after waiting and rereading the lock. */
  isCurrentOwner?: () => boolean;
}

/** Outcome details that let the manager update its owned-server state. */
export interface StopServerResult {
  clearOwnedIdentity: boolean;
}

/** Gracefully stop the in-band lock holder and force-kill only an owned process. */
export async function stopServerHeldByLock(
  options: StopServerOptions,
): Promise<StopServerResult> {
  return runServerOperation(stopServerHeldByLockEffect(options));
}

/** Stop a captured lock holder with interruptible waits and an atomic lock release. */
export function stopServerHeldByLockEffect(options: StopServerOptions) {
  return Effect.gen(function* () {
    const lockResult = yield* Effect.try({
      try: () => readLockForShutdown(options),
      catch: (cause) => new ServerShutdownFailed({ cause }),
    });
    if (lockResult.kind !== "lock") return lockResult;
    if (doesNotOwnExpectedLock(lockResult.lock, options.ownedIdentity)) {
      return { clearOwnedIdentity: true };
    }
    yield* requestGracefulShutdown(lockResult.lock);
    const processAlive = yield* waitForProcessTreeExit(lockResult.lock.pid, options.platform);
    const forceResult = yield* forceStopOwnedProcessIfNeeded(lockResult.lock, processAlive, options);
    if (forceResult.lostOwnership) return { clearOwnedIdentity: true };
    return yield* Effect.uninterruptible(Effect.try({
      try: () => removeUnchangedLock(lockResult.lock, options.lockPath),
      catch: (cause) => new ServerShutdownFailed({ cause }),
    }));
  });
}

/** Lock parsing result for an updater shutdown request. */
type ShutdownLockResult =
  | { kind: "lock"; lock: ServerLock }
  | { kind: "foreign"; clearOwnedIdentity: false }
  | { kind: "missing"; clearOwnedIdentity: true };

/** Read a valid in-band lock before any health probe or process action. */
function readLockForShutdown(options: StopServerOptions): ShutdownLockResult {
  if (!NodeFS.existsSync(options.lockPath)) {
    return { kind: "missing", clearOwnedIdentity: true };
  }
  const parsedLock = readRawLockForShutdown(options.lockPath);
  if (parsedLock === null) return { kind: "missing", clearOwnedIdentity: true };
  if (isForeignPortLock(parsedLock, options.portMin, options.portMax)) {
    return { kind: "foreign", clearOwnedIdentity: false };
  }
  if (!isServerLock(parsedLock)) {
    throw new Error(`Invalid server lock file ${options.lockPath}`);
  }
  return { kind: "lock", lock: parsedLock };
}

/** Read a raw lock file and preserve meaningful filesystem errors. */
function readRawLockForShutdown(lockPath: string): unknown {
  try {
    return JSON.parse(NodeFS.readFileSync(lockPath, "utf-8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return null;
    }
    throw new Error(`Unable to read server lock file ${lockPath}`, {
      cause: error,
    });
  }
}

/** Return whether a malformed lock still names a different desktop-mode port. */
function isForeignPortLock(
  value: unknown,
  portMin: number,
  portMax: number,
): boolean {
  if (!value || typeof value !== "object") return false;
  const port = (value as { port?: unknown }).port;
  return (
    typeof port === "number" &&
    Number.isFinite(port) &&
    !isPortInRange(port, portMin, portMax)
  );
}

/** Return whether a lock changed after this manager started its server. */
function doesNotOwnExpectedLock(
  lock: ServerLock,
  ownedIdentity: OwnedServerIdentity | null,
): boolean {
  return (
    ownedIdentity !== null && !sameOwnedServerIdentity(lock, ownedIdentity)
  );
}

/** Request authenticated graceful server shutdown before process-tree fallback. */
function requestGracefulShutdown(lock: ServerLock) {
  return Effect.promise(async (signal) => {
    try {
      await fetch(`http://127.0.0.1:${lock.port}/shutdown`, {
        method: "POST",
        signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
        headers: {
          Authorization: `Bearer ${lock.authToken}`,
          "X-Mcode-Shutdown-Reason": "desktop-update-exit",
        },
      });
    } catch {
      // A hung or already-exited server reaches the process-tree fallback.
    }
  });
}

/** Wait beyond the server watchdog for its process leader and POSIX group to exit. */
function waitForProcessTreeExit(
  pid: number,
  platform: NodeJS.Platform,
) {
  return Effect.gen(function* () {
    const deadline = Date.now() + DESKTOP_SHUTDOWN_DEADLINE_MS;
    while (Date.now() < deadline) {
      if (!isProcessAlive(pid) && !isProcessGroupAlive(pid, platform)) return false;
      yield* Effect.sleep(200);
    }
    return isProcessAlive(pid) || isProcessGroupAlive(pid, platform);
  });
}

/** Result of an owned-process force-stop operation. */
interface ForceStopResult {
  lostOwnership: boolean;
}

/** Force-kill a remaining process only when this manager owns its lock identity. */
function forceStopOwnedProcessIfNeeded(
  lock: ServerLock,
  processAlive: boolean,
  options: StopServerOptions,
) {
  return Effect.gen(function* () {
    const result = yield* Effect.try({
      try: (): ForceStopResult => {
        if (!processAlive) return { lostOwnership: false };
        if (!options.ownedIdentity) throwUnownedProcessError(lock.pid);
        if (!isLiveOwnedProcess(options.ownedProcess, lock.pid)) throwUnownedProcessError(lock.pid);
        if (!hasCurrentOwnedLock(lock, options) || options.isCurrentOwner?.() === false) {
          return { lostOwnership: true };
        }
        forceKillServerProcessTree(lock.pid, options.platform);
        return { lostOwnership: false };
      },
      catch: (cause) => new ServerShutdownFailed({ cause }),
    });
    if (processAlive && !result.lostOwnership) yield* confirmPosixProcessGroupExit(lock.pid, options.platform);
    return result;
  });
}

/** Return whether the original owned child still proves the PID is safe to stop. */
function isLiveOwnedProcess(
  child: NodeChildProcess.ChildProcess | null,
  pid: number,
): boolean {
  return (
    child !== null &&
    child.pid === pid &&
    child.exitCode === null &&
    child.signalCode === null
  );
}

/** Throw when graceful shutdown leaves a process that this manager does not own. */
function throwUnownedProcessError(pid: number): never {
  throw new Error(
    `Server process ${pid} still running after graceful shutdown; refusing to terminate unrelated process`,
  );
}

/** Confirm that the lock still identifies the owned process before force-killing it. */
function hasCurrentOwnedLock(
  lock: ServerLock,
  options: StopServerOptions,
): boolean {
  const currentLock = readCurrentLock(options.lockPath);
  return (
    currentLock !== null &&
    options.ownedIdentity !== null &&
    sameOwnedServerIdentity(currentLock, options.ownedIdentity) &&
    sameServerLockIdentity(currentLock, lock)
  );
}

/** Read a currently valid lock without acting on a replacement or deleted lock. */
function readCurrentLock(lockPath: string): ServerLock | null {
  try {
    const lock: unknown = JSON.parse(NodeFS.readFileSync(lockPath, "utf-8"));
    return isServerLock(lock) ? lock : null;
  } catch {
    return null;
  }
}

/** Kill the server leader and all provider subprocesses that it owns. */
export function forceKillServerProcessTree(pid: number, platform: NodeJS.Platform): void {
  try {
    if (platform === "win32") {
      NodeChildProcess.execFileSync("taskkill", ["/T", "/F", "/PID", String(pid)], {
        stdio: "ignore",
        timeout: 5_000,
        windowsHide: true,
      });
      return;
    }
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (isNoSuchProcessError(error)) return;
    throw new Error(`Failed to terminate server process tree ${pid}`, {
      cause: error,
    });
  }
}

/** Recheck that a forced POSIX process group no longer exists. */
function confirmPosixProcessGroupExit(
  pid: number,
  platform: NodeJS.Platform,
) {
  return Effect.gen(function* () {
    if (platform === "win32") return;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && isProcessGroupAlive(pid, platform)) {
      yield* Effect.sleep(200);
    }
    if (isProcessGroupAlive(pid, platform)) {
      return yield* Effect.fail(new ServerShutdownFailed({ cause: new Error(
        `Server process tree ${pid} still running after termination`,
      ) }));
    }
  });
}

/** Unlink the lock only when the exact stopped server still owns it. */
function removeUnchangedLock(
  lock: ServerLock,
  lockPath: string,
): StopServerResult {
  removeServerLockIfUnchanged(lockPath, lock);
  return { clearOwnedIdentity: true };
}
