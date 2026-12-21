/**
 * File listing and reading service.
 * Provides git-tracked file listing (including untracked) and safe file reading.
 * Extracted from apps/desktop/src/main/file-ops.ts with untracked file support.
 */

import { Effect } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import type { HostRuntime } from "@mcode/shared/node/host-runtime";
import { FILE_LIST_MAX_PATHS, FILE_VIEW_TEXT_MAX_BYTES, FILE_CHANGES_MAX_ENTRIES, WORKSPACE_IMAGE_MAX_BYTES, type WorkspaceFileList, type WorkspaceFileChanges, type FileReadResult, type FileChangedLines } from "@mcode/contracts/models/workspace-file";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { WorkspaceRepo } from "../persistence/workspace-repo.js";
import type { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import type { GitWorktreeService } from "../git/git-worktree-service.js";
import type { GitExecutor } from "../git/execution/index.js";
import { validateWorkspaceFilePath, workspaceImageMime, readWorkspaceFileBytes } from "./workspace-file-access.js";
import { fileOperation, filePromise, runFileEffect, type WorkspaceFileError } from "./file-effects.js";

const MAX_CHANGED_PATHS = 100;
const LIST_WALK_MAX_DEPTH = 8;
const LIST_WALK_MAX_ENTRIES = 5000;
const LIST_WALK_SKIPPED_DIRS = new Set([".git", "node_modules"]);

/** Handles file listing and content reading for workspaces and threads. */
export class FileService {
  private readonly statusFingerprints = new Map<string, string>();

  constructor(
    private readonly workspaceRepo: Pick<WorkspaceRepo, "findById">,
    private readonly threadRepo: Pick<ThreadRepo, "findById">,
    private readonly gitWorktrees: Pick<GitWorktreeService, "resolveWorkingDir">,
    private readonly gitExecutor: GitExecutor,
    private readonly hostRuntime: Pick<HostRuntime, "platform">,
    private readonly effectRunner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
  ) {}

  /**
   * List files in a workspace, including both tracked and untracked files.
   * Uses `git ls-files --cached --others --exclude-standard -z` to include
   * untracked files that are not gitignored. The `-z` output is NUL-delimited
   * and unquoted, so non-ASCII and whitespace-bearing names arrive verbatim.
   */
  async list(workspaceId: string, threadId?: string): Promise<WorkspaceFileList> {
    return runFileEffect(this.listEffect(workspaceId, threadId), this.effectRunner);
  }

  /** List files in the caller's fiber while retaining the injected Git Promise seam. */
  listEffect(workspaceId: string, threadId?: string) {
    return Effect.gen({ self: this }, function* () {
      const cwd = yield* fileOperation(() => this.resolveWorkingDir(workspaceId, threadId));
      return yield* filePromise(() => listWorkspaceFiles(cwd, this.gitExecutor));
    });
  }

  /** Returns bounded file marks relative to HEAD for the selected checkout. */
  async changes(workspaceId: string, threadId?: string): Promise<WorkspaceFileChanges> {
    return runFileEffect(this.changesEffect(workspaceId, threadId), this.effectRunner);
  }

  /** Read bounded file marks in the caller's fiber. */
  changesEffect(workspaceId: string, threadId?: string): Effect.Effect<WorkspaceFileChanges, WorkspaceFileError> {
    return Effect.gen({ self: this }, function* () {
      const cwd = yield* fileOperation(() => this.resolveWorkingDir(workspaceId, threadId));
      const status = yield* filePromise(() => this.readStatus(cwd));
      if (status === null) return { git: false, entries: [], truncated: false };
      const entries: WorkspaceFileChanges["entries"] = [];
      for (const { path, status: mark } of status) {
        // Unmerged UD/DU conflicts keep the file on disk with conflict markers, so only plain deletions drop out.
        if (mark.includes("D") && !mark.includes("U")) continue;
        entries.push({ path, mark: /[?ARC]/.test(mark) ? "A" : "M" });
        if (entries.length > FILE_CHANGES_MAX_ENTRIES) break;
      }
      return { git: true, entries: entries.slice(0, FILE_CHANGES_MAX_ENTRIES), truncated: entries.length > FILE_CHANGES_MAX_ENTRIES };
    });
  }

  private async readStatus(cwd: string): Promise<Array<{ path: string; status: string }> | null> {
    try {
      const { stdout } = await this.gitExecutor.exec(["rev-parse", "--show-prefix"], { cwd });
      const prefix = stdout.replace(/\r?\n$/, "");
      const entries: Array<{ path: string; status: string }> = [];
      let skipSource = false;
      await readGitRecords(this.gitExecutor,
        ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "."], cwd,
        (record) => {
          if (skipSource) { skipSource = false; return; }
          if (record.length < 4) return;
          const status = record.slice(0, 2);
          entries.push({ path: record.slice(3 + prefix.length), status });
          skipSource = /[RC]/.test(status);
        },
      );
      return entries;
    } catch (error) {
      if (await hasGitMetadata(cwd)) throw error;
      return null;
    }
  }

  /**
   * Runs one bounded `git status` for the scope and reports paths whose
   * dirty-set fingerprint moved since the previous refresh. The first call
   * only records the baseline; callers emit `files.changed` on real deltas.
   * `--untracked-files=all` expands untracked directories to their files:
   * default status output collapses them to `?? dir/`, which hides file
   * additions and removals inside the directory from the fingerprint.
   * Non-git scopes fingerprint the bounded directory listing instead.
   * Returns null when the fingerprint is unchanged.
   */
  async refresh(
    workspaceId: string,
    threadId?: string,
  ): Promise<{ changedPaths: string[]; wholeWorkspace: boolean } | null> {
    return runFileEffect(this.refreshEffect(workspaceId, threadId), this.effectRunner);
  }

  /** Refresh the fingerprint only after the current checkout listing settles. */
  refreshEffect(workspaceId: string, threadId?: string) {
    return Effect.gen({ self: this }, function* () {
      const cwd = yield* fileOperation(() => this.resolveWorkingDir(workspaceId, threadId));
      const scope = `${workspaceId}:${threadId ?? ""}`;

      const paths = yield* filePromise(async () => {
        try {
          const status = await this.readStatus(cwd);
          return status === null ? (await listDirectoryTree(cwd)).paths : status.map((entry) => entry.path);
        } catch {
          // Non-git folders fingerprint the same bounded listing `list` falls back to.
          if (await hasGitMetadata(cwd)) return null;
          return (await listDirectoryTree(cwd)).paths;
        }
      });
      if (paths === null) return null;

      // Paths may legally contain "\n" on POSIX filesystems, so fingerprints
      // join on the only separator git `-z` output can never embed in a name.
      const fingerprint = [...paths].sort().join("\0");
      const previous = this.statusFingerprints.get(scope);
      this.statusFingerprints.set(scope, fingerprint);
      if (previous === undefined || previous === fingerprint) return null;
      return diffFingerprints(previous, paths);
    });
  }

  /**
   * Read file content by relative path within a workspace root.
   * Validates path stays within root to prevent traversal attacks.
   */
  async read(
    workspaceId: string,
    relativePath: string,
    threadId?: string,
    as?: "text",
  ): Promise<FileReadResult> {
    return runFileEffect(this.readEffect(workspaceId, relativePath, threadId, as), this.effectRunner);
  }

  /** Validate containment before reading bytes in the caller's fiber. */
  readEffect(workspaceId: string, relativePath: string, threadId?: string, as?: "text"): Effect.Effect<FileReadResult, WorkspaceFileError> {
    return Effect.gen({ self: this }, function* () {
      const cwd = yield* fileOperation(() => this.resolveWorkingDir(workspaceId, threadId));
      const { path, fullPath } = yield* filePromise(() => validateWorkspaceFilePath(cwd, relativePath, this.hostRuntime.platform));
      const { size } = yield* filePromise(() => NodeFS.promises.stat(fullPath));
      const mime = workspaceImageMime(path);
      if (mime && as !== "text") {
        if (size > WORKSPACE_IMAGE_MAX_BYTES.file) return { kind: "too-large", path, size, limit: WORKSPACE_IMAGE_MAX_BYTES.file };
        const query = new URLSearchParams({ path, use: "file" });
        if (threadId) query.set("threadId", threadId);
        return { kind: "image", path, size, mime, url: `/workspace-images/${encodeURIComponent(workspaceId)}?${query}` };
      }
      const bytes = yield* filePromise(() => readWorkspaceFileBytes(fullPath, FILE_VIEW_TEXT_MAX_BYTES));
      const oversized = bytes.length > FILE_VIEW_TEXT_MAX_BYTES;
      const text = decodeText(bytes, oversized);
      if (text && oversized) return { kind: "too-large", path, size: Math.max(size, bytes.length), limit: FILE_VIEW_TEXT_MAX_BYTES };
      return text === null
        ? { kind: "binary", path, size: Math.max(size, bytes.length) }
        : { kind: "text", path, size: bytes.length, ...text };
    });
  }

  /**
   * Returns the line ranges of a file that changed relative to HEAD. It is a
   * separate call from `read` because `git diff` costs a process spawn that the
   * file text should never wait for; callers that only need text skip it.
   */
  async changedLines(workspaceId: string, relativePath: string, threadId?: string): Promise<FileChangedLines> {
    return runFileEffect(this.changedLinesEffect(workspaceId, relativePath, threadId), this.effectRunner);
  }

  /** Validate containment before spawning Git for changed line ranges. */
  changedLinesEffect(workspaceId: string, relativePath: string, threadId?: string) {
    return Effect.gen({ self: this }, function* () {
      const cwd = yield* fileOperation(() => this.resolveWorkingDir(workspaceId, threadId));
      const { path } = yield* filePromise(() => validateWorkspaceFilePath(cwd, relativePath, this.hostRuntime.platform));
      return yield* filePromise(() => this.readChangedLines(cwd, path));
    });
  }

  private async readChangedLines(cwd: string, path: string): Promise<FileChangedLines> {
    if (!await this.isGitWorkTree(cwd)) return null;
    let pending = "";
    let added = false;
    let hasDiff = false;
    const ranges: Array<[number, number]> = [];
    try {
      await this.gitExecutor.exec(
        ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "-U0", "HEAD", "--", path],
        {
          cwd, env: { GIT_LITERAL_PATHSPECS: "1" }, retainStdout: false,
          onStdout(chunk) {
            if (chunk) hasDiff = true;
            const lines = (pending + chunk).split("\n");
            pending = lines.pop() ?? "";
            for (const line of lines) {
              if (line.startsWith("new file mode ")) added = true;
              const range = changedLineRange(line);
              if (range) ranges.push(range);
            }
          },
        },
      );
      // Empty diffs include untracked files; new-file diffs are staged additions.
      return !hasDiff || added ? null : ranges;
    } catch (error) {
      if (!await this.hasGitHead(cwd)) return null;
      throw error;
    }
  }

  private async isGitWorkTree(cwd: string): Promise<boolean> {
    try {
      // The executor caches this probe by -C, keeping subsequent opens to one Git process.
      await this.gitExecutor.exec(["-C", cwd, "rev-parse", "--show-toplevel"]);
      return true;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === 128) return false;
      throw error;
    }
  }

  private async hasGitHead(cwd: string): Promise<boolean> {
    try {
      await this.gitExecutor.exec(["rev-parse", "--verify", "--quiet", "HEAD"], { cwd });
      return true;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === 1) return false;
      throw error;
    }
  }

  /**
   * Validate that a relative file mention resolves to an existing file inside
   * the workspace or thread working directory.
   */
  async validateMentionPath(
    workspaceId: string,
    relativePath: string,
    threadId?: string,
  ): Promise<void> {
    const rootDir = this.resolveWorkingDir(workspaceId, threadId);
    const { fullPath } = await validateWorkspaceFilePath(rootDir, relativePath, this.hostRuntime.platform);
    await assertFileSize(fullPath, relativePath);
  }

  /** Resolves a workspace-relative path to a contained real file using the host's path rules. */
  async resolveWorkspaceFile(workspaceId: string, relativePath: string, threadId?: string): Promise<{ path: string; fullPath: string }> {
    return await validateWorkspaceFilePath(this.resolveWorkingDir(workspaceId, threadId), relativePath, this.hostRuntime.platform);
  }

  /**
   * Resolve the working directory for a workspace, optionally scoped to a thread.
   * Validates that the thread exists and belongs to the given workspace to prevent
   * cross-workspace file access.
   */
  resolveWorkingDir(
    workspaceId: string,
    threadId?: string,
  ): string {
    const workspace = this.workspaceRepo.findById(workspaceId);
    if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`);

    let thread = null;
    if (threadId) {
      thread = this.threadRepo.findById(threadId);
      if (!thread) {
        throw new Error(`Thread not found: ${threadId}`);
      }
      if (thread.workspace_id !== workspaceId) {
        throw new Error(
          `Thread ${threadId} does not belong to workspace ${workspaceId}`,
        );
      }
    }

    return this.gitWorktrees.resolveWorkingDir(
      workspace.path,
      thread?.mode ?? null,
      thread?.worktree_path ?? null,
    );
  }
}

/** Shared bounded file index for a checkout, including non-ignored untracked files. */
export async function listWorkspaceFiles(root: string, gitExecutor: GitExecutor): Promise<WorkspaceFileList> {
  return runFileEffect(filePromise(() => listWorkspaceFilesFromGit(root, gitExecutor)));
}

async function listWorkspaceFilesFromGit(root: string, gitExecutor: GitExecutor): Promise<WorkspaceFileList> {
  try {
    const paths = new Set<string>();
    let truncated = false;
    await readGitRecords(gitExecutor,
      ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      root,
      (path) => {
        if (paths.has(path)) return;
        if (paths.size < FILE_LIST_MAX_PATHS) paths.add(path);
        else truncated = true;
      },
    );
    return { paths: [...paths], truncated };
  } catch (err) {
    // Non-git folders have no ls-files source; a real repo failure still throws.
    if (await hasGitMetadata(root)) {
      throw new Error(
        `Failed to list files: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return await listDirectoryTree(root);
  }
}

