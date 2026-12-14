import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import { Data, Effect, Result } from "effect";
import { runBoundary } from "@mcode/shared/effect";
import { pathExists } from "../../../shared/filesystem/path-existence.js";

/**
 * Default hard limit for a recursive worktree directory removal.
 * The bound exists for a wedged filesystem call, not throughput: the
 * platform-native commands below clear large trees in seconds, while the
 * previous Node fs.rm payload needed longer than 30s on big node_modules
 * checkouts and kept timing out mid-delete.
 */
export const DEFAULT_WORKTREE_REMOVAL_TIMEOUT_MS = 120_000;

/** Maximum time allowed for confirming that a timed-out remover was killed. */
const KILL_CONFIRMATION_TIMEOUT_MS = 1_000;

/** Captured child output kept for error messages. */
const OUTPUT_TAIL_LIMIT = 2_000;

const REMOVE_SCRIPT = [
  "require('node:fs/promises').rm(process.argv[1], { recursive: true, force: true })",
  ".catch((error) => { console.error(error); process.exitCode = 1; });",
].join(" ");

/** Dependencies used by the bounded child-process deletion boundary. */
export interface WorktreeDirectoryRemoverDependencies {
  spawn?: typeof NodeChildProcess.spawn;
  killTree?: (child: NodeChildProcess.ChildProcess) => void | Promise<void>;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
}

type RemovalCommand = {
  file: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
};

/** A removal failed; the Promise boundary preserves its original error. */
export class WorktreeRemovalError extends Data.TaggedError("WorktreeRemovalError")<{
  readonly cause: unknown;
}> {}

function removalOperation<A>(operation: () => A) {
  return Effect.try({ try: operation, catch: (cause) => new WorktreeRemovalError({ cause }) });
}

/**
 * Pick the fastest correct removal command for the platform.
 * cmd expands %VAR% even inside quotes, so cmd-hostile paths fall back to the
 * Node fs.rm payload; managed worktree names never contain these characters.
 */
function removalCommand(target: string, platform: NodeJS.Platform): RemovalCommand {
  if (platform === "win32") {
    if (!/[%"\r\n]/.test(target)) {
      return {
        file: "cmd.exe",
        args: ["/d", "/s", "/c", `rmdir /s /q "${target}"`],
        // libuv re-quotes arguments containing spaces in a way cmd cannot parse.
        windowsVerbatimArguments: true,
      };
    }
    return { file: process.execPath, args: ["-e", REMOVE_SCRIPT, target] };
  }
  return { file: "rm", args: ["-rf", "--", target] };
}

/** Removes one validated worktree directory in an isolated child process. */
export class WorktreeDirectoryRemover {
  private readonly dependencies: Omit<Required<WorktreeDirectoryRemoverDependencies>, "platform" | "killTree"> & {
    readonly platform: NodeJS.Platform | undefined;
    readonly killTree?: WorktreeDirectoryRemoverDependencies["killTree"];
  };

  constructor(
    dependencies: WorktreeDirectoryRemoverDependencies = {},
  ) {
    this.dependencies = {
      spawn: NodeChildProcess.spawn,
      platform: dependencies.platform,
      timeoutMs: DEFAULT_WORKTREE_REMOVAL_TIMEOUT_MS,
      ...dependencies,
    };
  }

  /**
   * Remove a directory without allowing recursive filesystem work to block
   * the server event loop indefinitely.
   *
   * @param targetPath Absolute worktree directory path.
   * @param timeoutMs Optional test override for the hard child limit.
   */
  async remove(targetPath: string, timeoutMs = this.dependencies.timeoutMs): Promise<void> {
    const result = await runBoundary(Effect.result(this.removeEffect(targetPath, timeoutMs)));
    if (Result.isFailure(result)) throw result.failure.cause;
  }

  /** Own the remover process and its listeners for exactly one removal call. */
  removeEffect(targetPath: string, timeoutMs = this.dependencies.timeoutMs) {
    return Effect.scoped(Effect.gen({ self: this }, function* () {
      const { platform, target } = yield* removalOperation(() => {
        const platform = this.requirePlatform();
        const target = validateRemovalTarget(targetPath, platform);
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
          throw new Error(`Invalid worktree removal timeout: ${timeoutMs}`);
        }
        return { platform, target };
      });
      const removal = yield* Effect.acquireRelease(
        removalOperation(() => {
          const command = removalCommand(target, platform);
          const pathApi = platform === "win32" ? NodePath.win32 : NodePath.posix;
          return observeChild(this.dependencies.spawn(command.file, command.args, {
            cwd: pathApi.parse(target).dir,
            shell: false,
            windowsHide: true,
            detached: platform !== "win32",
            windowsVerbatimArguments: command.windowsVerbatimArguments === true,
            env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
            stdio: ["ignore", "pipe", "pipe"],
          }));
        }),
        (removal) => Effect.gen({ self: this }, function* () {
          if (!removal.hasExited()) {
            // A stale PID must not replace the removal's timeout error.
            const killTree = this.dependencies.killTree;
            yield* killTree
              ? Effect.tryPromise({ try: async () => { await killTree(removal.child); }, catch: () => undefined }).pipe(Effect.ignore)
              : killChildTree(removal.child, platform);
            yield* Effect.promise(() => removal.closed).pipe(
              Effect.timeoutOption(KILL_CONFIRMATION_TIMEOUT_MS),
            );
          }
        }).pipe(Effect.ensuring(Effect.sync(removal.dispose))),
      );
      const exit = yield* Effect.promise(() => removal.exited).pipe(
        Effect.timeoutOrElse({
          duration: timeoutMs,
          orElse: () => Effect.fail(new WorktreeRemovalError({
            cause: new Error(`Worktree directory removal timed out after ${timeoutMs}ms: ${target}`),
          })),
        }),
      );
      yield* removalOperation(() => {
        if ("error" in exit) throw exit.error;
        if (exit.code !== 0) {
          throw new Error(`Worktree directory removal failed${exit.signal ? ` (${exit.signal})` : ` with exit code ${exit.code}`}: ${target}${formatOutputTail(removal.output())}`);
        }
      });
      // cmd's rmdir can exit 0 while leaving locked entries behind.
      const remains = yield* Effect.tryPromise({
        try: () => pathExists(target),
        catch: (cause) => new WorktreeRemovalError({ cause }),
      });
      if (remains) {
        return yield* Effect.fail(new WorktreeRemovalError({
          cause: new Error(`Worktree directory removal reported success but path remains: ${target}`),
        }));
      }
    }));
  }

  private requirePlatform(): NodeJS.Platform {
    if (this.dependencies.platform) return this.dependencies.platform;
    throw new Error("Worktree directory remover platform is required");
  }
}

