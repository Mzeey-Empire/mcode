import { describe, expect, it } from "vitest";
import { AgentEventSchema } from "@mcode/contracts/events/agent-event";
import { CodexEventMapper } from "../../private/codex/codex-event-mapper.js";

async function map(mapper: CodexEventMapper, method: string, params: Record<string, unknown>) {
  return (await mapper.mapNotification({ jsonrpc: "2.0", method, params })).map(({ event }) => event);
}
async function completed(mapper: CodexEventMapper, id: string, text: string, phase?: unknown) {
  return await map(mapper, "item/completed", { item: { id, type: "agentMessage", text, phase } });
}
async function terminal(mapper: CodexEventMapper, status = "completed") {
  return await map(mapper, "turn/completed", { turn: { status } });
}

describe("Codex assistant item lifecycle", () => {
  it("keeps child delta identities distinct across completion and retains native full text", async () => {
    const mapper = new CodexEventMapper("thread");
    const notify = (method: string, params: Record<string, unknown>) =>
      mapper.mapNotification({ jsonrpc: "2.0", method, params });
    await notify("item/started", { item: { type: "collabAgentToolCall", id: "spawn", tool: "spawnAgent",
      receiverThreadIds: ["child"] } });
    const child = { threadId: "child", turnId: "child-turn" };
    await notify("turn/started", { ...child, turn: { id: "child-turn" } });
    const first = await notify("item/agentMessage/delta", { ...child, itemId: "answer", delta: "A" });
    await notify("turn/completed", { ...child, turn: { id: "child-turn", status: "completed" } });
    const late = await notify("item/agentMessage/delta", { ...child, itemId: "answer", delta: "B" });
    expect(first[0]?.extension).not.toEqual(late[0]?.extension);
    expect(late.map((runtime) => runtime.event)).toMatchObject([{ type: "textDelta", delta: "B" }]);
    expect((await notify("item/completed", { ...child, item: { type: "agentMessage", id: "answer", text: "ABC" } }))
      .map((runtime) => runtime.event)).toMatchObject([{ type: "message", content: "ABC" }]);
  });

  it("streams native final phase into the response and closes it before turn completion", async () => {
    const mapper = new CodexEventMapper("thread");
    await map(mapper, "item/started", { item: { type: "agentMessage", id: "final", phase: "final_answer" } });
    const deltas = await map(mapper, "item/agentMessage/delta", { itemId: "final", delta: "Done" });
    const closed = await completed(mapper, "final", "Done", "final_answer");
    expect(deltas).toMatchObject([{ type: "textDelta", isFinalResponse: true }]);
    expect(closed).toMatchObject([
      { type: "assistantMessageBoundary", content: "Done", isFinalResponse: true },
      { type: "message", content: "Done" },
    ]);
    const delta = deltas[0]; const boundary = closed[0];
    if (delta?.type !== "textDelta" || boundary?.type !== "assistantMessageBoundary") throw new Error("Missing text lifecycle");
    expect(boundary.textItemId).toBe(delta.textItemId);
    for (const event of [...deltas, ...closed]) expect(AgentEventSchema().parse(event)).toEqual(event);
    expect(closed.some((event) => event.type === "turnComplete" || event.type === "ended")).toBe(false);
    expect(await completed(mapper, "final", "Done", "final_answer")).toEqual([]);
    expect(await map(mapper, "item/agentMessage/delta", { itemId: "final", delta: " late" })).toEqual([]);
    expect((await terminal(mapper)).map((event) => event.type)).toEqual(["message", "turnComplete"]);
  });

  it.each(["short", "different", ""])("reconciles authoritative completed content %j", async (text) => {
    const mapper = new CodexEventMapper("thread");
    await map(mapper, "item/agentMessage/delta", { itemId: "item", delta: "streamed text" });
    expect(await completed(mapper, "item", text, "commentary")).toMatchObject([
      { type: "assistantMessageBoundary", content: text, isFinalResponse: false },
    ]);
    expect((await terminal(mapper)).map((event) => event.type)).toEqual(["turnComplete"]);
  });

  it("closes phase-less text now and promotes only its exact identity at success", async () => {
    const mapper = new CodexEventMapper("thread");
    const first = await completed(mapper, "first", "Same");
    await map(mapper, "item/started", { item: { id: "tool", type: "commandExecution" } });
    const last = await completed(mapper, "last", "Same");
    expect(first.at(-1)).toMatchObject({ type: "assistantMessageBoundary", isFinalResponse: false });
    const lastBoundary = last.at(-1);
    if (lastBoundary?.type !== "assistantMessageBoundary") throw new Error("Missing closure");
    const success = await terminal(mapper);
    expect(success[0]).toMatchObject({ type: "assistantMessageBoundary", textItemId: lastBoundary.textItemId, content: "Same", isFinalResponse: true });
    const firstBoundary = first.at(-1);
    if (firstBoundary?.type !== "assistantMessageBoundary") throw new Error("Missing first closure");
    expect(lastBoundary.textItemId).not.toBe(firstBoundary.textItemId);
  });

  it("accepts delayed native completion for text already closed by later work", async () => {
    const mapper = new CodexEventMapper("thread");
    await map(mapper, "item/agentMessage/delta", { itemId: "old", delta: "incorrect" });
    await map(mapper, "item/started", { item: { id: "tool", type: "commandExecution" } });
    const newer = await completed(mapper, "new", "Latest");
    expect(await completed(mapper, "old", "Corrected", "commentary")).toMatchObject([
      { type: "assistantMessageBoundary", content: "Corrected", isFinalResponse: false },
    ]);
    const last = newer.at(-1);
    if (last?.type !== "assistantMessageBoundary") throw new Error("Missing last boundary");
    expect((await terminal(mapper))[0]).toMatchObject({ type: "assistantMessageBoundary", textItemId: last.textItemId });
  });

  it("preserves a known final answer over later unknown or explicit commentary", async () => {
    const mapper = new CodexEventMapper("thread");
    await completed(mapper, "answer", "Answer", "final_answer");
    await completed(mapper, "unknown", "Later narration", "future-phase");
    expect(await terminal(mapper)).toMatchObject([{ type: "message", content: "Answer" }, { type: "turnComplete" }]);
  });

  it.each(["failed", "interrupted"])("does not success-promote closed narration on %s", async (status) => {
    const mapper = new CodexEventMapper("thread");
    await completed(mapper, "item", "Narration");
    expect((await terminal(mapper, status)).some((event) => event.type === "message" || event.type === "turnComplete"
      || (event.type === "assistantMessageBoundary" && event.isFinalResponse))).toBe(false);
  });

  it.each(["item/started", "item/agentMessage/delta"])("keeps an ID-less stream identity when %s later supplies its native ID", async (method) => {
    const mapper = new CodexEventMapper("thread");
    const first = (await map(mapper, "item/agentMessage/delta", { delta: "Hello" }))[0];
    await map(mapper, method, method === "item/started"
      ? { item: { type: "agentMessage", id: "native-id" } }
      : { itemId: "native-id", delta: " world" });
    const boundary = (await completed(mapper, "native-id", "Hello world")).at(-1);
    if (first?.type !== "textDelta" || boundary?.type !== "assistantMessageBoundary") throw new Error("Missing text");
    expect(boundary.textItemId).toBe(first.textItemId);
  });

  it("reconciles a changed completion without reopening or appending its text", async () => {
    const mapper = new CodexEventMapper("thread");
    const first = await completed(mapper, "item", "Original");
    const corrected = await completed(mapper, "item", "New", "final_answer");
    expect(corrected).toMatchObject([
      { type: "assistantMessageBoundary", isFinalResponse: true, content: "New" },
      { type: "message", content: "New" },
    ]);
    const previous = first.at(-1); const updated = corrected[0];
    if (previous?.type !== "assistantMessageBoundary" || updated?.type !== "assistantMessageBoundary") throw new Error("Missing closure");
    expect(updated.textItemId).toBe(previous.textItemId);
  });

  it("retains a closed known answer while trailing unknown text is still open", async () => {
    const mapper = new CodexEventMapper("thread");
    await completed(mapper, "answer", "Known", "final_answer");
    await map(mapper, "item/agentMessage/delta", { itemId: "unknown", delta: "Trailing" });
    expect(await terminal(mapper)).toMatchObject([
      { type: "assistantMessageBoundary", isFinalResponse: false, content: "Trailing" },
      { type: "message", content: "Known" }, { type: "turnComplete" },
    ]);
  });

  it("uses a different identity for a reused native item on another delivery attempt", async () => {
    const mapper = new CodexEventMapper("thread");
    mapper.prepareForTurn({ executionId: "a402c433-6ebf-4782-87de-a06341f394c6", deliveryAttempt: 1 });
    const first = (await completed(mapper, "same-id", "Done")).at(-1);
    mapper.prepareForTurn({ executionId: "a402c433-6ebf-4782-87de-a06341f394c6", deliveryAttempt: 2 });
    const second = (await completed(mapper, "same-id", "Done")).at(-1);
    if (first?.type !== "assistantMessageBoundary" || second?.type !== "assistantMessageBoundary") throw new Error("Missing boundary");
    expect(first.textItemId).not.toBe(second.textItemId);
  });
});
