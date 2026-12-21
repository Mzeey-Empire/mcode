import * as NodeAsyncHooks from "node:async_hooks";
import type { HostRuntime } from "@mcode/shared/node/host-runtime";
import { normalizePathForComparisonAsync } from "../../../shared/filesystem/path-identity.js";

/** Serializes nested Git worktree mutations for each repository. */
export class RepositoryGitMutationLock {
  private readonly repositoryLocks = new Map<string, Promise<void>>();
  private readonly lockContext = new NodeAsyncHooks.AsyncLocalStorage<ReadonlySet<string>>();
  /**
   * Resolving a repository identity awaits the filesystem, and those lookups can finish out of
   * order. Callers join their repository queue in arrival order through this chain, so a
   * cleanup requested after provisioning still waits for it.
   */
  private admissions: Promise<void> = Promise.resolve();

  constructor(private readonly hostRuntime: HostRuntime) {}

  /** Run one worktree mutation after earlier mutations for the same repository finish. */
  async run<T>(repoPath: string, work: () => Promise<T>): Promise<T> {
    const identity = normalizePathForComparisonAsync(repoPath, this.hostRuntime.platform);
    const earlierAdmissions = this.admissions;
    const admission = this.admit(identity, earlierAdmissions);
    this.admissions = admission.then(() => undefined, () => undefined);
    const turn = await admission;
    if (!turn) return work();

    await turn.previous;
    try {
      const context = new Set(this.lockContext.getStore() ?? []);
      context.add(turn.key);
      return await this.lockContext.run(context, work);
    } finally {
      turn.release();
      if (this.repositoryLocks.get(turn.key) === turn.tail) {
        this.repositoryLocks.delete(turn.key);
      }
    }
  }

  /**
   * Join the repository queue once every earlier caller has joined; `null` means the caller
   * already holds the lock. The wait for the lock itself happens outside, so a busy repository
   * never delays another repository's admission.
   */
  private async admit(identity: Promise<string>, earlierAdmissions: Promise<void>) {
    const key = await identity;
    await earlierAdmissions;
    if (this.lockContext.getStore()?.has(key)) return null;

    const previous = this.repositoryLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolveLock) => {
      release = resolveLock;
    });
    const tail = previous.then(() => current);
    this.repositoryLocks.set(key, tail);
    return { key, previous, tail, release };
  }
}