async function readGitRecords(gitExecutor: GitExecutor, args: string[], cwd: string, onRecord: (record: string) => void): Promise<void> {
  let pending = "";
  await gitExecutor.exec(args, {
    cwd,
    retainStdout: false,
    onStdout(chunk) {
      const records = (pending + chunk).split("\0");
      pending = records.pop() ?? "";
      for (const record of records) if (record) onRecord(record);
    },
  });
  if (pending) onRecord(pending);
}

function decodeText(bytes: Buffer, partial: boolean): Pick<Extract<FileReadResult, { kind: "text" }>, "content" | "encoding"> | null {
  const encoding = textEncoding(bytes);
  if (encoding === null) return null;
  try {
    return { encoding, content: new TextDecoder(encoding, { fatal: true }).decode(bytes, { stream: partial }) };
  } catch {
    return null;
  }
}

function changedLineRange(line: string): [number, number] | null {
  const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
  if (!match) return null;
  const start = Number(match[1]);
  const count = Number(match[2] ?? 1);
  return count > 0 ? [start, start + count - 1] : null;
}

function textEncoding(bytes: Buffer): "utf-8" | "utf-16le" | "utf-16be" | null {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return "utf-8";
  return bytes.subarray(0, 8192).includes(0) ? null : "utf-8";
}

