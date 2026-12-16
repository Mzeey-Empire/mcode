/**
 * Snapshot service for capturing git working tree state.
 * Creates tree objects from the working tree and provides diff utilities
 * for comparing snapshots.
 */

import { injectable, inject } from "tsyringe";
import { Effect } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { truncateUnifiedDiff } from "@mcode/shared";
import type { DiffStats } from "@mcode/contracts/models/diff-stats";
import type { GitExecutor } from "../../git/execution/index.js";
import { RealGitExecutor } from "../../git/execution/real-git-executor.js";
import { gitExitCode } from "../../git/execution/git-failure.js";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { RepositoryGitMutationLock } from "../../git/repository-git-mutation-lock.js";
import { isLiteralRepoPath } from "../../git/literal-paths.js";
import { withIndexCopy } from "../../git/temporary-index.js";
import { rawGit, rawPath, readRawStates, restoreRaw, type RawPathState, type RawRestoreEntry } from "./snapshot-raw-state.js";
import { blobIdsAt, planCheckout, pinRecovery, withSnapshotIndex } from "./snapshot-checkout.js";
import type { StoreId } from "./snapshot-store-identity.js";
import { diffPromise, runDiffEffect } from "../diff-effects.js";

/**
 * Upper bound for one working-tree capture, from when it holds the repository lock. A turn that
 * changed about 1,000 files took 17 to 22 s to capture on a 100,000-file repository on Windows,
 * because Git writes one new object file per changed file and folder, at about 9 ms each there.
 */
export const SNAPSHOT_CAPTURE_BUDGET_MS = 60_000;

/** Remaining milliseconds before a capture's shared deadline. */
type CaptureTimeout = () => number;

const MAX_ATTRIBUTED_PATHS = 16_384;
const MAX_PATHS_PER_GIT_CALL = 128;
const MAX_PATHSPEC_CHARS_PER_GIT_CALL = 20_000;

function literalPathspecs(paths: readonly string[]): string[] {
  return [...new Set(paths)]
    .filter(isLiteralRepoPath)
    .map((path) => `:(literal)${path.replaceAll("\\", "/")}`);
}

