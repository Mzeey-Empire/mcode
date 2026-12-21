/**
 * Production git executor.
 * Runs git with per-repo serialisation for mutating commands, a configurable
 * default timeout, and a transparent result cache for cheap rev-parse calls.
 * Read-only commands bypass the queue.
 */

import * as NodeWorkerThreads from "node:worker_threads";
import { Data, Effect, Result, Semaphore } from "effect";
import { runBoundary } from "@mcode/shared/effect";
import { runProcessStart, type ProcessStartRunner } from "../../../../runtime/process/process-start.js";
import { sharedProcessStartWorkerClient } from "../../../../runtime/process/process-start-worker-client.js";
import type { GitExecutor, GitExecOptions, GitExecResult } from "./types.js";

/** A Git run failed; the Promise boundary preserves the worker's original error. */
export class GitExecutionError extends Data.TaggedError("GitExecutionError")<{
  readonly cause: unknown;
}> {}

/** Git subcommands that never mutate repository state in any form. */
const READ_ONLY_COMMANDS = new Set([
  "blame",
  "cat-file",
  "check-ignore",
  "count-objects",
  "describe",
  "diff",
  "for-each-ref",
  "log",
  "ls-files",
  "ls-remote",
  "ls-tree",
  "merge-base",
  "name-rev",
  "rev-list",
  "rev-parse",
  "shortlog",
  "show",
  "show-ref",
  "status",
]);

/** Global git options that consume the following argument as their value. */
const VALUE_TAKING_GLOBAL_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--exec-path"]);

/** Flags that turn `git branch` into a mutation rather than a listing. */
const BRANCH_MUTATION_FLAGS = new Set([
  "-d", "-D", "--delete",
  "-m", "-M", "--move",
  "-c", "-C", "--copy",
  "-f", "--force",
  "-u", "--set-upstream-to", "--unset-upstream",
  "--edit-description",
  "--track", "--no-track",
]);

/** `git config` flags that read values instead of writing them. */
const CONFIG_READ_FLAGS = new Set(["--get", "--get-all", "--get-regexp", "--get-urlmatch", "--list", "-l"]);

/** Read-only arg shapes for subcommands that can also mutate. */
const MIXED_COMMAND_READS: Record<string, (rest: readonly string[]) => boolean> = {
  worktree: (rest) => rest[0] === "list",
  branch: (rest) => rest.every(
    (arg) => arg.startsWith("-") && !BRANCH_MUTATION_FLAGS.has(arg.split("=", 1)[0]!),
  ),
  remote: (rest) => rest.length === 0 || rest[0] === "-v" || rest[0] === "get-url" || rest[0] === "show",
  config: (rest) => rest.some((arg) => CONFIG_READ_FLAGS.has(arg)),
  "symbolic-ref": (rest) => rest.some((arg) => arg === "--short" || arg === "-q" || arg === "--quiet")
    && rest.filter((arg) => !arg.startsWith("-")).length <= 1,
};

/**
 * Classify commands that cannot mutate repository state. Only these bypass
 * the per-directory serialisation queue; every other command keeps the queue
 * so index-, ref-, and worktree-mutating calls cannot race.
 */
function isReadOnlyGitCommand(args: readonly string[]): boolean {
  const index = gitSubcommandIndex(args);
  if (index < 0) return false;
  const command = args[index]!;
  const mixedRead = MIXED_COMMAND_READS[command];
  if (mixedRead) return mixedRead(args.slice(index + 1));
  return READ_ONLY_COMMANDS.has(command);
}

/** Find the subcommand position after any leading global options like `-C`. */
function gitSubcommandIndex(args: readonly string[]): number {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (VALUE_TAKING_GLOBAL_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    return i;
  }
  return -1;
}

/**
 * Production implementation of {@link GitExecutor}.
 *
 * Features:
 * - Serialises concurrent mutating git calls per effective working directory
 *   so that index-mutating operations (worktree add/remove, checkout) do not
 *   race. Read-only commands run unqueued so a slow mutation cannot stall
 *   watchers and other queries on the same repository.
 * - Transparent LRU-style cache for `rev-parse --git-dir` and
 *   `rev-parse --show-toplevel` results keyed by cwd.
 * - Default timeout of 10 s, overridable per call.
 */
export class RealGitExecutor implements GitExecutor {
  /** Default timeout in milliseconds for all git invocations. */
  static readonly DEFAULT_TIMEOUT = 10_000;

  /** Entries exist only while calls are running or waiting for this directory. */
  private readonly queues = new Map<string, { semaphore: Semaphore.Semaphore; users: number }>();

  /**
   * Cache for `rev-parse --git-dir` and `rev-parse --show-toplevel` results.
   * Key format: `"git-dir:<cwd>"` or `"show-toplevel:<cwd>"`.
   */
  private readonly revParseCache = new Map<string, GitExecResult>();

