import { describe, expect, it } from "vitest";
import type { Message } from "@/transport";
import type { MessageListItem } from "../message-list-virtualization";
import { endCapForRows, newAnswerLanded, settledReplyStartKey, startsNewTurn } from "../settled-reply";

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

const notice = (id: string, kind: "provider-turn" | "delegated-task" | "warning") =>
  message(id, "system", { systemNotice: { kind } } as Partial<Message>);

describe("startsNewTurn", () => {
  const settled = [user("u1"), fold("a1"), answer("a1")];

  it("is true when a live block arrives below a settled reply", () => {
    expect(startsNewTurn(settled, [...settled, liveHeader])).toBe(true);
  });

  it("is true when a wake-up or continuation notice arrives", () => {
    expect(startsNewTurn(settled, [...settled, notice("n1", "delegated-task")])).toBe(true);
    expect(startsNewTurn(settled, [...settled, notice("n2", "provider-turn")])).toBe(true);
  });

  it("is false for the settled reply's own footer rows and for unrelated notices", () => {
    expect(startsNewTurn(settled, [...settled, stillRunning("a1")])).toBe(false);
    expect(startsNewTurn(settled, [...settled, notice("n3", "warning")])).toBe(false);
  });

  it("is false when a live block that was already there keeps streaming", () => {
    const live = [user("u1"), liveHeader];
    expect(startsNewTurn(live, live)).toBe(false);
  });
});

describe("newAnswerLanded", () => {
  const settled = [user("u1"), fold("a1"), answer("a1")];

  it("is true when a later answer appears at the tail", () => {
    expect(newAnswerLanded(settled, [...settled, notice("n1", "delegated-task"), answer("a2")])).toBe(true);
  });

  it("is false while the same answer settles or rows land below it", () => {
    expect(newAnswerLanded([user("u1"), answer("a1", true)], [user("u1"), answer("a1")])).toBe(false);
    expect(newAnswerLanded(settled, [...settled, stillRunning("a1")])).toBe(false);
  });

  it("is false when older history pages in above or the first rows load", () => {
    expect(newAnswerLanded(settled, [user("u0"), answer("a0"), ...settled])).toBe(false);
    expect(newAnswerLanded([], settled)).toBe(false);
  });
});
