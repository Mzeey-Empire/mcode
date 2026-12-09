import { afterEach, expect, it, vi } from "vitest";
import { openWorkerTurnFixture } from "./worker-turn-fixture.js";

vi.mock("../../../../application/transport/push.js", () => ({ broadcast: vi.fn(), subscribedThreadIds: () => new Set<string>() }));

let fixture: Awaited<ReturnType<typeof openWorkerTurnFixture>> | undefined;

function holdDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
  vi.restoreAllMocks();
}, 45_000);

it("returns the provider completion that wins while Stop drains, saves it once, and releases ownership", async () => {
  fixture = await openWorkerTurnFixture();
  const active = fixture;
  const drainStarted = holdDeferred();
  const drain = holdDeferred();
  vi.spyOn(active.provider, "fenceCanonicalTurnEvents").mockImplementationOnce(() => {
    drainStarted.resolve();
    return drain.promise;
  });
  const stopping = active.service.stopSession(active.thread.id, { by: "user" });
  try {
    await drainStarted.promise;
    await active.emit({ type: "turnComplete", threadId: active.thread.id,
      reason: "end_turn", costUsd: null, tokensIn: 1, tokensOut: 1, providerId: "codex" });
    await active.emit({ type: "ended", threadId: active.thread.id });
    expect(active.canonical.loadTurnByExecution(active.turn.turnExecutionId)?.status).toBe("Completed");
    await expect(active.deliver({ type: "ended", threadId: active.thread.id,
      turnExecutionId: active.turn.turnExecutionId, outcome: "cancelled" })).rejects.toThrow(/invalid-event-routing/);
  } finally {
    drain.resolve();
    await stopping;
  }

  expect(await stopping).toMatchObject({ status: "already-terminal",
    turnExecutionId: active.turn.turnExecutionId,
    snapshot: { phase: "completed", turnExecutionId: active.turn.turnExecutionId } });
  await active.workers.progress?.waitForTerminalSaves(active.thread.id);
  expect(active.workers.owner.current(active.thread.id)).toBeUndefined();
  expect(active.canonical.loadTurnByExecution(active.turn.turnExecutionId)?.status).toBe("Completed");
  const endings = active.db.query<{ type: string }, [string]>(`
    SELECT json_extract(envelope_json, '$.payload.type') AS type
    FROM canonical_agent_events
    WHERE execution_id = ?
      AND json_extract(envelope_json, '$.payload.type') IN (
        'turn.completed', 'turn.cancelled', 'turn.interrupted', 'turn.errored'
      )
    ORDER BY accepted_sequence
  `).all(active.turn.turnExecutionId);
  expect(endings).toEqual([{ type: "turn.completed" }]);
}, 30_000);
