import * as NodeCrypto from "node:crypto";
import type { Database } from "bun:sqlite";
import type { ApplicationDatabaseWriter } from "../../../runtime/persistence/sqlite/application-database-writer.js";
import type { GithubPullRequestClient } from "../github/github-pull-request-client.js";
import { PullRequestLinkFunnel, readLinks } from "../links/pull-request-link-funnel.js";
import { parsePullRequestUrl } from "../links/pull-request-link-identity.js";
import { activeWatch, watchWriteOperations } from "./pull-request-watch-store.js";
import type { WatchEntry } from "./ci-watcher.js";
import { watchBaselineSchema, type WatchObservation } from "./pull-request-watch-state.js";
import { observationChanges, type WatchChange } from "./pull-request-changes.js";
import { runPullRequestQuery } from "../queries/pull-request-query-scope.js";

/** Durable watch lifecycle; polling is driven exclusively by CiWatcherService. */
export class PullRequestWatchService {
  constructor(private readonly db: Database, private readonly writer: ApplicationDatabaseWriter,
    private readonly github: Pick<GithubPullRequestClient, "getWatchObservation">,
    private readonly funnel: PullRequestLinkFunnel,
    private readonly onChanged?: (changes: WatchChange[]) => void) {}

  private match(threadId: string, input: { url: string } | { number: number }) {
    const identity = "url" in input ? parsePullRequestUrl(input.url) : null;
    const number = "number" in input ? input.number : identity?.number;
    return readLinks(this.db, threadId).find((link) => link.number === number &&
      (!("url" in input) || link.repository === identity?.repository));
  }

  /** Start only after a successful immediate read; terminal results never create an instance. */
  async watch(threadId: string, input: { url: string } | { number: number }, until: "checks" | "merged" = "checks") {
    const link = this.match(threadId, input);
    if (!link?.repository || !link.linkVersion) return { outcome: "notLinked" as const };
    if (activeWatch(this.db, threadId, link.number)) return { outcome: "wasWatching" as const };
    const observation = await this.github.getWatchObservation(link.repository, link.number, AbortSignal.timeout(20_000));
    const satisfied = satisfiedWatch(observation, until);
    if (satisfied) return { outcome: satisfied };
    const links = await this.funnel.write(() => this.writer.execute(watchWriteOperations.start, { threadId, number: link.number,
      generation: link.linkVersion, instance: NodeCrypto.randomUUID(), until, observation, now: Date.now() }), (changed) => {
      if (changed) this.funnel.publishCommitted(threadId, changed);
    });
    if (!links) return { outcome: activeWatch(this.db, threadId, link.number) ? "wasWatching" as const : "notLinked" as const };
    return { outcome: "watching" as const };
  }

  /** Cancellation includes terminal notices belonging to every older completed instance. */
  async unwatch(threadId: string, input: { url: string } | { number: number }) {
    const link = this.match(threadId, input);
    if (!link?.linkVersion) return { outcome: "notLinked" as const };
    const links = await this.funnel.write(() => this.writer.execute(watchWriteOperations.cancel, { threadId, number: link.number, generation: link.linkVersion }), (changed) => {
      if (changed) this.funnel.publishCommitted(threadId, changed);
    });
    return { outcome: links ? "wasWatching" as const : "notLinked" as const };
  }

  /** Capture instance and baseline before the read, then compare them again on the writer. */
  async poll(entries: readonly WatchEntry[], signal?: AbortSignal): Promise<void> {
    if (!signal) return runPullRequestQuery(undefined, (ownedSignal) => this.poll(entries, ownedSignal));
    let index = 0;
    const changes: WatchChange[] = [];
    const worker = async () => {
      while (!signal.aborted && index < entries.length) {
        const change = await this.pollEntry(entries[index++]!, signal);
        if (change) changes.push(change);
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, entries.length) }, worker));
    if (!signal.aborted && changes.length > 0) this.onChanged?.(changes);
  }

  private async pollEntry(entry: WatchEntry, signal: AbortSignal): Promise<WatchChange | undefined> {
    const watch = activeWatch(this.db, entry.threadId, entry.prNumber);
    if (!watch?.baseline || !entry.repository || !entry.linkVersion) return;
    const observation = await this.readObservation(entry.repository, entry.prNumber, watch.baseline, signal);
    if (signal.aborted) return;
    const links = await this.funnel.write(() => this.writer.execute(watchWriteOperations.poll, { threadId: entry.threadId, number: entry.prNumber,
      generation: entry.linkVersion, instance: watch.instance, previous: watch.baseline, observation, now: Date.now() }), (changed) => {
      if (!signal.aborted && changed) this.funnel.publishCommitted(entry.threadId, changed);
    });
    if (signal.aborted) return;
    if (!links) return;
    if (observation) {
      const baseline = watchBaselineSchema.parse(JSON.parse(watch.baseline));
      const changed = observationChanges(baseline.observation, observation);
      if (changed.length > 0) return { repository: entry.repository, number: entry.prNumber, changed };
    }
  }

  private async readObservation(repository: string, number: number, previous: string, signal: AbortSignal): Promise<WatchObservation | null> {
    try {
      const baseline = watchBaselineSchema.parse(JSON.parse(previous));
      return await this.github.getWatchObservation(repository, number,
        AbortSignal.any([signal, AbortSignal.timeout(20_000)]), baseline.observation.remarkMarks);
    } catch {
      // A read failure advances only its bounded consecutive-failure counter, never a remote cursor.
      return null;
    }
  }
}

function satisfiedWatch(observation: WatchObservation, until: "checks" | "merged") {
  if (observation.state === "merged" || observation.state === "closed") return observation.state;
  if (until === "checks" && (observation.checks === "passed" || observation.checks === "failed")) return "until-reached";
  return null;
}