function batchPathspecGroups(pathGroups: readonly (readonly string[])[]): string[][] {
  const literalGroups = pathGroups
    .map(literalPathspecs)
    .filter((group) => group.length > 0);
  const totalPaths = literalGroups.reduce((total, group) => total + group.length, 0);
  if (totalPaths > MAX_ATTRIBUTED_PATHS) {
    throw new Error(`Snapshot diff is limited to ${MAX_ATTRIBUTED_PATHS} attributed paths`);
  }
  const batches: string[][] = [];
  let current: string[] = [];
  let currentChars = 0;
  for (const group of literalGroups) {
    const groupChars = group.reduce((total, pathspec) => total + pathspec.length, 0);
    if (group.length > MAX_PATHS_PER_GIT_CALL || groupChars > MAX_PATHSPEC_CHARS_PER_GIT_CALL) {
      throw new Error("A related snapshot path group exceeds the Git command limit");
    }
    if (current.length > 0 && (
      current.length + group.length > MAX_PATHS_PER_GIT_CALL
      || currentChars + groupChars > MAX_PATHSPEC_CHARS_PER_GIT_CALL
    )) {
      batches.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(...group);
    currentChars += groupChars;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

function selectedPathGroups(
  filePath: string,
  pathGroups: readonly (readonly string[])[],
): readonly (readonly string[])[] {
  const normalize = (path: string): string => path.replaceAll("\\", "/");
  const connected = new Set([normalize(filePath)]);
  let addedPath = true;
  while (addedPath) {
    addedPath = false;
    for (const group of pathGroups) {
      if (!group.some((path) => connected.has(normalize(path)))) continue;
      for (const path of group) {
        const normalized = normalize(path);
        if (connected.has(normalized)) continue;
        connected.add(normalized);
        addedPath = true;
      }
    }
  }
  return pathGroups.filter((group) => group.some((path) => connected.has(normalize(path))));
}

// Stats are read with -z so paths arrive verbatim; Git otherwise quotes non-ASCII
// names, and those would no longer match the recorded turn paths.
function parseNumstat(stdout: string): Omit<DiffStats, "changeType">[] {
  const fields = stdout.split("\0");
  const stats: Omit<DiffStats, "changeType">[] = [];
  for (let index = 0; index < fields.length;) {
    const [addStr, delStr, ...pathParts] = (fields[index++] ?? "").split("\t");
    if (pathParts.length === 0) continue;
    // Renames leave the path empty and follow with the old and new paths.
    let filePath = pathParts.join("\t");
    if (!filePath) {
      index++;
      filePath = fields[index++] ?? "";
    }
    if (!filePath) continue;
    stats.push({ filePath, additions: numstatCount(addStr), deletions: numstatCount(delStr) });
  }
  return stats;
}

/** Binary files report "-" instead of a line count. */
function numstatCount(value: string | undefined): number {
  return value === "-" ? 0 : parseInt(value ?? "0", 10);
}

/** Map a --name-status letter (A/M/D/R/C/T/U…) to the shared change type. */
function nameStatusChangeType(letter: string): DiffStats["changeType"] {
  if (letter === "A") return "added";
  if (letter === "D") return "deleted";
  if (letter === "R") return "renamed";
  if (letter === "C") return "copied";
  return "modified";
}

function parseNameStatus(stdout: string): Map<string, string> {
  const fields = stdout.split("\0");
  const types = new Map<string, string>();
  for (let index = 0; index < fields.length;) {
    const status = (fields[index++] ?? "").trim();
    if (!status) continue;
    // Rename/copy rows carry the old path before the destination diff path.
    if (status[0] === "R" || status[0] === "C") index++;
    const filePath = fields[index++];
    if (filePath) types.set(filePath, status[0] ?? "M");
  }
  return types;
}

/** Which paths a snapshot diff reads, and whether it hides whitespace changes. */
export interface SnapshotDiffScope {
  readonly allowedPaths?: readonly string[];
  readonly allowedPathGroups?: readonly (readonly string[])[];
  readonly ignoreWhitespace?: boolean;
}

/** A snapshot patch read, optionally narrowed to one file and capped in length. */
export interface SnapshotPatchOptions extends SnapshotDiffScope {
  readonly filePath?: string;
  readonly maxLines?: number;
}

function hasUnsafeDiffRefs(refBefore: string, refAfter: string): boolean {
  return !refBefore || !refAfter || refBefore.startsWith("-") || refAfter.startsWith("-");
}

function getDiffPathspecBatches(
  filePath: string | undefined,
  allowedPaths: readonly string[] | undefined,
  allowedPathGroups: readonly (readonly string[])[] | undefined,
): string[][] | undefined[] {
  const allGroups = allowedPathGroups ?? allowedPaths?.map((path) => [path]);
  const selectedGroups = filePath
    ? allGroups ? selectedPathGroups(filePath, allGroups) : [[filePath]]
    : allGroups;
  return selectedGroups ? batchPathspecGroups(selectedGroups) : [undefined];
}

function gitDiffArgs(
  cwd: string,
  format: "unified" | "numstat" | "name-status",
  refBefore: string,
  refAfter: string,
  options: { pathspecs?: string[]; ignoreWhitespace?: boolean },
): string[] {
  const formatArgs = format === "unified" ? [] : [`--${format}`, "-z"];
  const args = ["-C", cwd, "diff", ...formatArgs, "--find-renames", refBefore, refAfter];
  const { pathspecs, ignoreWhitespace } = options;
  if (ignoreWhitespace) args.push("-w");
  if (pathspecs) args.push("--", ...pathspecs);
  return args;
}

async function executeDiffBatches(
  gitExecutor: GitExecutor,
  cwd: string,
  format: "unified" | "numstat" | "name-status",
  refBefore: string,
  refAfter: string,
  options: { pathspecBatches: (string[] | undefined)[]; ignoreWhitespace?: boolean },
): Promise<string[]> {
  const outputs: string[] = [];
  for (const pathspecs of options.pathspecBatches) {
    const { stdout } = await gitExecutor.exec(
      gitDiffArgs(cwd, format, refBefore, refAfter, { pathspecs, ignoreWhitespace: options.ignoreWhitespace }),
      { timeout: RealGitExecutor.DEFAULT_TIMEOUT },
    );
    const output = format === "unified" ? stdout : stdout.trim();
    if (output) outputs.push(output);
  }
  return outputs;
}



function collectDiffStats(
  outputs: readonly string[],
  statusOutputs: readonly string[],
  ignoreWhitespace?: boolean,
): DiffStats[] {
  const statuses = new Map<string, string>();
  for (const output of statusOutputs) {
    for (const [filePath, status] of parseNameStatus(output)) {
      statuses.set(filePath, status);
    }
  }
  const stats = new Map<string, DiffStats>();
  for (const output of outputs) {
    for (const entry of parseNumstat(output)) {
      stats.set(entry.filePath, {
        ...entry,
        changeType: nameStatusChangeType(statuses.get(entry.filePath) ?? "M"),
      });
    }
  }
  if (ignoreWhitespace) {
    for (const [filePath, status] of statuses) {
      if (status !== "M" && !stats.has(filePath)) {
        stats.set(filePath, { filePath, changeType: nameStatusChangeType(status), additions: 0, deletions: 0 });
      }
    }
  }
  return [...stats.values()];
}

/** Service for capturing and comparing git working tree snapshots. */
@injectable()
export class SnapshotService {
  private readonly mutationLock: RepositoryGitMutationLock;

  constructor(
    @inject("GitExecutor") private readonly gitExecutor: GitExecutor,
    @inject(RepositoryGitMutationLock, { isOptional: true }) mutationLock?: RepositoryGitMutationLock,
    @inject("EffectRunner", { isOptional: true })
    private readonly effectRunner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
  ) {
    this.mutationLock = mutationLock ?? new RepositoryGitMutationLock(hostRuntime);
  }

  /**
   * Capture the current working tree state as a tree object SHA.
   *
   * Includes untracked files that are not ignored, and never writes the checkout's index.
   *
   * Identical working trees produce identical tree SHAs (content-addressable),
   * so consecutive calls on a clean tree return the same value.
   *
   * Runs under the repository mutation lock, so a pin created in the same lock region names
   * the tree before any other Git mutation of this checkout can run.
   */
  captureRef(cwd: string): Promise<string> {
    return runDiffEffect(this.captureRefEffect(cwd), this.effectRunner);
  }

  /** Finish the admitted capture and index cleanup before honoring interruption. */
  captureRefEffect(cwd: string) {
    return diffPromise(() => this.mutationLock.run(cwd, () => this.captureRefUnlocked(cwd))).pipe(Effect.uninterruptible);
  }

  private async captureRefUnlocked(cwd: string): Promise<string> {
    // Hashing a turn's new files dominates; one deadline bounds the whole capture, not each command.
    const deadline = Date.now() + SNAPSHOT_CAPTURE_BUDGET_MS;
    const timeout = () => Math.max(1, deadline - Date.now());
    return withIndexCopy(this.gitExecutor, cwd, "mcode-index", async (env) => {
      if (await this.hasHead(cwd, timeout)) {
        await this.gitExecutor.exec(["-C", cwd, "read-tree", "HEAD"], { timeout: timeout(), env });
      }
    }, async (env) => {
      await this.unflagHiddenEntries(cwd, env, timeout);
      await this.gitExecutor.exec(["-C", cwd, "add", "-A"], { timeout: timeout(), env });
      const { stdout } = await this.gitExecutor.exec(["-C", cwd, "write-tree"], { timeout: timeout(), env });
      return stdout.trim();
    });
  }

  /**
   * `add -A` never reads assume-unchanged or skip-worktree files, so the copied index would keep
   * their staged blobs over an agent's edit. Sparse checkout owns skip-worktree bits for the files
   * it removed from disk, so those stay set.
   */
  private async unflagHiddenEntries(cwd: string, env: NodeJS.ProcessEnv, timeout: CaptureTimeout): Promise<void> {
    const assumed: string[] = [];
    const skipped: string[] = [];
    const collect = (record: string) => {
      if (record.length < 3) return;
      const tag = record.charAt(0);
      const path = record.slice(2);
      if (tag !== tag.toUpperCase()) assumed.push(path);
      if (tag === "S" || tag === "s") skipped.push(path);
    };
    let pending = "";
    // The listing names every tracked path, which outgrows a buffered stdout on large repositories.
    // `:/` lists the whole repository when the project is a subfolder of it.
    await this.gitExecutor.exec(["-C", cwd, "ls-files", "-v", "-z", "--", ":/"], {
      timeout: timeout(), env, retainStdout: false,
      onStdout(chunk) {
        const records = (pending + chunk).split("\0");
        pending = records.pop() ?? "";
        for (const record of records) collect(record);
      },
    });
    collect(pending);
    await this.updateIndexFlags(cwd, env, timeout, "--no-assume-unchanged", assumed);
    if (skipped.length > 0 && !(await this.usesSparseCheckout(cwd, timeout))) {
      await this.updateIndexFlags(cwd, env, timeout, "--no-skip-worktree", skipped);
    }
  }

  private async updateIndexFlags(cwd: string, env: NodeJS.ProcessEnv, timeout: CaptureTimeout, flag: string, paths: string[]): Promise<void> {
    if (paths.length === 0) return;
    await this.gitExecutor.exec(["-C", cwd, "update-index", flag, "-z", "--stdin"], {
      timeout: timeout(), env, input: `${paths.join("\0")}\0`,
    });
  }

  private async usesSparseCheckout(cwd: string, timeout: CaptureTimeout): Promise<boolean> {
    try {
      const { stdout } = await this.gitExecutor.exec(["-C", cwd, "config", "--type=bool", "--get", "core.sparseCheckout"], { timeout: timeout() });
      return stdout.trim() === "true";
    } catch (error) {
      if (gitExitCode(error) === 1) return false;
      throw error;
    }
  }

  private async hasHead(cwd: string, timeout: CaptureTimeout): Promise<boolean> {
    try {
      await this.gitExecutor.exec(["-C", cwd, "rev-parse", "--verify", "-q", "HEAD"], { timeout: timeout() });
      return true;
    } catch (error) {
      if (gitExitCode(error) === 1) return false;
      throw error;
    }
  }

  /** Compare attributed trees without converting Git failure into an empty change list. */
  async compareTrees(cwd: string, refBefore: string, refAfter: string): Promise<string[]> {
    return runDiffEffect(this.compareTreesEffect(cwd, refBefore, refAfter), this.effectRunner);
  }

  /** Compare attributed trees in the caller's fiber. */
  compareTreesEffect(cwd: string, refBefore: string, refAfter: string) {
    return diffPromise(async () => {
      if (!refBefore || !refAfter || refBefore.startsWith("-") || refAfter.startsWith("-")) throw new Error("Invalid snapshot refs");
      if (refBefore === refAfter) return [];
      const { stdout } = await this.gitExecutor.exec(["-C", cwd, "diff", "--name-only", "-z", refBefore, refAfter], { timeout: RealGitExecutor.DEFAULT_TIMEOUT });
      return stdout.split("\0").filter(Boolean);
    });
  }

  /** Get list of files changed between two refs (tree or commit SHAs). */
  async getFilesChanged(cwd: string, refBefore: string, refAfter: string): Promise<string[]> {
    return runDiffEffect(this.getFilesChangedEffect(cwd, refBefore, refAfter), this.effectRunner);
  }

  /** Read changed paths while preserving the existing best-effort result. */
  getFilesChangedEffect(cwd: string, refBefore: string, refAfter: string) {
    return diffPromise(async () => {
      if (!refBefore
        || !refAfter
        || refBefore.startsWith("-")
        || refAfter.startsWith("-")
        || refBefore === refAfter) {
        return [];
      }

      try {
        const { stdout } = await this.gitExecutor.exec(
          ["-C", cwd, "diff", "--name-only", refBefore, refAfter],
          { timeout: RealGitExecutor.DEFAULT_TIMEOUT },
        );

        const output = stdout.trim();
        if (!output) {
          return [];
        }

        return output.split("\n");
      } catch {
        return [];
      }
    });
  }

  /** Read one UTF-8 file from an immutable tree ref, returning null when absent. */
  async getFileAtRef(
    cwd: string,
    ref: string,
    relativePath: string,
  ): Promise<{ kind: "text"; text: string } | { kind: "missing" } | { kind: "unavailable" }> {
    return runDiffEffect(this.getFileAtRefEffect(cwd, ref, relativePath), this.effectRunner);
  }

  /** Read bounded file content in the caller's fiber. */
  getFileAtRefEffect(cwd: string, ref: string, relativePath: string) {
    return diffPromise<Awaited<ReturnType<SnapshotService["getFileAtRef"]>>>(async () => {
      if (!ref
        || ref.startsWith("-")
        || !relativePath
        || relativePath.startsWith("..")
        || relativePath.includes("\0")) {
        return { kind: "missing" };
      }
      try {
        const object = `${ref}:${relativePath.replaceAll("\\", "/")}`;
        const { stdout: sizeOut } = await this.gitExecutor.exec(
          ["-C", cwd, "cat-file", "-s", object],
          { timeout: RealGitExecutor.DEFAULT_TIMEOUT },
        );
        const size = Number.parseInt(sizeOut.trim(), 10);
        if (!Number.isFinite(size) || size > 1_048_576) return { kind: "unavailable" };
        const { stdout } = await this.gitExecutor.exec(
          ["-C", cwd, "show", object],
          { timeout: RealGitExecutor.DEFAULT_TIMEOUT },
        );
        return Buffer.byteLength(stdout, "utf8") <= 1_048_576
          ? { kind: "text", text: stdout }
          : { kind: "unavailable" };
      } catch {
        return { kind: "missing" };
      }
    });
  }

  /**
   * Get a unified diff between two refs (tree or commit SHAs).
   * Optionally scoped to a single file path.
   * options.maxLines limits the returned patch length when provided.
   */
  async getDiff(
    cwd: string,
    refBefore: string,
    refAfter: string,
    options: SnapshotPatchOptions = {},
  ): Promise<string> {
    return runDiffEffect(this.getDiffEffect(cwd, refBefore, refAfter, options), this.effectRunner);
  }

  /** Read a scoped patch in the caller's fiber. */
  getDiffEffect(cwd: string, refBefore: string, refAfter: string, options: SnapshotPatchOptions = {}) {
    return diffPromise(async () => {
      const { filePath, maxLines, allowedPaths, allowedPathGroups, ignoreWhitespace } = options;
      if (hasUnsafeDiffRefs(refBefore, refAfter)) return "";
      const pathspecBatches = getDiffPathspecBatches(filePath, allowedPaths, allowedPathGroups);
      if (pathspecBatches.length === 0) return "";

      const outputs = await executeDiffBatches(
        this.gitExecutor,
        cwd,
        "unified",
        refBefore,
        refAfter,
        { pathspecBatches, ignoreWhitespace },
      );
      return truncateUnifiedDiff(outputs.join("\n"), maxLines);
    });
  }

  /** Read tree entries for bounded literal paths without changing the index. */
  async blobIdsAt(cwd: string, ref: string, paths: readonly string[]) {
    return runDiffEffect(this.blobIdsAtEffect(cwd, ref, paths), this.effectRunner);
  }

  /** Read immutable blob identities in the caller's fiber. */
  blobIdsAtEffect(cwd: string, ref: string, paths: readonly string[]) {
    return diffPromise(async () => {
      paths.forEach((name) => rawPath(cwd, name));
      return blobIdsAt(cwd, ref, paths, batchPathspecGroups(paths.map((name) => [name])));
    });
  }

  /** Classify current content with Git filters in an isolated index. Never used to authorize a write. */
  async currentBlobIds(cwd: string, seedRef: string, paths: readonly string[]) {
    return runDiffEffect(this.currentBlobIdsEffect(cwd, seedRef, paths), this.effectRunner);
  }

  /** Finish the temporary index and its cleanup before honoring interruption. */
  currentBlobIdsEffect(cwd: string, seedRef: string, paths: readonly string[]) {
    return diffPromise(async () => {
      const states = await this.workingTreeState(cwd, paths);
      return withSnapshotIndex(cwd, async (env) => {
        await rawGit(cwd, ["read-tree", seedRef], undefined, env);
        const present = paths.filter((name) => states.get(name)?.kind !== "absent");
        const absent = paths.filter((name) => states.get(name)?.kind === "absent");
        if (absent.length) await rawGit(cwd, ["update-index", "--force-remove", "-z", "--stdin"], `${absent.join("\0")}\0`, env);
        // Preview has excluded untracked ignored paths; tracked paths may still have ignored parents.
        for (const batch of batchPathspecGroups(present.map((name) => [name]))) await rawGit(cwd, ["add", "-f", "-A", "--", ...batch], undefined, env);
        const tree = (await rawGit(cwd, ["write-tree"], undefined, env)).toString().trim();
        return this.blobIdsAt(cwd, tree, paths);
      });
    }).pipe(Effect.uninterruptible);
  }

  /** Whether Git tracks the executable bit in this repository. */
  async tracksFileMode(cwd: string): Promise<boolean> {
    return runDiffEffect(this.tracksFileModeEffect(cwd), this.effectRunner);
  }

  /** Read executable-bit policy in the caller's fiber. */
  tracksFileModeEffect(cwd: string) {
    return diffPromise(async () => {
      if (hostRuntime.platform === "win32") return false;
      return (await rawGit(cwd, ["config", "--type=bool", "--default=true", "--get", "core.fileMode"])).toString().trim() === "true";
    });
  }

  /** Hash raw bytes and types without applying clean filters. */
  async workingTreeState(cwd: string, paths: readonly string[]) {
    return runDiffEffect(this.workingTreeStateEffect(cwd, paths), this.effectRunner);
  }

  /** Read unfiltered worktree evidence in the caller's fiber. */
  workingTreeStateEffect(cwd: string, paths: readonly string[]) {
    return diffPromise(async () => readRawStates(cwd, paths, await this.tracksFileMode(cwd)));
  }

  /** Persist unfiltered pre-state blobs for byte-exact Undo and recovery. */
  async captureRaw(cwd: string, paths: readonly string[]) {
    return runDiffEffect(this.captureRawEffect(cwd, paths), this.effectRunner);
  }

  /** Persist raw recovery objects before honoring interruption. */
  captureRawEffect(cwd: string, paths: readonly string[]) {
    return diffPromise(async () => readRawStates(cwd, paths, await this.tracksFileMode(cwd), cwd)).pipe(Effect.uninterruptible);
  }

  /** Record precisely the bytes a checkout would produce before touching the worktree. */
  async planCheckout(cwd: string, ref: string, operationId: string, paths: readonly string[]) {
    return runDiffEffect(this.planCheckoutEffect(cwd, ref, operationId, paths), this.effectRunner);
  }

  /** Finish planning and temporary checkout cleanup before honoring interruption. */
  planCheckoutEffect(cwd: string, ref: string, operationId: string, paths: readonly string[]) {
    return diffPromise(async () => planCheckout(cwd, ref, operationId, paths, await this.blobIdsAt(cwd, ref, paths), await this.tracksFileMode(cwd))).pipe(Effect.uninterruptible);
  }

  /** Pin both raw states before persisting the prepared journal. */
  pinRecovery(cwd: string, storeId: StoreId, operationId: string, states: readonly RawPathState[]) {
    return runDiffEffect(this.pinRecoveryEffect(cwd, storeId, operationId, states), this.effectRunner);
  }

  /** Complete the recovery pin before honoring interruption. */
  pinRecoveryEffect(cwd: string, storeId: StoreId, operationId: string, states: readonly RawPathState[]) {
    return diffPromise(() => pinRecovery(cwd, storeId, operationId, states)).pipe(Effect.uninterruptible);
  }

  /** Restore recorded raw states using checked sibling files and atomic renames. */
  restoreRaw(cwd: string, operationId: string, entries: readonly RawRestoreEntry[], afterWrite?: () => Promise<void>) {
    return runDiffEffect(this.restoreRawEffect(cwd, operationId, entries, afterWrite), this.effectRunner);
  }

  /** Complete atomic path replacements and cleanup before honoring interruption. */
  restoreRawEffect(cwd: string, operationId: string, entries: readonly RawRestoreEntry[], afterWrite?: () => Promise<void>) {
    return diffPromise(() => restoreRaw(cwd, operationId, entries, afterWrite)).pipe(Effect.uninterruptible);
  }

  /** Validate that a git ref still exists (not garbage collected). */
  async validateRef(cwd: string, ref: string): Promise<boolean> {
    return runDiffEffect(this.validateRefEffect(cwd, ref), this.effectRunner);
  }

  /** Validate reachability in the caller's fiber without hiding Git failures. */
  validateRefEffect(cwd: string, ref: string) {
    return diffPromise(async () => {
      if (!ref || ref.startsWith("-")) {
        return false;
      }
      try {
        await this.gitExecutor.exec(["-C", cwd, "cat-file", "-t", ref], {
          timeout: RealGitExecutor.DEFAULT_TIMEOUT,
        });
        return true;
      } catch (error) {
        if (error instanceof Error && "stderr" in error && typeof error.stderr === "string"
          && /^fatal: (Not a valid object name|git cat-file: could not get object info)\b/m.test(error.stderr)
          && !("killed" in error && error.killed === true)) return false;
        throw error;
      }
    });
  }

  /** Get per-file change classification and line counts between two refs (tree or commit SHAs). */
  async getDiffStats(
    cwd: string,
    refBefore: string,
    refAfter: string,
    options: SnapshotDiffScope = {},
  ): Promise<DiffStats[]> {
    return runDiffEffect(this.getDiffStatsEffect(cwd, refBefore, refAfter, options), this.effectRunner);
  }

  /** Read scoped line counts and statuses in the caller's fiber. */
  getDiffStatsEffect(cwd: string, refBefore: string, refAfter: string, options: SnapshotDiffScope = {}) {
    return diffPromise(async () => {
      const { allowedPaths, allowedPathGroups, ignoreWhitespace } = options;
      if (hasUnsafeDiffRefs(refBefore, refAfter) || refBefore === refAfter) return [];
      const pathspecBatches = getDiffPathspecBatches(undefined, allowedPaths, allowedPathGroups);
      if (pathspecBatches.length === 0) return [];

      const [outputs, statusOutputs] = await Promise.all([
        executeDiffBatches(this.gitExecutor, cwd, "numstat", refBefore, refAfter, { pathspecBatches, ignoreWhitespace }),
        executeDiffBatches(this.gitExecutor, cwd, "name-status", refBefore, refAfter, { pathspecBatches, ignoreWhitespace }),
      ]);
      return collectDiffStats(outputs, statusOutputs, ignoreWhitespace);
    });
  }

}
