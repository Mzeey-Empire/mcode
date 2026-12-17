import { describe, expect, it } from "vitest";
import type { Message } from "@/transport";
import type { MessageListItem } from "../message-list-virtualization";
import { endCapForRows, settledReplyStartKey } from "../settled-reply";

function message(id: string, role: Message["role"], extra: Partial<Message> = {}): MessageListItem {
  return { key: id, type: "message", message: { id, role, content: id, ...extra } as Message };
}
const user = (id: string) => message(id, "user");
const answer = (id: string, streaming = false) => ({
  ...message(id, "assistant"),
  agentDisplayState: { phase: streaming ? "streaming" : "completed" },
}) as MessageListItem;
const fold = (messageId: string) => ({ key: `fold:${messageId}`, type: "work-fold", messageId, messageContent: "", durationMs: 1000 }) as MessageListItem;
const liveHeader = { key: "live", type: "live-work-fold", startTime: 0 } as MessageListItem;
const stillRunning = (messageId: string) => ({ key: `still:${messageId}`, type: "still-running", messageId, members: [] }) as MessageListItem;

const LINE = 74;

describe("settledReplyStartKey", () => {
  it("starts the reply at its fold, not at the answer under it", () => {
    expect(settledReplyStartKey([user("u1"), fold("a1"), answer("a1"), stillRunning("a1")])).toBe("fold:a1");
  });

  it("starts at the answer of the newest turn when older turns settled before", () => {
    const items = [user("u1"), fold("a1"), answer("a1"), user("u2"), answer("a2")];
    expect(settledReplyStartKey(items)).toBe("a2");
  });

  it("has no start for a turn that wrote no answer", () => {
    expect(settledReplyStartKey([user("u1"), fold("a1")])).toBeUndefined();
  });
});

describe("endCapForRows", () => {
  const live = [user("u1"), liveHeader];
  const settled = [user("u1"), fold("a1"), answer("a1"), stillRunning("a1")];

  it("holds the settled reply's start when a followed turn settles", () => {
    expect(endCapForRows({ previous: live, next: settled, following: true, previousTopOf: () => undefined, line: LINE }))
      .toEqual({ key: "fold:a1", top: LINE });
  });

  it("holds the start of a reply whose top the reader had not yet passed", () => {
    expect(endCapForRows({ previous: live, next: settled, following: true, previousTopOf: () => 120, line: LINE }))
      .toEqual({ key: "fold:a1", top: LINE });
  });

  it("keeps following a long answer the reader had already read past the start of", () => {
    expect(endCapForRows({ previous: live, next: settled, following: true, previousTopOf: () => -400, line: LINE })).toBe("keep");
  });

  it("leaves a reader who scrolled away where they are", () => {
    expect(endCapForRows({ previous: live, next: settled, following: false, previousTopOf: () => undefined, line: LINE })).toBe("keep");
  });

  it("does not cap rows that change after the turn settled", () => {
    expect(endCapForRows({ previous: settled, next: [...settled, stillRunning("a1")], following: true, previousTopOf: () => 90, line: LINE })).toBe("keep");
  });

  it("lifts the cap when a new turn starts working", () => {
    expect(endCapForRows({ previous: settled, next: [...settled, user("u2"), liveHeader], following: true, previousTopOf: () => 90, line: LINE })).toBeUndefined();
  });
});
