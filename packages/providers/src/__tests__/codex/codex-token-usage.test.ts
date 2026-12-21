import { describe, expect, it } from "vitest";
import { CodexEventMapper } from "../../private/codex/codex-event-mapper.js";

const first = { totalTokens: 120, inputTokens: 100, cachedInputTokens: 40, outputTokens: 20, reasoningOutputTokens: 5 };
const second = { totalTokens: 180, inputTokens: 150, cachedInputTokens: 80, outputTokens: 30, reasoningOutputTokens: 10 };

async function start(mapper: CodexEventMapper, id: string) {
  mapper.prepareForTurn();
  await mapper.mapNotification({ method: "turn/started", params: { threadId: "native-main", turn: { id } } });
}

async function update(mapper: CodexEventMapper, turnId: string, total = first, last = first, threadId = "native-main") {
  return await mapper.mapNotificationWithDisposition({ method: "thread/tokenUsage/updated", params: {
    threadId, turnId, tokenUsage: { total, last, modelContextWindow: 200_000 },
  } });
}

async function complete(mapper: CodexEventMapper, id: string) {
  return (await mapper.mapNotification({ method: "turn/completed", params: {
    threadId: "native-main", turn: { id, status: "completed", items: [], error: null },
  } })).find(({ event }) => event.type === "turnComplete")?.event;
}

describe("native Codex token usage", () => {
  it("ignores a previous turn's completion without clearing the active turn", async () => {
    const mapper = new CodexEventMapper("thread-1", "native-main");
    await start(mapper, "old");
    await complete(mapper, "old");
    await start(mapper, "new");
    await update(mapper, "new");
    expect(await complete(mapper, "old")).toBeUndefined();
    expect(await complete(mapper, "new")).toMatchObject({ tokensIn: 100, tokensOut: 20, totalProcessedTokens: 120 });
  });

  it.each(["failed", "interrupted"])("publishes usage without successful completion when a turn is %s", async (status) => {
    const mapper = new CodexEventMapper("thread-1", "native-main");
    await start(mapper, "turn-1");
    const usageEvents = (await update(mapper, "turn-1")).events.map(({ event }) => event);
    expect(usageEvents).toEqual([{
      type: "contextEstimate", threadId: "thread-1", tokensIn: 100, tokensOut: 20,
      totalProcessedTokens: 120, cacheReadTokens: 40, contextWindow: 200_000,
    }]);
    const terminal = await mapper.mapNotification({ method: "turn/completed", params: {
      threadId: "native-main", turn: { id: "turn-1", status, items: [], error: status === "failed" ? { message: "failure" } : null },
    } });
    expect(terminal.map(({ event }) => event.type)).toEqual(status === "failed" ? ["error"] : []);
  });

  it("reports context and all requests in a turn without double-counting cached tokens or duplicate updates", async () => {
    const mapper = new CodexEventMapper("thread-1", "native-main");
    await start(mapper, "turn-1");
    expect((await update(mapper, "turn-1")).events.map(({ event }) => event.type)).toEqual(["contextEstimate"]);
    const total = { totalTokens: 300, inputTokens: 250, cachedInputTokens: 120, outputTokens: 50, reasoningOutputTokens: 15 };
    await update(mapper, "turn-1", total, second);
    await update(mapper, "turn-1", total, second);
    expect(await complete(mapper, "turn-1")).toEqual({
      type: "turnComplete", threadId: "thread-1", reason: "end_turn", costUsd: null,
      tokensIn: 150, tokensOut: 50, totalProcessedTokens: 300,
      cacheReadTokens: 120, contextWindow: 200_000, providerId: "codex",
    });
  });

  it("excludes previous turns on resume and clears usage before the next turn", async () => {
    const mapper = new CodexEventMapper("thread-1", "native-main");
    await start(mapper, "turn-2");
    await update(mapper, "turn-2", { totalTokens: 300, inputTokens: 250, cachedInputTokens: 120, outputTokens: 50, reasoningOutputTokens: 15 }, second);
    expect(await complete(mapper, "turn-2")).toMatchObject({ tokensIn: 150, tokensOut: 30, totalProcessedTokens: 180, cacheReadTokens: 80 });
    await start(mapper, "turn-3");
    await update(mapper, "turn-2");
    await update(mapper, "turn-3", first, first, "foreign-thread");
    expect(await complete(mapper, "turn-3")).toMatchObject({ tokensIn: 0, tokensOut: 0, totalProcessedTokens: 0 });
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])("rejects invalid token counts (%s) before state changes", async (inputTokens) => {
    const mapper = new CodexEventMapper("thread-1", "native-main");
    await start(mapper, "turn-1");
    expect((await update(mapper, "turn-1", { ...first, inputTokens })).disposition).toEqual({ kind: "diagnostic", reason: "malformed-notification" });
    expect(await complete(mapper, "turn-1")).toMatchObject({ tokensIn: 0, tokensOut: 0, totalProcessedTokens: 0 });
  });
});
