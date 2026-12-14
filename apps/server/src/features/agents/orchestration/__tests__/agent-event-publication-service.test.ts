import "reflect-metadata";
import { Database } from "bun:sqlite";
import { describe, expect, it, vi } from "vitest";
import { AgentEventPublicationService } from "../agent-event-publication-service.js";
import { createOwnedTestDatabase } from "../../../projects/testing/owned-test-database.js";
import { WorkspaceRepo } from "../../../projects/persistence/workspace-repo.js";
import { ThreadRepo } from "../../../thread-control/persistence/thread-repo.js";
import { openReadOnlyDatabase } from "../../../../runtime/persistence/sqlite/read-only-database.js";
import { serverOperationTimeline } from "../../../../runtime/diagnostics/server-operation-timeline.js";

async function fixture() {
  const database = createOwnedTestDatabase();
  const reader = openReadOnlyDatabase(database.db.filename);
  const workspace = await new WorkspaceRepo(reader, database.writer).create("Publication", "publication", false);
  const threads = new ThreadRepo(reader, database.writer);
  const thread = await threads.create(workspace.id, "Publication status", "direct", "main");
  const published: string[] = [];
  const publication = new AgentEventPublicationService({
    threads, pullRequests: { schedule() {} },
    runtime: { getCurrentFileEffectTurnId: () => undefined, shouldSuppressTurnEnded: () => false,
      shouldSuppressTurnComplete: () => false },
    publishThreadStatus: (event) => published.push(event.status),
  });
  return { database, reader, threads, thread, published, publication };
}

describe("provider publication status persistence", () => {
  it("retains synchronous publication independently of optional tracing without waiting for status persistence", async () => {
    let now = 250;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    serverOperationTimeline.reset();
    let release!: () => void;
    const statusSave = new Promise<void>((resolve) => { release = resolve; });
    const published: string[] = [];
    const publication = new AgentEventPublicationService({
      runtime: { getCurrentFileEffectTurnId: () => undefined, shouldSuppressTurnEnded: () => false,
        shouldSuppressTurnComplete: () => false },
      threads: { recordTurnOutcome: () => statusSave },
      pullRequests: { schedule() {} },
      publishThreadStatus: (event) => { published.push(event.status); now = 750; },
    });
    try {
      publication.publish({ type: "ended", threadId: "10000000-0000-4000-8000-000000000001", turnExecutionId: "00000000-0000-4000-8000-000000000001", outcome: "completed" });
      expect(published).toEqual(["completed"]);
      now = 1750;
      release();
      await publication.drain();
      expect(serverOperationTimeline.consume(250, 1750)).toEqual({
        status: "unknown", reason: "inconclusive", candidates: [{ operation: "publication", threadId: "10000000-0000-4000-8000-000000000001",
          executionId: "00000000-0000-4000-8000-000000000001", startedAt: 250, endedAt: 750, nestingDepth: 0, overlapMs: 500 }],
        overwrittenCount: 0, omittedCount: 0, uncoveredMs: 1000,
      });
    } finally {
      release();
      await publication.drain();
      serverOperationTimeline.reset();
      clock.mockRestore();
    }
  });

  it("publishes while an actual writer is locked and drains before ownership closes", async () => {
    const state = await fixture();
    const peer = new Database(state.database.db.filename, { strict: true });
    try {
      peer.run("BEGIN IMMEDIATE");
      state.publication.publish({ type: "error", threadId: state.thread.id, error: "Provider failed", failure: { kind: "fatal" } });
      expect(state.published).toEqual(["errored"]);
      let drained = false;
      const closing = state.publication.drain().then(() => { drained = true; });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(drained).toBe(false);
      expect(state.threads.findById(state.thread.id)?.status).toBe("active");
      peer.run("COMMIT");
      await closing;
      expect(state.threads.findById(state.thread.id)?.status).toBe("errored");
    } finally {
      if (peer.inTransaction) peer.run("ROLLBACK");
      peer.close(true); state.reader.close(true); await state.database.close();
    }
  });

  it("reports a failed status save while allowing a later publication to commit", async () => {
    const state = await fixture();
    try {
      await state.database.writer.setQueryOnlyForReliability(true);
      state.publication.publish({ type: "error", threadId: state.thread.id, error: "First failure", failure: { kind: "fatal" } });
      await expect(state.publication.drain()).rejects.toThrow("Agent publication status saves failed");
      expect(state.published).toEqual(["errored"]);
      await state.database.writer.setQueryOnlyForReliability(false);
      state.publication.publish({ type: "ended", threadId: state.thread.id,
        turnExecutionId: "00000000-0000-4000-8000-000000000177", outcome: "completed" });
      await state.publication.drain();
      expect(state.published).toEqual(["errored", "completed"]);
      expect(state.threads.findById(state.thread.id)?.status).toBe("completed");
    } finally { state.reader.close(true); await state.database.close(); }
  });
});
