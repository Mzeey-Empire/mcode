/**
 * Core types for the git executor abstraction.
 */
import type { Effect } from "effect";
import type { GitExecutionError } from "./real-git-executor.js";

/** Options accepted by {@link GitExecutor.exec}. */
export interface GitExecOptions {
  /** Working directory to pass as the CWD of the spawned process. */
  cwd?: string;
  /** Timeout in milliseconds. Defaults to RealGitExecutor.DEFAULT_TIMEOUT (10 s). */
  timeout?: number;
  /** Environment variables to overlay on the server's process.env for the subprocess. */
  env?: NodeJS.ProcessEnv;
  /** Receive stdout chunks while Git runs. Enables the observed execution path. */
  onStdout?: (chunk: string) => void;
  /** Skip retaining stdout when an onStdout consumer collects a bounded result. */
  retainStdout?: boolean;
  /** Receive stderr chunks while Git runs. Enables the observed execution path. */
  onStderr?: (chunk: string) => void;
  /** Written to Git's stdin, which is then closed, for commands that read `--stdin`. */
  input?: string;
}

/** Stdout/stderr pair returned by a successful git invocation. */
export interface GitExecResult {
  /** The raw stdout string (UTF-8). */
  stdout: string;
  /** The raw stderr string (UTF-8). */
  stderr: string;
}

/**
 * Abstraction over running `git <args>`.
 * Inject this interface so tests can swap in {@link FakeGitExecutor} without
 * spawning real processes.
 */
export interface GitExecutor {
  /** Run Git in the caller's fiber when supported by the executor. */
  execEffect?(args: string[], opts?: GitExecOptions): Effect.Effect<GitExecResult, GitExecutionError>;
  /**
   * Run `git` with the given argument list.
   * Rejects with an error when git exits non-zero, mirroring the behaviour of
   * the promisified `child_process.execFile` it wraps.
   */
  exec(args: string[], opts?: GitExecOptions): Promise<GitExecResult>;
}