async function assertFileSize(fullPath: string, relativePath: string): Promise<void> {
  const maxFileSize = 256 * 1024;
  const { size } = await NodeFS.promises.stat(fullPath);
  if (size > maxFileSize) {
    throw new Error(
      `File too large for injection: ${relativePath} (${size} bytes, max ${maxFileSize})`,
    );
  }
}

/** Reports the symmetric difference between a stored fingerprint and the current path list. */
function diffFingerprints(
  previous: string,
  paths: string[],
): { changedPaths: string[]; wholeWorkspace: boolean } {
  const current = new Set(paths);
  const prior = new Set(previous.split("\0").filter((path) => path.length > 0));
  const delta = new Set<string>();
  for (const path of current) if (!prior.has(path)) delta.add(path);
  for (const path of prior) if (!current.has(path)) delta.add(path);
  const changedPaths = [...delta].slice(0, MAX_CHANGED_PATHS + 1);
  const wholeWorkspace = changedPaths.length > MAX_CHANGED_PATHS;
  return { changedPaths: wholeWorkspace ? [] : changedPaths, wholeWorkspace };
}

/**
 * Bounded recursive walk used only for non-git folders, where `git ls-files`
 * cannot provide an ignore-aware listing. Skips `.git` and `node_modules`
 * and stops at the depth/entry caps so huge trees stay cheap.
 */
async function listDirectoryTree(root: string): Promise<WorkspaceFileList> {
  const results: string[] = [];
  let truncated = false;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > LIST_WALK_MAX_DEPTH) { truncated = true; return; }
    for (const entry of await NodeFS.promises.readdir(dir, { withFileTypes: true })) {
      if (results.length >= LIST_WALK_MAX_ENTRIES) { truncated = true; return; }
      if (entry.isDirectory() && LIST_WALK_SKIPPED_DIRS.has(entry.name)) continue;
      const relative = NodePath.relative(root, NodePath.join(dir, entry.name)).replaceAll(NodePath.sep, "/");
      if (entry.isDirectory()) {
        await walk(NodePath.join(dir, entry.name), depth + 1);
      } else if (entry.isFile()) {
        results.push(relative);
      }
    }
  };
  await walk(root, 0);
  return { paths: results, truncated };
}

// Only missing metadata means a plain folder; other disk errors must not hide a Git failure.
async function hasGitMetadata(cwd: string): Promise<boolean> {
  try {
    await NodeFS.promises.stat(NodePath.join(cwd, ".git"));
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return false;
    throw error;
  }
}