  /**
   * @param runProcess Starts git runs, buffered or streamed. The main thread answers every
   * client request, so by default it hands process starts to the git process
   * worker; worker threads, such as the execution worker, start them inline.
   */
  constructor(
    private readonly runProcess: ProcessStartRunner = NodeWorkerThreads.isMainThread
      ? sharedProcessStartWorkerClient().run
      : runProcessStart,
  ) {}

  /**
   * Run `git` with the given arguments. Mutating commands are serialised per
   * effective cwd; read-only commands run immediately.
   * Results of `rev-parse --git-dir` and `rev-parse --show-toplevel` are
   * cached transparently so repeated probe calls are free.
   */
  async exec(args: string[], opts: GitExecOptions = {}): Promise<GitExecResult> {
    const result = await runBoundary(Effect.result(this.execEffect(args, opts)));
    if (Result.isFailure(result)) throw result.failure.cause;
    return result.success;
  }

  /** Run one Git command with cancellation owned by its calling fiber. */
  execEffect(args: string[], opts: GitExecOptions = {}): Effect.Effect<GitExecResult, GitExecutionError> {
    const readOnly = isReadOnlyGitCommand(args);
    const invoke = Effect.gen({ self: this }, function* () {
      const cacheKey = this.getCacheKey(args);
      // Re-check the cache inside the queue turn in case a concurrent queued
      // operation already populated it while we were waiting.
      const cachedNow = cacheKey ? this.revParseCache.get(cacheKey) : undefined;
      if (cachedNow) return cachedNow;

      const result = yield* this.runGit(args, opts);
      if (cacheKey) {
        this.revParseCache.set(cacheKey, result);
      } else if (!readOnly) {
        this.invalidateRevParseCacheForCwd(this.getEffectiveCwd(args, opts));
      }
      return result;
    });

    if (readOnly) return invoke;
    return this.enqueue(this.getQueueKey(args, opts), invoke);
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /**
   * Own the queue entry for both waiting and running calls. Interruption removes
   * a waiter without letting later mutations overtake the current command.
   */
  private enqueue<A, E>(key: string, operation: Effect.Effect<A, E>): Effect.Effect<A, E> {
    return Effect.acquireUseRelease(
      Effect.sync(() => {
        const queue = this.queues.get(key) ?? { semaphore: Semaphore.makeUnsafe(1), users: 0 };
        queue.users += 1;
        this.queues.set(key, queue);
        return queue;
      }),
      (queue) => queue.semaphore.withPermit(operation),
      (queue) => Effect.sync(() => {
        queue.users -= 1;
        if (queue.users === 0) this.queues.delete(key);
      }),
    );
  }

  /** Invoke git, returning stdout/stderr as UTF-8 strings. */
  private runGit(
    args: string[],
    opts: GitExecOptions,
  ): Effect.Effect<GitExecResult, GitExecutionError> {
    const { onStdout, onStderr } = opts;
    const observed = onStdout || onStderr;
    return Effect.tryPromise({
      try: (signal) => this.runProcess({
        command: "git",
        args,
        signal,
        timeout: opts.timeout ?? RealGitExecutor.DEFAULT_TIMEOUT,
        ...(opts.env ? { env: { ...process.env, ...opts.env } } : {}),
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        ...(opts.retainStdout === false ? { retainStdout: false } : {}),
        ...(opts.input !== undefined ? { input: opts.input } : {}),
      }, observed ? { ...(onStdout ? { onStdout } : {}), ...(onStderr ? { onStderr } : {}) } : undefined),
      catch: (cause) => new GitExecutionError({ cause }),
    });
  }

  /**
   * Extract the effective working directory from a `-C <path>` arg or
   * `opts.cwd`, used as the serialisation queue key.
   */
  private getQueueKey(args: string[], opts: GitExecOptions): string {
    return this.getEffectiveCwd(args, opts);
  }

  /** Drop cached rev-parse probes for a checkout after mutating git commands. */
  private invalidateRevParseCacheForCwd(cwd: string): void {
    if (cwd === "__global__") return;
    this.revParseCache.delete(`git-dir:${cwd}`);
    this.revParseCache.delete(`show-toplevel:${cwd}`);
  }

  /** Extract the effective working directory from `-C <path>` or `opts.cwd`. */
  private getEffectiveCwd(args: string[], opts: GitExecOptions): string {
    const cIdx = args.indexOf("-C");
    if (cIdx !== -1 && cIdx + 1 < args.length) return args[cIdx + 1]!;
    return opts.cwd ?? "__global__";
  }

  /**
   * Return a deterministic cache key when the command is a cheap read-only
   * rev-parse probe that produces stable output for a given repo checkout.
   * Returns null for all other commands.
   */
  private getCacheKey(args: string[]): string | null {
    if (!args.includes("rev-parse")) return null;
    const cIdx = args.indexOf("-C");
    if (cIdx === -1 || cIdx + 1 >= args.length) return null;
    const cwd = args[cIdx + 1]!;
    if (args.includes("--git-dir")) return `git-dir:${cwd}`;
    if (args.includes("--show-toplevel")) return `show-toplevel:${cwd}`;
    return null;
  }
}
