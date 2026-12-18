import { describe, expect, it } from "vitest";
import type { Message } from "@/transport";
import type { MessageListItem } from "../message-list-virtualization";
import { answerTailFloor, BAND_BOTTOM_PADDING, endCapForRows, endFloors, hasLeavingWork, holdsRestNearTop, runningBlockFloor, shouldHoldEndRest, HELD_TURN_GAP, heldTurnLine, newAnswerLanded, settledAtTail, settledTurnStart, startsNewTurn, stillRunningLine } from "../settled-reply";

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

const runningBlock = (messageId: string, finishedAt?: number) => ({
  key: `still:${messageId}`, type: "still-running", messageId,
  members: [{ kind: "command", id: "sleep", startedAt: "2026-01-01T00:00:00.000Z", label: "sleep 50", finishedAt }],
}) as MessageListItem;

const LINE = 74;

describe("heldTurnLine", () => {
  // Measured at 200% zoom: the compact band is 44px and the full one 90px, and the top inset's edge sits 16px below the chrome.
  it.each([
    { band: 44, line: 36 },
    { band: 90, line: 82 },
  ])("rests a turn under a $band px band 8px clear of it, not flush", ({ band, line }) => {
    expect(heldTurnLine(band, 16)).toBe(line);
    // Distance below the chrome is the inset gap plus the line; the band ends at its own height.
    expect(16 + line - band).toBe(8);
  });

  it("never asks for a line above the top inset", () => {
    expect(heldTurnLine(4, 16)).toBe(0);
  });
});

describe("stillRunningLine", () => {
  it("starts the group at the prompt card's edge, so its own lead is the whole gap, and never above the top inset", () => {
    expect(stillRunningLine(LINE)).toBe(LINE - HELD_TURN_GAP - BAND_BOTTOM_PADDING);
    expect(stillRunningLine(3)).toBe(0);
  });
});

describe("settledTurnStart", () => {
  it("starts the reply at its fold, not at the answer under it", () => {
    expect(settledTurnStart([user("u1"), fold("a1"), answer("a1"), stillRunning("a1")])).toEqual({ replyKey: "fold:a1" });
  });

  it("starts at the answer of the newest turn when older turns settled before", () => {
    const items = [user("u1"), fold("a1"), answer("a1"), user("u2"), answer("a2")];
    expect(settledTurnStart(items)).toEqual({ replyKey: "a2" });
  });

  it("has no start for a turn that wrote no answer", () => {
    expect(settledTurnStart([user("u1"), fold("a1")])).toBeUndefined();
  });

  it("reads a continuation's own answer, with its notice as the turn's first row", () => {
    const items = [user("u1"), fold("a1"), answer("a1"), notice("n1", "delegated-task"), fold("a2"), answer("a2")];
    expect(settledTurnStart(items)).toEqual({ replyKey: "fold:a2", noticeKey: "n1" });
  });
});

