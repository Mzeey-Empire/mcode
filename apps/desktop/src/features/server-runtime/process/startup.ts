import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import { Effect } from "effect";
import type { BoundaryRunner } from "@mcode/shared/effect";
import { delay, isProcessAlive, type ServerLock } from "./lock.js";
import { runServerOperation, ServerProcessStartFailed, StartupLockUnavailable } from "./supervision-errors.js";

/**
 * Time to wait for another Electron instance to finish starting the server.
 * Must exceed the lock holder's own startup budget so an awaited local data
 * migration is never mistaken for a stuck startup.
 */
const STARTUP_LOCK_TIMEOUT_MS = 10 * 60_000 + 15_000;

/** Interval between lock-owned server probes while another instance starts it. */
const STARTUP_LOCK_POLL_INTERVAL_MS = 200;

/**
 * Grace period before reclaiming a sentinel with no readable owner file. A
 * healthy owner writes its owner file immediately after creating the sentinel
 * directory; several seconds without one means the writer died mid-creation.
 */
const STARTUP_LOCK_OWNERLESS_GRACE_MS = 5_000;

/** Unique ownership data for a server startup sentinel. */
export interface StartupLockOwner {
  pid: number;
  token: string;
}

/** Result of acquiring the inter-process server startup lock. */
export type StartupLockResult =
  | { kind: "acquired"; owner: StartupLockOwner }
  | { kind: "existing"; lock: ServerLock };

/** Dependencies for server startup-lock acquisition. */
export interface StartupLockDependencies {
  readonly createLock: () => StartupLockOwner | null;
  readonly releaseLock: (owner: StartupLockOwner) => void;
  readonly removeOwnerlessLock: () => void;
  readonly readLockOwner: () => StartupLockOwner | null;
  readonly isOwnerAlive: (pid: number) => boolean;
  readonly findExistingServer: () => Promise<ServerLock | null>;
  readonly wait: (timeoutMs: number) => Promise<void>;
  readonly now: () => number;
}

/** Create filesystem-backed startup-lock dependencies. */
export function createStartupLockDependencies(
  sentinelPath: string,
  findExistingServer: () => Promise<ServerLock | null>,
): StartupLockDependencies {
  return {
    createLock: () => tryCreateStartupLock(sentinelPath),
    releaseLock: (owner) => releaseStartupLock(sentinelPath, owner),
    removeOwnerlessLock: () => {
      try {
        NodeFS.rmSync(sentinelPath, { recursive: true, force: true });
      } catch {
        // A concurrent owner may still be writing; the next poll retries.
      }
    },
    readLockOwner: () => readStartupLockOwner(sentinelPath),
    isOwnerAlive: isProcessAlive,
    findExistingServer,
    wait: delay,
    now: Date.now,
  };
}

/** Wait for a lock-owned server, then reclaim an abandoned startup lock. */
export function acquireStartupLock(
  dependencies: StartupLockDependencies,
  timeoutMs = STARTUP_LOCK_TIMEOUT_MS,
): Promise<StartupLockResult> {
  return runServerOperation(acquireStartupLockEffect(dependencies, timeoutMs));
}

/** Acquire the cross-process sentinel, preserving its owner-token and reclaim rules. */
export function acquireStartupLockEffect(
  dependencies: StartupLockDependencies,
  timeoutMs = STARTUP_LOCK_TIMEOUT_MS,
): Effect.Effect<StartupLockResult, StartupLockUnavailable> {
  const attempt = <A>(evaluate: () => A) => Effect.try({
    try: evaluate,
    catch: (cause) => new StartupLockUnavailable({ cause }),
  });
  return Effect.gen(function* () {
    const owner = yield* attempt(dependencies.createLock);
    if (owner) return { kind: "acquired", owner };
    console.log("[server-manager] Startup lock held by another process, waiting for server");
    const deadline = dependencies.now() + timeoutMs;
    let ownerlessSince: number | null = null;
    for (;;) {
      // Scoped acquisition masks the token handoff, but never the waits on another owner.
      const existing = yield* Effect.interruptible(Effect.tryPromise({
        try: dependencies.findExistingServer,
        catch: (cause) => new StartupLockUnavailable({ cause }),
      }));
      if (existing) return { kind: "existing", lock: existing };
      const acquired = yield* attempt(() => {
        const currentOwner = dependencies.readLockOwner();
        if (currentOwner && !dependencies.isOwnerAlive(currentOwner.pid)) {
          dependencies.releaseLock(currentOwner);
        }
        const nextOwner = dependencies.createLock();
        if (nextOwner) return nextOwner;
        ownerlessSince = reclaimOwnerlessSentinel(dependencies, currentOwner, ownerlessSince);
        if (dependencies.now() >= deadline) {
          if (currentOwner && dependencies.isOwnerAlive(currentOwner.pid)) {
            throw new Error(`Server startup lock owner ${currentOwner.pid} is still running`);
          }
          throw new Error("Server startup lock owner is unavailable after timeout");
        }
        return null;
      });
      if (acquired) return { kind: "acquired", owner: acquired };
      yield* Effect.interruptible(Effect.tryPromise({
        try: () => dependencies.wait(STARTUP_LOCK_POLL_INTERVAL_MS),
        catch: (cause) => new StartupLockUnavailable({ cause }),
      }));
    }
  });
}

/** Release only this acquisition's token when its startup scope ends. */
export function acquireStartupLockScoped(dependencies: StartupLockDependencies) {
  return Effect.acquireRelease(
    acquireStartupLockEffect(dependencies),
    (result) => Effect.sync(() => {
      if (result.kind === "acquired") {
        dependencies.releaseLock(result.owner);
      }
    }),
  );
}

