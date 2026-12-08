import { describe, expect, it } from "vitest";
import { createMockMessage } from "@mcode/contracts/testing";
import type { OutlivedByMessageId } from "../../narrative/outlived-work";
import { createTranscriptItemProjector, type ChatVirtualItem, type TranscriptProjectionInput } from "../virtual-items";

const answer = createMockMessage({ id: "answer", role: "assistant", thread_id: "thread", content: "Done", sequence: 1, outcomeExecutionId: "execution" });
const outlived: OutlivedByMessageId = { answer: [{ kind: "agent", id: "call:a", startedAt: "2026-10-10T10:00:00.000Z" }] };
const base = { messages: [answer], agentStartTime: undefined, streamingText: undefined, toolCalls: [] };

function project(overrides: Partial<TranscriptProjectionInput> = {}): ChatVirtualItem[] {
  return createTranscriptItemProjector()({ ...base, outlivedByMessageId: outlived, ...overrides });
}

const stillRunning = (items: ChatVirtualItem[]) => items.filter((item) => item.type === "still-running");

describe("Still running item", () => {
  it("follows a settled answer", () => {
    const items = project();
    expect(stillRunning(items)).toEqual([expect.objectContaining({ key: "still-running:answer", messageId: "answer", members: outlived["answer"] })]);
    expect(items.findIndex((item) => item.type === "still-running")).toBeGreaterThan(items.findIndex((item) => item.type === "message"));
  });

  it("is absent when the turn has no outlived work", () => {
    expect(stillRunning(project({ outlivedByMessageId: {} }))).toEqual([]);
    expect(stillRunning(project({ outlivedByMessageId: undefined }))).toEqual([]);
  });

  it("keeps its identity while the members stay equal, and replaces it when a member changes", () => {
    const projector = createTranscriptItemProjector();
    const first = stillRunning(projector({ ...base, outlivedByMessageId: outlived }))[0];
    const same = stillRunning(projector({ ...base, outlivedByMessageId: { answer: [...outlived["answer"]!] } }))[0];
    const exiting = stillRunning(projector({ ...base, outlivedByMessageId: { answer: [{ ...outlived["answer"]![0]!, exit: "fade" }] } }))[0];
    expect(same).toBe(first);
    expect(exiting).not.toBe(first);
  });
});
