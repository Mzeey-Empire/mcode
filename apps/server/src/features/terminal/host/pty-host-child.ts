import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
import { Effect } from "effect";
import { startBoundary } from "@mcode/shared/effect";
import { serverModuleUrl } from "../../../runtime/environment/server-module-url.js";
import { WindowsProcessScopeFactory } from "../../../runtime/process/containment/windows-process-scope.js";
import type { PtyHostChild } from "./pty-host-supervisor.js";

/** Options for the isolated Node PTY host child process. */
export interface SpawnPtyHostChildOptions {
  readonly platform: NodeJS.Platform;
  readonly architecture: NodeJS.Architecture;
  readonly entryPath: string;
  readonly executablePath: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly onStderr?: (text: string) => void;
}

/** Resolves the PTY host entry used by the server bundle. */
export function resolvePtyHostEntryPath(
  serverEntryPath: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const serverUrl = serverModuleUrl(NodeURL.pathToFileURL(serverEntryPath).href, env);
  return NodeURL.fileURLToPath(new URL("./pty-host.cjs", serverUrl));
}

/** Resolves the Electron executable that owns the isolated PTY host. */
export function resolvePtyHostExecutable(env: NodeJS.ProcessEnv): string {
  const executablePath = env.MCODE_PTY_HOST_EXECUTABLE;
  if (!executablePath) {
    throw new Error("MCODE_PTY_HOST_EXECUTABLE must identify the Electron PTY host runtime.");
  }
  return executablePath;
}

/** Spawns the separate PTY host with one inherited Node IPC channel. */
export function spawnPtyHostChild(
  options: SpawnPtyHostChildOptions,
): PtyHostChild {
  if (!options.executablePath) {
    throw new Error("PTY host executable path is required.");
  }
  let child!: NodeChildProcess.ChildProcess;
  let failure: { cause: unknown } | undefined;
  const disposeProcess = startBoundary(Effect.callback<void>((resume) => {
    try {
      child = NodeChildProcess.spawn(
        options.executablePath,
        [options.entryPath],
        {
          env: options.env ?? process.env,
          stdio: ["ignore", "ignore", options.onStderr ? "pipe" : "ignore", "ipc"],
          detached: options.platform !== "win32",
          windowsHide: true,
        },
      );
    } catch (cause) {
      failure = { cause };
      resume(Effect.void);
      return Effect.void;
    }
    const closed = () => resume(Effect.void);
    child.once("close", closed);
    return Effect.sync(() => {
      child.off("close", closed);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    });
  }));
  if (failure) throw failure.cause;
  const disposeContainment = createHostContainment(
    child.pid,
    { platform: options.platform, architecture: options.architecture },
    () => child.kill("SIGKILL"),
  );
  if (options.onStderr) {
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", options.onStderr);
  }
  return Object.assign(child, {
    disposeProcess,
    disposeContainment,
  }) as unknown as PtyHostChild;
}

/**
 * Places a spawned PTY host in a Windows job object or relies on its POSIX
 * process group, killing the host when Windows containment fails.
 */
export function createHostContainment(
  pid: number | undefined,
  hostRuntime: Pick<import("@mcode/shared/node/host-runtime").HostRuntime, "platform" | "architecture">,
  terminateOnFailure: () => void,
): () => void {
  if (!pid) return () => undefined;
  if (hostRuntime.platform === "win32") {
    return createWindowsHostContainment(pid, hostRuntime, terminateOnFailure);
  }
  return createPosixHostContainment(pid);
}

function createWindowsHostContainment(
  pid: number,
  hostRuntime: Pick<import("@mcode/shared/node/host-runtime").HostRuntime, "platform" | "architecture">,
  terminateOnFailure: () => void,
): () => void {
  const hostScope = new WindowsProcessScopeFactory(hostRuntime).create();
  const assigned = hostScope.assign(pid);
  if (!assigned.ok) {
    terminateOnFailure();
    hostScope.close();
    throw new Error(assigned.error ?? "Could not contain the isolated PTY host process");
  }
  return () => hostScope.close();
}

function createPosixHostContainment(processGroupId: number): () => void {
  return () => {
    try {
      process.kill(-processGroupId, "SIGKILL");
    } catch {
      // The host process group is already empty.
    }
  };
}