/**
 * Track how long a blocking sentinel has named no owner and reclaim it once
 * the writer grace expires. A healthy owner writes its owner file immediately
 * after creating the sentinel, so a stable ownerless sentinel means the
 * writer died mid-creation. Returns the first-seen timestamp, or null when an
 * owner exists or a reclaim just ran.
 */
function reclaimOwnerlessSentinel(
  dependencies: StartupLockDependencies,
  owner: StartupLockOwner | null,
  ownerlessSince: number | null,
): number | null {
  if (owner) return null;
  const since = ownerlessSince ?? dependencies.now();
  if (dependencies.now() - since >= STARTUP_LOCK_OWNERLESS_GRACE_MS) {
    // Re-verify immediately before removal: a concurrent acquirer may have
    // written its owner file since our last poll.
    if (!dependencies.readLockOwner()) dependencies.removeOwnerlessLock();
    return null;
  }
  return since;
}

/** Remove only the startup sentinel file owned by the supplied token. */
export function releaseStartupLock(
  sentinelPath: string,
  owner: StartupLockOwner,
): void {
  try {
    NodeFS.unlinkSync(startupOwnerPath(sentinelPath, owner));
  } catch {
    return;
  }
  try {
    NodeFS.rmdirSync(sentinelPath);
  } catch {
    // A replacement owner creates its own token file before this owner releases.
  }
}

/** Try to create an owner-scoped startup sentinel without replacing another owner. */
function tryCreateStartupLock(sentinelPath: string): StartupLockOwner | null {
  const owner = { pid: process.pid, token: NodeCrypto.randomUUID() };
  try {
    NodeFS.mkdirSync(sentinelPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return null;
    throw error;
  }
  try {
    NodeFS.writeFileSync(
      startupOwnerPath(sentinelPath, owner),
      JSON.stringify(owner),
      {
        flag: "wx",
      },
    );
  } catch (error) {
    removeEmptyStartupDirectory(sentinelPath);
    throw error;
  }
  // A stalled writer can land its owner file in this directory after a
  // reclaim removed the original sentinel; refuse to co-own a contested one.
  if (NodeFS.readdirSync(sentinelPath).length > 1) {
    try {
      NodeFS.unlinkSync(startupOwnerPath(sentinelPath, owner));
    } catch {
      // The directory may already be gone; the next poll re-evaluates it.
    }
    return null;
  }
  return owner;
}

/** Read the unique owner recorded in a startup sentinel directory. */
function readStartupLockOwner(sentinelPath: string): StartupLockOwner | null {
  try {
    const ownerFiles = NodeFS.readdirSync(sentinelPath);
    // More than one owner file means two writers raced; no single owner can
    // be trusted, so treat the sentinel as ownerless and let grace reclaim it.
    if (ownerFiles.length !== 1) return null;
    const owner: unknown = JSON.parse(
      NodeFS.readFileSync(NodePath.join(sentinelPath, ownerFiles[0]), "utf-8"),
    );
    return isStartupLockOwner(owner) ? owner : null;
  } catch {
    return null;
  }
}

/** Return whether a value has the expected startup sentinel ownership shape. */
function isStartupLockOwner(value: unknown): value is StartupLockOwner {
  if (!value || typeof value !== "object") return false;
  const owner = value as Partial<StartupLockOwner>;
  return (
    typeof owner.pid === "number" &&
    Number.isSafeInteger(owner.pid) &&
    owner.pid > 0 &&
    typeof owner.token === "string" &&
    owner.token.length > 0
  );
}

/** Return the owner-scoped file path inside a startup sentinel directory. */
function startupOwnerPath(
  sentinelPath: string,
  owner: StartupLockOwner,
): string {
  return NodePath.join(sentinelPath, `${owner.token}.json`);
}

/** Remove a newly created empty sentinel directory after an owner-file write failure. */
function removeEmptyStartupDirectory(sentinelPath: string): void {
  try {
    NodeFS.rmdirSync(sentinelPath);
  } catch {
    // Another process cannot own this directory until this creator removes it.
  }
}

/** Find an available TCP port in a half-open range. */
export function findAvailablePort(
  min: number,
  max: number,
  runner?: BoundaryRunner<never>,
): Promise<number> {
  return runServerOperation(findAvailablePortEffect(min, max), runner);
}

/** Find a free port, closing the current probe if the search is interrupted. */
export function findAvailablePortEffect(min: number, max: number) {
  return Effect.gen(function* () {
    for (let port = min; port < max; port += 1) {
      if (yield* isPortAvailable(port)) return port;
    }
    return yield* Effect.fail(new ServerProcessStartFailed({
      cause: new Error(`No available port found in range ${min}-${max}`),
    }));
  });
}

/** Own the temporary listening socket until its close callback completes. */
function isPortAvailable(port: number): Effect.Effect<boolean, ServerProcessStartFailed> {
  return Effect.callback<boolean, ServerProcessStartFailed>((resume) => {
    const server = NodeNet.createServer();
    server.once("error", () => resume(Effect.succeed(false)));
    try {
      server.listen(port, "127.0.0.1", () => {
        const address = server.address();
        server.close(() => resume(Effect.succeed(typeof address === "object" && address !== null && address.port === port)));
      });
    } catch (cause) {
      server.close(() => {});
      resume(Effect.fail(new ServerProcessStartFailed({ cause })));
    }
    return Effect.sync(() => { server.close(() => {}); });
  });
}