/** Keep the tail of child output for error messages without unbounded memory. */
function observeChild(child: NodeChildProcess.ChildProcess) {
  type ProcessExit = { code: number | null; signal: NodeJS.Signals | null } | { error: Error };
  let resolveExit!: (exit: ProcessExit) => void;
  let resolveClose!: () => void;
  const exited = new Promise<ProcessExit>((resolve) => { resolveExit = resolve; });
  const closed = new Promise<void>((resolve) => { resolveClose = resolve; });
  let ended = false;
  let tail = "";
  const append = (chunk: unknown) => {
    tail = (tail + String(chunk)).slice(-OUTPUT_TAIL_LIMIT);
  };
  child.stdout?.on("data", append);
  child.stderr?.on("data", append);
  const error = (error: Error) => {
    ended = true;
    resolveExit({ error });
  };
  const close = (code: number | null, signal: NodeJS.Signals | null) => {
    ended = true;
    resolveClose();
    resolveExit({ code, signal });
  };
  child.once("error", error);
  child.once("close", close);
  return {
    child,
    exited,
    closed,
    hasExited: () => ended,
    output: () => tail.trim(),
    dispose: () => {
      child.removeListener("error", error);
      child.removeListener("close", close);
      child.stdout?.removeListener("data", append);
      child.stderr?.removeListener("data", append);
    },
  };
}

function formatOutputTail(tail: string): string {
  return tail ? `; output: ${tail}` : "";
}

/** Validate a child-process deletion target at the filesystem boundary. */
export function validateRemovalTarget(targetPath: string, platform: NodeJS.Platform): string {
  const pathApi = platform === "win32" ? NodePath.win32 : NodePath.posix;
  if (typeof targetPath !== "string" || !pathApi.isAbsolute(targetPath)) {
    throw new Error(`Worktree removal target must be absolute: ${targetPath}`);
  }
  const target = pathApi.resolve(targetPath);
  if (target === pathApi.parse(target).root) {
    throw new Error(`Refusing to remove filesystem root: ${target}`);
  }
  const protectedPaths = [
    { path: NodePath.resolve(process.cwd()), label: "server working directory" },
    { path: NodePath.resolve(process.execPath), label: "server executable" },
  ];
  for (const protectedPath of protectedPaths) {
    if (isEqualOrAncestor(target, protectedPath.path, platform)) {
      throw new Error(`Refusing to remove the ${protectedPath.label}: ${target}`);
    }
  }
  return target;
}

/** Terminate the isolated remover and all of its descendants. */
function killChildTree(child: NodeChildProcess.ChildProcess, platform: NodeJS.Platform) {
  return Effect.scoped(Effect.gen(function* () {
    if (!child.pid) return;
    if (platform === "win32") {
      const killer = yield* Effect.acquireRelease(
        Effect.try({
          try: () => observeChild(NodeChildProcess.spawn("taskkill", ["/T", "/F", "/PID", String(child.pid)], {
            stdio: "ignore", windowsHide: true,
          })),
          catch: (cause) => new WorktreeRemovalError({ cause }),
        }),
        (killer) => removalOperation(() => {
          try { if (!killer.hasExited()) killer.child.kill(); } finally { killer.dispose(); }
        }).pipe(Effect.ignore),
      );
      yield* Effect.promise(() => killer.exited).pipe(Effect.timeoutOption(KILL_CONFIRMATION_TIMEOUT_MS));
      return;
    }
    yield* removalOperation(() => {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
      }
    });
  })).pipe(Effect.ignore);
}

/** Compare path ancestry with Windows case-insensitive semantics. */
function isEqualOrAncestor(candidate: string, protectedPath: string, platform: NodeJS.Platform): boolean {
  const normalizedCandidate = normalizePathForComparison(candidate, platform);
  const normalizedProtectedPath = normalizePathForComparison(protectedPath, platform);
  if (normalizedCandidate === normalizedProtectedPath) return true;
  const separator = platform === "win32" ? "\\" : "/";
  return normalizedProtectedPath.startsWith(
    normalizedCandidate.endsWith(separator) ? normalizedCandidate : `${normalizedCandidate}${separator}`,
  );
}

/** Normalize path text for lexical ancestry checks. */
function normalizePathForComparison(path: string, platform: NodeJS.Platform): string {
  const pathApi = platform === "win32" ? NodePath.win32 : NodePath.posix;
  const normalized = pathApi.resolve(path);
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}
