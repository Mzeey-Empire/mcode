import type { Database } from "bun:sqlite";
import type { ApplicationDatabaseWriter } from "../../../runtime/persistence/sqlite/application-database-writer.js";
import { readLinks, type PullRequestLinkFunnel } from "../links/pull-request-link-funnel.js";
import { pullRequestWakeOperations, pullRequestWakeReceipts } from "./pull-request-wake-store.js";

/** PR source for the existing idle coordinator wake and recovery loop. */
export class PullRequestWakeService {
  constructor(private readonly db: Database, private readonly writer: ApplicationDatabaseWriter, private readonly funnel: PullRequestLinkFunnel) {}

  /** Restart-safe receipts used by the shared evidence check. */
  receipts() { return pullRequestWakeReceipts(this.db); }

  /** Snapshot at most the wire bound; provenance is used only in the provider prompt. */
  async claim(threadId: string, wakeId: string) {
    const batch = await this.funnel.write(() => this.writer.execute(pullRequestWakeOperations.claim, { threadId, wakeId }));
    return { ...batch, content: batch.entries.map((entry) =>
      `PR #${entry.number}: ${entry.changeKind}${entry.endReason ? ` (${entry.endReason})` : ""}${entry.author ? ` by ${entry.author}` : ""}. ${entry.url ?? `https://github.com/${entry.repository}/pull/${entry.number}`}`).join("\n"),
    entries: batch.entries.map(({ author: _author, url: _url, ...entry }) => entry) };
  }

  /** Settle only this source, then publish the aggregate terminal notice state across instances. */
  async finish(wakeId: string, delivered: boolean) {
    await this.funnel.write(() => this.writer.execute(pullRequestWakeOperations.finish, { wakeId, delivered }), (changed) => {
      for (const threadId of changed) this.funnel.publishCommitted(threadId, readLinks(this.db, threadId));
    });
  }
}