describe("endCapForRows", () => {
  describe("for a turn that continues an earlier one", () => {
    const first = [user("u1"), fold("a1"), answer("a1")];
    const continued = [...first, notice("n1", "delegated-task"), fold("a2"), answer("a2")];

    it("holds the notice, not the fold, under the band when the continuation arrives already settled", () => {
      expect(endCapForRows({ previous: first, next: continued, following: true, previousTopOf: () => undefined, line: LINE }))
        .toEqual({ key: "n1", top: LINE });
    });

    it("holds the notice when a followed continuation settles", () => {
      const live = [...first, notice("n1", "delegated-task"), liveHeader];
      expect(endCapForRows({ previous: live, next: continued, following: true, previousTopOf: () => 300, line: LINE }))
        .toEqual({ key: "n1", top: LINE });
    });

    it("brings back a notice the live work scrolled off when its reply had not been read yet", () => {
      const live = [...first, notice("n1", "delegated-task"), liveHeader];
      expect(endCapForRows({ previous: live, next: continued, following: true, previousTopOf: (key) => key === "n1" ? -120 : 300, line: LINE }))
        .toEqual({ key: "n1", top: LINE });
    });

    it("keeps following a continuation the reader had already read past the reply's start of", () => {
      const live = [...first, notice("n1", "delegated-task"), liveHeader];
      expect(endCapForRows({ previous: live, next: continued, following: true, previousTopOf: (key) => key === "fold:a2" ? -40 : -300, line: LINE })).toBe("keep");
    });

    it("leaves a reader who is not following where they are", () => {
      expect(endCapForRows({ previous: first, next: continued, following: false, previousTopOf: () => undefined, line: LINE })).toBe("keep");
    });
  });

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

describe("hasLeavingWork", () => {
  const group = (...exits: ("fade" | "close" | "cut" | undefined)[]) => ({
    key: "still:a1", type: "still-running", messageId: "a1",
    members: exits.map((exit, index) => ({ kind: "agent", id: `call:${index}`, startedAt: "2026-10-10T10:00:00.000Z", ...(exit ? { exit } : {}) })),
  }) as MessageListItem;

  it("is true once any tile starts to leave, in either beat", () => {
    expect(hasLeavingWork([answer("a1"), group(undefined, "fade")])).toBe(true);
    expect(hasLeavingWork([answer("a1"), group("close")])).toBe(true);
  });

  // A cut tile is gone in the frame it is set, so no shrink follows for the view to ride out.
  it("is false for a tile that was cut", () => {
    expect(hasLeavingWork([answer("a1"), group("cut")])).toBe(false);
    expect(hasLeavingWork([answer("a1"), group("cut", "fade")])).toBe(true);
  });

  it("is false while every tile stays, and when no group is listed", () => {
    expect(hasLeavingWork([answer("a1"), group(undefined, undefined)])).toBe(false);
    expect(hasLeavingWork([user("u1"), answer("a1")])).toBe(false);
  });
});

describe("settledAtTail", () => {
  const live = [user("u1"), liveHeader];
  const settled = [user("u1"), fold("a1"), answer("a1"), stillRunning("a1")];

  // The view's hold must not depend on whether the reply's start is still in view (the cap's question): at a narrow
  // window the start is already under the band when the turn settles, and the fold collapse still drops the view.
  it("names the turn that settled under a follower, whatever the cap decides about its start", () => {
    expect(settledAtTail(live, settled, true)).toEqual({ replyKey: "fold:a1" });
    expect(endCapForRows({ previous: live, next: settled, following: true, previousTopOf: () => -40, line: LINE })).toBe("keep");
  });

  it("names nothing for a reader who is not following, a turn still at work, or rows that did not settle anything", () => {
    expect(settledAtTail(live, settled, false)).toBeUndefined();
    expect(settledAtTail(settled, live, true)).toBeUndefined();
    expect(settledAtTail(settled, settled, true)).toBeUndefined();
  });
});

describe("shouldHoldEndRest", () => {
  const live = [user("u1"), liveHeader];
  const settled = [user("u1"), fold("a1"), answer("a1"), stillRunning("a1")];
  const near = { scrollTop: 50, viewportHeight: 500, hasFloors: false } as const;

  // At 760x500 the settle dropped 97 to 37 because the reply's start was already under the band, so only the cap's
  // test for that start decided whether the view held.
  it("holds through a settle near the top, whether or not the reply's start is still in view", () => {
    expect(shouldHoldEndRest({ ...near, previous: live, next: settled, following: true })).toBe(true);
  });

  // A live turn replaces its status row with its first text; the rows get shorter before they grow, and the view fell 8px.
  it("holds while a live turn's rows change near the top", () => {
    expect(shouldHoldEndRest({ ...near, previous: live, next: [user("u1"), liveHeader, answer("a1", true)], following: true })).toBe(true);
  });

  it("leaves a long transcript to scroll with the change", () => {
    expect(shouldHoldEndRest({ ...near, scrollTop: 4_000, previous: live, next: settled, following: true })).toBe(false);
    expect(shouldHoldEndRest({ ...near, scrollTop: 4_000, previous: live, next: live, following: true })).toBe(false);
  });

  it("holds nothing when the rows neither belong to a live turn nor settled one", () => {
    expect(shouldHoldEndRest({ ...near, previous: settled, next: settled, following: true })).toBe(false);
    expect(shouldHoldEndRest({ ...near, previous: live, next: settled, following: false })).toBe(false);
  });
});

describe("holdsRestNearTop", () => {
  // Near the top the view has no room to take the fold collapse up by scrolling, so it would drop and rise again.
  it("holds near the top of the transcript, where scrolling cannot take the collapse up", () => {
    expect(holdsRestNearTop(97, 500)).toBe(true);
    expect(holdsRestNearTop(197, 300)).toBe(true);
  });

  // Deeper in, the view scrolls with the collapse and the reply stays put; a hold would leave blank space under it.
  it("lets a long transcript scroll, so the reply stays where it is on screen", () => {
    expect(holdsRestNearTop(4_000, 500)).toBe(false);
  });
});

describe("runningBlockFloor", () => {
  const first = [user("u1"), fold("a1"), answer("a1")];
  const wake = [notice("n1", "delegated-task"), fold("a2"), answer("a2")];

  // At 200% zoom the short turn rests low, which parks the block under the band and leaves an empty band above the notice.
  it("lifts the running block's bottom edge to the held line, so the notice opens right under the band", () => {
    const floor = runningBlockFloor([...first, runningBlock("a1"), ...wake], LINE);
    expect(floor).toEqual(expect.objectContaining({ key: "still:a1", top: LINE }));
  });

  it("does not hold a block whose work has all finished", () => {
    expect(runningBlockFloor([...first, runningBlock("a1", 5), ...wake], LINE)).toBeUndefined();
    expect(runningBlockFloor([...first, stillRunning("a1"), ...wake], LINE)).toBeUndefined();
  });

  it("holds only the block that sits before the newest continuation notice", () => {
    expect(runningBlockFloor([...first, ...wake, runningBlock("a2")], LINE)).toBeUndefined();
    expect(runningBlockFloor([...first, runningBlock("a1"), user("u2"), liveHeader], LINE)).toBeUndefined();
  });

  it("works with the answer's own floor, which keeps lifting a sliver of the answer's tail", () => {
    const items = [...first, runningBlock("a1"), ...wake];
    expect(endFloors(items, LINE).map((floor) => floor.key)).toEqual(["a1", "still:a1"]);
    expect(endFloors([...first, ...wake], LINE).map((floor) => floor.key)).toEqual(["a1"]);
  });
});

describe("answerTailFloor", () => {
  const first = [user("u1"), fold("a1"), answer("a1")];

  it("floors the answer before a continuation notice at the held line", () => {
    const items = [...first, notice("n1", "delegated-task"), fold("a2"), answer("a2")];
    expect(answerTailFloor(items, LINE)).toEqual(expect.objectContaining({ key: "a1", top: LINE }));
  });

  it("looks past the answer's closing rows, such as the work still running under it", () => {
    const items = [...first, stillRunning("a1"), notice("n1", "provider-turn"), liveHeader];
    expect(answerTailFloor(items, LINE)?.key).toBe("a1");
  });

  it("rests the answer's edge at the prompt card when Still running follows, so its own 20px lead is the only gap", () => {
    const withGroup = [...first, stillRunning("a1"), notice("n1", "provider-turn"), liveHeader];
    expect(answerTailFloor(withGroup, LINE)).toEqual(expect.objectContaining({ top: stillRunningLine(LINE) }));
    // Without the group the answer's edge keeps the full held gap above whatever follows.
    expect(answerTailFloor([...first, notice("n1", "provider-turn"), liveHeader], LINE)?.top).toBe(LINE);
    // The tail that still counts as a sliver does not shrink, or the lift would start later than before.
    const lifted = answerTailFloor(withGroup, LINE)!;
    expect(lifted.reach).toBe(answerTailFloor([...first, notice("n1", "provider-turn"), liveHeader], LINE)!.reach + (LINE - stillRunningLine(LINE)));
  });

  it("has no floor when the reader started the newest turn, since their prompt sits under the answer", () => {
    expect(answerTailFloor([...first, user("u2"), liveHeader], LINE)).toBeUndefined();
  });

  it("has no floor when nothing but a notice precedes it", () => {
    expect(answerTailFloor([notice("n1", "delegated-task"), liveHeader], LINE)).toBeUndefined();
  });
});
