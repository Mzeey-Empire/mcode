// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualViewport, virtualRowElementId, type ViewportPosition, type VirtualHost, type VirtualRow } from "../virtual-viewport";

class SilentObserver implements ResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const nextFrame = () => vi.advanceTimersByTimeAsync(16);
const rows: VirtualRow[] = Array.from({ length: 40 }, (_, index) => ({ id: `r${index}`, height: 40 }));

function stubReducedMotion(reduce: boolean): void {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: reduce, media: query, addEventListener() {}, removeEventListener() {} }));
}

describe("VirtualViewport additions", () => {
  let view: VirtualViewport;
  let hosts: readonly VirtualHost[];
  let animate: ReturnType<typeof vi.fn<HTMLElement["animate"]>>;

  function animatedIds(): string[] {
    return animate.mock.contexts.map((element) => (element as HTMLElement).getAttribute("data-virtual-key") ?? "");
  }

  function hostElement(id: string): HTMLDivElement {
    const host = hosts.find((candidate) => candidate.id === id);
    if (!host) throw new Error(`${id} is not visible`);
    return host.element;
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    vi.stubGlobal("ResizeObserver", SilentObserver);
    stubReducedMotion(false);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(200);
    animate = vi.fn<HTMLElement["animate"]>();
    HTMLElement.prototype.animate = animate;
    const container = document.createElement("div");
    document.body.append(container);
    hosts = [];
    view = new VirtualViewport(container, (next) => { hosts = next; }, () => {}, { ariaLabel: "Rows" });
    view.setRows(rows);
  });

  afterEach(() => {
    view.destroy();
    vi.useRealTimers();
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(HTMLElement.prototype, "animate");
  });

  it("gives each visible row's wrapper an id a grouping element can own, and moves it with the row", () => {
    expect(hostElement("r1").parentElement?.id).toBe(virtualRowElementId("virtual", "r1"));
    view.setRows([rows[1]!, rows[0]!, ...rows.slice(2)]);
    expect(hostElement("r0").parentElement?.id).toBe(virtualRowElementId("virtual", "r0"));
    expect(hostElement("r1").parentElement?.id).toBe(virtualRowElementId("virtual", "r1"));
    // A key with a space or colon still gives one token, since aria-owns splits on whitespace.
    expect(virtualRowElementId("transcript", "tool call:1 a")).not.toMatch(/\s/);
  });

  it("slides a reordered visible host once from its old offset", () => {
    const moved = hostElement("r1");
    view.setRows([rows[1]!, rows[0]!, ...rows.slice(2)], { flip: true });

    expect(animate.mock.contexts.filter((element) => element === moved)).toHaveLength(1);
    const call = animate.mock.calls[animate.mock.contexts.indexOf(moved)];
    expect(call?.[0]).toEqual([{ transform: "translateY(40px)" }, { transform: "translateY(0)" }]);
    expect(animatedIds().sort()).toEqual(["r0", "r1"]);
  });

  it("does not animate a host that enters view", () => {
    expect(hosts.some((host) => host.id === "r39")).toBe(false);
    view.setRows([rows[39]!, ...rows.slice(0, 39)], { flip: true });

    expect(hosts.some((host) => host.id === "r39")).toBe(true);
    expect(animatedIds()).not.toContain("r39");
    expect(animatedIds()).toContain("r0");
  });

  it("animates nothing without flip or under reduced motion", () => {
    view.setRows([rows[1]!, rows[0]!, ...rows.slice(2)]);
    expect(animate).not.toHaveBeenCalled();

    stubReducedMotion(true);
    view.setRows(rows, { flip: true });
    expect(animate).not.toHaveBeenCalled();
  });

  it("calls onLayout once per frame for several scroll events", async () => {
    const listener = vi.fn();
    view.onLayout(listener);
    for (const top of [40, 80, 120]) {
      view.viewport.scrollTop = top;
      view.viewport.dispatchEvent(new Event("scroll"));
    }
    expect(listener).not.toHaveBeenCalled();

    await nextFrame();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("stops calling onLayout after unsubscribe", async () => {
    const listener = vi.fn();
    const unsubscribe = view.onLayout(listener);
    unsubscribe();
    view.viewport.dispatchEvent(new Event("scroll"));
    await nextFrame();

    expect(listener).not.toHaveBeenCalled();
  });

  it("keeps the flow host out of the published hosts and hides it when its row is gone", () => {
    view.destroy();
    const container = document.createElement("div");
    document.body.append(container);
    view = new VirtualViewport(container, (next) => { hosts = next; }, () => {}, { ariaLabel: "Rows", flowHostId: "bar" });
    view.setRows([rows[0]!, { id: "bar", height: 32 }, rows[1]!]);

    expect(view.flowHost?.style.position).toBe("sticky");
    expect(view.flowHost?.style.display).toBe("flow-root");
    expect(hosts.map((host) => host.id)).toEqual(["r0", "r1"]);

    view.setRows([rows[0]!, rows[1]!]);
    expect(view.flowHost?.style.display).toBe("none");
  });

  it("takes the flow host's empty wrapper out of flow so the content is not stacked twice", () => {
    view.destroy();
    const container = document.createElement("div");
    document.body.append(container);
    view = new VirtualViewport(container, (next) => { hosts = next; }, () => {}, { ariaLabel: "Rows", flowHostId: "bar" });
    view.setRows([rows[0]!, { id: "bar", height: 32 }, rows[1]!]);

    const wrappers = [...container.querySelectorAll<HTMLElement>("[data-index]")];
    expect(wrappers.map((wrapper) => wrapper.dataset.index)).toEqual(["0", "1", "2"]);
    expect(wrappers.map((wrapper) => wrapper.style.position)).toEqual(["absolute", "absolute", "absolute"]);
  });

  it("fills above the flow host so a short list ends on the bottom edge, and drops the fill once it overflows", async () => {
    view.destroy();
    const container = document.createElement("div");
    document.body.append(container);
    view = new VirtualViewport(container, (next) => { hosts = next; }, () => {}, { ariaLabel: "Rows", flowHostId: "bar" });
    view.setRows([rows[0]!, { id: "bar", height: 32 }, rows[1]!]);
    await nextFrame();

    expect(view.rowBottom("r1")).toBe(200);
    expect(view.rowBottom("bar")).toBe(160);
    expect(view.rowTop("r0")).toBe(0);

    view.setRows([...rows.slice(0, 10), { id: "bar", height: 32 }, rows[10]!]);
    await nextFrame();

    expect(view.rowBottom("bar")).toBe(432);
    expect(view.rowBottom("r10")).toBe(472);
  });

  it("hands a released move back to the reading row so later row changes stop chasing the target", () => {
    view.destroy();
    const container = document.createElement("div");
    document.body.append(container);
    const positions: ViewportPosition[] = [];
    view = new VirtualViewport(container, (next) => { hosts = next; }, (position) => positions.push(position), { ariaLabel: "Rows" });
    view.setRows(rows);

    view.moveTo({ kind: "target", key: "r10", align: "start" }, false, { release: true });
    view.setRows(rows.slice(1));

    expect(positions.at(-1)?.kind).toBe("reading");
  });

  it("keeps an unreleased target across row changes", () => {
    view.destroy();
    const container = document.createElement("div");
    document.body.append(container);
    const positions: ViewportPosition[] = [];
    view = new VirtualViewport(container, (next) => { hosts = next; }, (position) => positions.push(position), { ariaLabel: "Rows" });
    view.setRows(rows);

    view.moveTo({ kind: "target", key: "r10", align: "center" });
    view.setRows(rows.slice(1));

    expect(positions.at(-1)).toEqual({ kind: "target", key: "r10", align: "center" });
  });

  it("shrinks the scroller back to its rows when rows below the reading row go away", () => {
    const content = () => view.viewport.querySelector<HTMLElement>(".virtual-content");
    view.moveTo({ kind: "reading", key: "r30", offset: 0 });

    view.setRows(rows.slice(0, 32));

    expect(content()?.style.height).toBe("1280px");
  });

  it("reports the scroller's visible height", () => {
    expect(view.clientHeight).toBe(200);
  });

  describe("end cap", () => {
    let positions: ViewportPosition[];

    beforeEach(() => {
      view.destroy();
      const container = document.createElement("div");
      document.body.append(container);
      positions = [];
      view = new VirtualViewport(container, (next) => { hosts = next; }, (position) => positions.push(position), { ariaLabel: "Rows" });
      view.setRows(rows.slice(0, 5));
      view.moveTo({ kind: "end" });
    });

    it("stops following and holds the capped row once rows added below push the end past its start", () => {
      view.capEnd({ key: "r3", top: 10 });
      view.setRows(rows.slice(0, 10));

      expect(positions.at(-1)).toEqual({ kind: "reading", key: "r3", offset: -10 });
    });

    it("keeps following the end while it stays short of the cap", () => {
      view.capEnd({ key: "r3", top: 10 });
      view.setRows(rows.slice(0, 6));

      expect(positions.at(-1)).toEqual({ kind: "end" });
    });

    it("lets rows that arrive after the hold extend below it without moving the reader", () => {
      view.capEnd({ key: "r3", top: 10 });
      view.setRows(rows.slice(0, 10));
      view.setRows(rows.slice(0, 20));

      expect(positions.at(-1)).toEqual({ kind: "reading", key: "r3", offset: -10 });
    });

    // A 200px transcript, as in a zoomed window: the rows after a continuation's notice fill it, so plain
    // end-following leaves the notice above the band and its answer reading as the reply to the pinned prompt.
    it("puts a notice under the band when following the end had carried it off the top", () => {
      view.setRows(rows.slice(0, 12));
      view.moveTo({ kind: "end" });

      view.capEnd({ key: "r8", top: 44 });
      view.setRows(rows.slice(0, 13));

      expect(positions.at(-1)).toEqual({ kind: "reading", key: "r8", offset: -44 });
    });

    it("drops the cap when the reader moves, so reaching the end follows it again", () => {
      view.capEnd({ key: "r3", top: 10 });
      view.moveTo({ kind: "end" });
      view.setRows(rows.slice(0, 10));

      expect(positions.at(-1)).toEqual({ kind: "end" });
    });

    // 200% zoom: a 225px transcript with the 16px top inset and the 56px pill clearance. The band's bottom plus
    // an 8px gap puts a held turn's first row 16px + line below the top, where line is 36 for the 44px compact band
    // and 82 for the 90px full one, so the room left for the turn is 117px and 71px.
    describe("in a 225px transcript with the jump pill's clearance", () => {
      const turnRows = (count: number) => rows.slice(0, 5 + count);

      function followTurn(line: number, turnLength: number): void {
        view.destroy();
        vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(225);
        const container = document.createElement("div");
        document.body.append(container);
        positions = [];
        view = new VirtualViewport(container, (next) => { hosts = next; }, (position) => positions.push(position), { ariaLabel: "Rows" });
        view.setInsets({ top: 16, bottom: 56 });
        view.setRows(turnRows(1));
        view.moveTo({ kind: "end" });
        view.capEnd({ key: "r5", top: line });
        view.setRows(turnRows(turnLength));
      }

      it("shows a turn whole when it fits between the band and the pill clearance", () => {
        followTurn(36, 2);

        expect(positions.at(-1)).toEqual({ kind: "end" });
      });

      it("holds a turn too tall to fit with its start a gap below the band", () => {
        followTurn(36, 4);

        expect(positions.at(-1)).toEqual({ kind: "reading", key: "r5", offset: -36 });
      });

      it("holds a turn that fits under the compact band but not under the full one", () => {
        followTurn(82, 2);

        expect(positions.at(-1)).toEqual({ kind: "reading", key: "r5", offset: -82 });
      });
    });

    describe("after a hold", () => {
      beforeEach(() => {
        view.capEnd({ key: "r3", top: 10 });
        view.setRows(rows.slice(0, 10));
      });

      it("follows the end again when asked, so rows that arrived below the held reply come into view", () => {
        expect(view.followEndIfHeld(false)).toBe(true);
        view.setRows(rows.slice(0, 14));

        expect(positions.at(-1)).toEqual({ kind: "end" });
      });

      it("leaves a reader who scrolled away after the hold where they are", () => {
        view.viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -120 }));
        view.viewport.scrollTop = 40;
        view.viewport.dispatchEvent(new Event("scroll"));

        expect(view.followEndIfHeld(false)).toBe(false);
        view.setRows(rows.slice(0, 14));

        expect(positions.at(-1)).toMatchObject({ kind: "reading", key: "r1" });
      });

      it("has nothing to release once the reader moved the view themselves", () => {
        view.moveTo({ kind: "reading", key: "r1", offset: 0 });

        expect(view.followEndIfHeld(false)).toBe(false);
      });
    });

    // The jump pill offers a way back only to a reader who left the followed position, so it reads this.
    it("reports a hold only while a cap, not the reader, keeps the view off the tail", () => {
      expect(view.isHeldAtCap()).toBe(false);
      view.capEnd({ key: "r3", top: 10 });
      view.setRows(rows.slice(0, 10));
      expect(view.isHeldAtCap()).toBe(true);

      view.viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -120 }));
      view.viewport.scrollTop = 40;
      view.viewport.dispatchEvent(new Event("scroll"));
      expect(view.isHeldAtCap()).toBe(false);
    });

    it("ends the hold when the view follows the end again", () => {
      view.capEnd({ key: "r3", top: 10 });
      view.setRows(rows.slice(0, 10));
      view.followEndIfHeld(false);
      expect(view.isHeldAtCap()).toBe(false);
    });

    it("has no hold to release while the view still follows the end", () => {
      expect(view.followEndIfHeld(false)).toBe(false);
    });

    it("drops the cap when it is cleared", () => {
      view.capEnd({ key: "r3", top: 10 });
      view.capEnd(undefined);
      view.setRows(rows.slice(0, 10));

      expect(positions.at(-1)).toEqual({ kind: "end" });
    });
  });
});

describe("VirtualViewport end floor", () => {
  // A 225px transcript with the 16px top inset and the 56px pill clearance, so the rows rest at most 153px above the end.
  const answerRows = (answerHeight: number): VirtualRow[] => [
    { id: "prompt", height: 40 },
    { id: "answer", height: answerHeight },
    { id: "work", height: 40 },
    { id: "reply", height: 40 },
  ];
  let view: VirtualViewport;
  let positions: ViewportPosition[];

  function mount(rowsToShow: VirtualRow[], height = 225): void {
    vi.stubGlobal("ResizeObserver", SilentObserver);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(height);
    // jsdom has no layout, so without a scroll height the scroller clamps every scrollTop to 0.
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(10_000);
    const container = document.createElement("div");
    document.body.append(container);
    positions = [];
    view = new VirtualViewport(container, () => {}, (position) => positions.push(position), { ariaLabel: "Rows", padBelowReadingRow: true });
    view.setInsets({ top: 16, bottom: 56 });
    view.setRows(rowsToShow);
    view.moveTo({ kind: "end" });
  }

  afterEach(() => {
    view.destroy();
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  // The rows total 240px, so the end rests at 87. The answer ends at 160, which leaves its last 37px under a line 36px
  // below the inset's edge: a sliver of its tail with its text hidden above.
  it("lifts the end until the cut answer's bottom edge sits on the line, and still follows the end", () => {
    mount(answerRows(120));
    view.floorEnd([{ key: "answer", top: 36, reach: 72 }]);
    view.setRows(answerRows(120));

    expect(view.viewport.scrollTop).toBe(124);
    expect(view.rowTop("work")).toBe(36);
    expect(positions.at(-1)).toEqual({ kind: "end" });
  });

  it("leaves the end alone when more of the answer than a sliver would be lifted away", () => {
    mount(answerRows(120));
    view.floorEnd([{ key: "answer", top: 36, reach: 30 }]);
    view.setRows(answerRows(120));

    expect(view.viewport.scrollTop).toBe(87);
  });

  it("follows the end again once the rows below grow past the lifted rest", () => {
    mount(answerRows(120));
    view.floorEnd([{ key: "answer", top: 36, reach: 72 }]);
    view.setRows([...answerRows(120), { id: "more", height: 80 }]);

    expect(view.viewport.scrollTop).toBe(167);
  });

  // The rows below the answer shrinking (a finished tile closing up) must not drop the view to the natural end only for
  // the next rows to lift it again: the reader would watch the transcript dip and return.
  it("keeps the lifted rest while the rows below the answer shrink past the sliver reach", () => {
    mount(answerRows(120));
    view.floorEnd([{ key: "answer", top: 36, reach: 72 }]);
    view.setRows(answerRows(120));
    expect(view.viewport.scrollTop).toBe(124);
    view.holdEndRest();

    const shrunk = [{ id: "prompt", height: 40 }, { id: "answer", height: 120 }, { id: "work", height: 10 }, { id: "reply", height: 10 }];
    view.setRows(shrunk);
    expect(view.viewport.scrollTop).toBe(124);
    expect(view.rowTop("work")).toBe(36);

    view.setRows([...shrunk, { id: "more", height: 120 }]);
    expect(view.viewport.scrollTop).toBe(147);
  });

  it("lets the rows below shrink the end when no hold was armed", () => {
    mount(answerRows(120));
    view.floorEnd([{ key: "answer", top: 36, reach: 30 }]);
    view.setRows(answerRows(120));
    view.setRows([{ id: "prompt", height: 40 }, { id: "answer", height: 120 }, { id: "work", height: 20 }, { id: "reply", height: 20 }]);

    expect(view.viewport.scrollTop).toBe(47);
  });

  it("judges the sliver afresh once the reader has left the end and come back", () => {
    mount(answerRows(120));
    view.floorEnd([{ key: "answer", top: 36, reach: 72 }]);
    view.setRows(answerRows(120));
    view.holdEndRest();
    view.moveTo({ kind: "reading", key: "prompt", offset: 0 });
    view.setRows([{ id: "prompt", height: 40 }, { id: "answer", height: 120 }, { id: "work", height: 10 }, { id: "reply", height: 10 }]);
    view.moveTo({ kind: "end" });

    expect(view.viewport.scrollTop).toBe(27);
  });

  // A page only a little taller than the transcript rests where the answer is still whole on screen, so the floor lifts
  // nothing. The tile closing then pulled the end down with it and the answer slid down the screen, then back up when the
  // continuation's answer landed.
  describe("when the owner holds the rest for a closing tile", () => {
    const withTile = (tile: number): VirtualRow[] => [
      { id: "prompt", height: 140 }, { id: "answer", height: 80 }, { id: "tile", height: tile }, { id: "notice", height: 40 }, { id: "live", height: 28 },
    ];
    const seen: number[] = [];

    function closeTile(): void {
      for (const tile of [130, 118, 106, 94]) {
        view.setRows(withTile(tile));
        seen.push(view.viewport.scrollTop);
      }
    }

    it("never lowers the view while the tile closes, even where nothing was lifted", () => {
      seen.length = 0;
      mount(withTile(142));
      // The answer starts 140 down and the line is 36, so no sliver of it shows: the floor lifts nothing.
      view.floorEnd([{ key: "answer", top: 36, reach: 72 }]);
      view.setRows(withTile(142));
      const resting = view.viewport.scrollTop;
      expect(resting).toBe(16 + 430 + 56 - 225);
      view.holdEndRest();

      closeTile();

      expect(seen).toEqual([resting, resting, resting, resting]);
      expect(view.rowTop("answer")).toBe(140 - resting);
    });

    // The owner arms the hold on rows still at their old sizes. Any pass before the shrink arrives (a measurement, a row
    // added elsewhere) lands on the very rest the hold was armed at, and must not count as rows growing past it.
    it("keeps the hold through a pass that leaves the rest where it was, so the first shrink is held", () => {
      seen.length = 0;
      mount(withTile(142));
      view.floorEnd([{ key: "answer", top: 36, reach: 72 }]);
      view.setRows(withTile(142));
      const resting = view.viewport.scrollTop;
      view.holdEndRest();

      view.setRows(withTile(142));
      expect(view.viewport.scrollTop).toBe(resting);
      closeTile();

      expect(seen).toEqual([resting, resting, resting, resting]);
    });

    // The closing tile's Still running block asks for its own floor while work runs in it, and gives it up when the
    // work finishes. The hold belongs to the rows, not to one floor, so it survives either change and ends only when
    // no floor it was armed over remains.
    describe("while the set of floors changes", () => {
      const answer = { key: "answer", top: 36, reach: 72 };
      const block = { key: "tile", top: 36, reach: 96 };

      function holdOver(floors: typeof answer[]): number {
        seen.length = 0;
        mount(withTile(142));
        view.floorEnd(floors);
        view.setRows(withTile(142));
        const resting = view.viewport.scrollTop;
        view.holdEndRest();
        return resting;
      }

      it("lifts once, then holds, when the running block's floor appears with the close", () => {
        const resting = holdOver([answer]);
        view.floorEnd([answer, block]);
        view.setRows(withTile(142));
        const lifted = view.viewport.scrollTop;
        closeTile();

        expect(lifted).toBeGreaterThan(resting);
        expect(seen).toEqual([lifted, lifted, lifted, lifted]);
      });

      it("holds when the running block's floor leaves with the close, and still lifts the tile's rest", () => {
        const resting = holdOver([answer, block]);
        // The block's floor lifted the end past the natural one, and the hold keeps that rest while the tile closes.
        expect(resting).toBeGreaterThan(16 + 430 + 56 - 225);
        view.floorEnd([answer]);
        closeTile();

        expect(seen).toEqual([resting, resting, resting, resting]);
      });

      it("lets go once no floor it was armed over remains", () => {
        holdOver([answer, block]);
        view.floorEnd([{ key: "elsewhere", top: 36, reach: 72 }]);
        closeTile();

        expect(seen.at(-1)).toBe(16 + 382 + 56 - 225);
      });

      // The continuation's rows arrive in several passes: its header, a thought, then the answer streaming in. The view may
      // follow them up, but must not drop between passes and rise again.
      it("moves up once as the continuation arrives and never dips between its passes", () => {
        const resting = holdOver([answer, block]);
        closeTile();
        const arrival = [
          [{ id: "head", height: 28 }],
          [{ id: "head", height: 28 }, { id: "thought", height: 24 }],
          [{ id: "head", height: 28 }, { id: "thought", height: 24 }, { id: "reply", height: 40 }],
          [{ id: "head", height: 28 }, { id: "thought", height: 24 }, { id: "reply", height: 90 }],
        ];
        const tops: number[] = [];
        for (const tail of arrival) {
          view.setRows([{ id: "prompt", height: 140 }, { id: "answer", height: 80 }, { id: "tile", height: 94 }, { id: "notice", height: 40 }, ...tail]);
          tops.push(view.viewport.scrollTop);
        }

        expect(tops[0]).toBe(resting);
        expect(tops).toEqual([...tops].sort((a, b) => a - b));
        expect(tops.at(-1)).toBeGreaterThan(resting);
      });
    });

    it("follows the end once the rows below grow past the held rest, and then follows shrinks again", () => {
      seen.length = 0;
      mount(withTile(142));
      view.floorEnd([{ key: "answer", top: 36, reach: 72 }]);
      view.setRows(withTile(142));
      const resting = view.viewport.scrollTop;
      view.holdEndRest();
      closeTile();

      view.setRows([...withTile(94), { id: "reply", height: 120 }]);
      expect(view.viewport.scrollTop).toBe(resting - 48 + 120);

      view.setRows([...withTile(94), { id: "reply", height: 60 }]);
      expect(view.viewport.scrollTop).toBe(resting - 48 + 60);
    });

    it("lets a reader who scrolled away and returned to the end see the natural end", () => {
      seen.length = 0;
      mount(withTile(142));
      view.floorEnd([{ key: "answer", top: 36, reach: 72 }]);
      view.setRows(withTile(142));
      view.holdEndRest();
      closeTile();
      view.moveTo({ kind: "reading", key: "prompt", offset: 0 });
      view.moveTo({ kind: "end" });

      expect(view.viewport.scrollTop).toBe(16 + 382 + 56 - 225);
    });

    // A hold needs no floor: a settled turn's live work collapses into its fold with no continuation in sight.
    it("holds the rest with no floor too", () => {
      seen.length = 0;
      mount(withTile(142));
      view.setRows(withTile(142));
      const resting = view.viewport.scrollTop;
      view.holdEndRest();
      closeTile();

      expect(seen).toEqual([resting, resting, resting, resting]);
    });

    it("keeps a floorless hold through passes that change the floors to none", () => {
      seen.length = 0;
      mount(withTile(142));
      view.setRows(withTile(142));
      const resting = view.viewport.scrollTop;
      view.holdEndRest();
      view.floorEnd([]);
      closeTile();

      expect(seen).toEqual([resting, resting, resting, resting]);
    });

    it("rests at the natural end when nothing was armed and no floor asks", () => {
      seen.length = 0;
      mount(withTile(142));
      view.setRows(withTile(142));
      closeTile();

      expect(seen.at(-1)).toBe(16 + 382 + 56 - 225);
    });
  });

  // The reader follows the end of a short transcript at 760x500. The turn settles: its live rows collapse into the fold
  // and the work the answer outlived arrives below, a second tile a moment later. The viewport's scrollTop went 97, 37,
  // 85: the fold dropped down the screen and rose again.
  describe("when a turn's live work collapses into its fold", () => {
    const PROMPT = 279;
    const turn = (rows: VirtualRow[]): VirtualRow[] => [{ id: "prompt", height: PROMPT }, { id: "header", height: 28 }, ...rows];
    const live = turn([{ id: "narrative", height: 190 }, { id: "answer", height: 100 }, { id: "status", height: 20 }]);
    const settled = (outlived: number) => turn([{ id: "answer", height: 100 }, { id: "still", height: outlived }]);
    const settle = (hold: boolean) => {
      mount(live, 500);
      const resting = view.viewport.scrollTop;
      // The owner arms the hold on the rows as they stand, before the collapse arrives.
      if (hold) view.holdEndRest();
      return resting;
    };

    it("keeps the fold where it is while the live rows collapse and the outlived work arrives and grows", () => {
      const resting = settle(true);
      const tops: number[] = [];
      for (const outlived of [87, 87, 135]) {
        view.setRows(settled(outlived));
        tops.push(view.viewport.scrollTop);
      }

      expect(tops).toEqual([resting, resting, resting]);
      expect(view.rowTop("header")).toBe(PROMPT - resting);
    });

    it("drops the view and brings it back when nothing was armed", () => {
      const resting = settle(false);
      const tops: number[] = [];
      for (const outlived of [87, 135]) {
        view.setRows(settled(outlived));
        tops.push(view.viewport.scrollTop);
      }

      expect(tops[0]).toBeLessThan(resting);
      expect(tops[1]).toBeGreaterThan(tops[0]!);
    });

    it("follows the end again once the rows below grow past the held rest", () => {
      const resting = settle(true);
      view.setRows(settled(135));
      view.setRows([...settled(135), { id: "next", height: 160 }]);

      expect(view.viewport.scrollTop).toBeGreaterThan(resting);
      expect(view.viewport.scrollTop).toBe(16 + (PROMPT + 28 + 100 + 135 + 160) + 56 - 500);
    });

    it("lets go when the reader scrolls away and comes back", () => {
      settle(true);
      view.setRows(settled(87));
      view.moveTo({ kind: "reading", key: "prompt", offset: 0 });
      view.moveTo({ kind: "end" });

      expect(view.viewport.scrollTop).toBe(16 + (PROMPT + 28 + 100 + 87) + 56 - 500);
    });
  });

  // A finished tile above the answer closes in the render the answer lands, so the rows move once: the tile's height
  // leaves and the answer's arrives in the same pass. Closed afterwards, the same tile slid the answer up by its height.
  describe("when a tile closes in the pass the answer lands", () => {
    const rowsWith = (tile: number | undefined, below: VirtualRow[]): VirtualRow[] => [
      { id: "prompt", height: 140 }, { id: "answer", height: 80 },
      ...(tile === undefined ? [] : [{ id: "tile", height: tile }]),
      { id: "notice", height: 40 }, ...below,
    ];
    const landed = [{ id: "fold", height: 40 }, { id: "reply", height: 150 }, { id: "meta", height: 32 }];

    it("rests the reply where it first paints, through the tile's row closing and then leaving", () => {
      mount(rowsWith(94, [{ id: "live", height: 28 }]));
      view.floorEnd([{ key: "answer", top: 36, reach: 72 }]);
      view.setRows(rowsWith(94, [{ id: "live", height: 28 }]));

      view.setRows(rowsWith(0, landed));
      const first = { scrollTop: view.viewport.scrollTop, reply: view.rowTop("reply") };
      view.setRows(rowsWith(undefined, landed));

      expect({ scrollTop: view.viewport.scrollTop, reply: view.rowTop("reply") }).toEqual(first);
    });
  });

  it("lifts nothing for rows that fit the transcript", () => {
    mount([{ id: "prompt", height: 20 }, { id: "answer", height: 40 }, { id: "work", height: 40 }]);
    view.floorEnd([{ key: "answer", top: 36, reach: 72 }]);
    view.setRows([{ id: "prompt", height: 20 }, { id: "answer", height: 40 }, { id: "work", height: 40 }]);

    expect(view.viewport.scrollTop).toBe(0);
  });

  it("rests at the highest lift when several floors ask, and at the floor that still asks once another gives up", () => {
    mount(answerRows(120));
    // Row "work" lifted alone would rest at 110; the answer's floor asks for 124.
    view.floorEnd([{ key: "work", top: 90, reach: 72 }, { key: "answer", top: 36, reach: 72 }]);
    view.setRows(answerRows(120));
    expect(view.viewport.scrollTop).toBe(124);
  });

  it("rests at the floor that asks when another has too much of its row showing to lift", () => {
    mount(answerRows(120));
    view.floorEnd([{ key: "work", top: 90, reach: 72 }, { key: "answer", top: 36, reach: 30 }]);
    view.setRows(answerRows(120));
    expect(view.viewport.scrollTop).toBe(110);
  });

  it("stops lifting once the floor is cleared", () => {
    mount(answerRows(120));
    view.floorEnd([{ key: "answer", top: 36, reach: 72 }]);
    view.setRows(answerRows(120));
    view.floorEnd([]);
    view.setRows(answerRows(120));

    expect(view.viewport.scrollTop).toBe(87);
  });
});

describe("VirtualViewport reading order", () => {
  it("keeps rows that scroll back into view ahead of the rows below them, for a screen reader", () => {
    vi.stubGlobal("ResizeObserver", SilentObserver);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(200);
    // Without a scroll height the viewport cannot scroll, so no row would ever enter view.
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(40 * rows.length);
    const container = document.createElement("div");
    document.body.append(container);
    const view = new VirtualViewport(container, (next) => next.forEach((host) => { host.element.textContent = host.id; }), () => {}, { ariaLabel: "Rows" });
    try {
      view.setRows(rows);
      view.moveTo({ kind: "reading", key: "r20", offset: 0 });
      view.moveTo({ kind: "reading", key: "r2", offset: 0 });

      const read = [...container.querySelectorAll<HTMLElement>('[role="listitem"]')].map((item) => Number(item.textContent?.slice(1)));
      expect(read.length).toBeGreaterThan(1);
      expect(read).toEqual([...read].sort((a, b) => a - b));
      expect(read).toContain(2);
    } finally {
      view.destroy();
      document.body.replaceChildren();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });
});

describe("VirtualViewport first paint", () => {
  const CONTAINER_HEIGHT = 200;
  let container: HTMLElement;

  // Block layout without a stylesheet: an element is as tall as its container only when it asks for 100% or
  // its parent is a grid that stretches it; an empty auto-height block is 0px tall. vlist reads the viewport's
  // height once while it builds the list, so this decides whether the first commit has any rows.
  function laidOutHeight(element: HTMLElement): number {
    if (element === container) return CONTAINER_HEIGHT;
    const parent = element.parentElement;
    if (!parent) return 0;
    const fillsParent = element.style.height === "100%" || parent.style.display === "grid";
    return fillsParent ? laidOutHeight(parent) : 0;
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "setTimeout"] });
    vi.stubGlobal("ResizeObserver", SilentObserver);
    stubReducedMotion(false);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
      return laidOutHeight(this);
    });
    container = document.createElement("div");
    document.body.append(container);
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("publishes the visible rows on the commit that creates it, before any resize observation", () => {
    let hosts: readonly VirtualHost[] = [];
    const view = new VirtualViewport(container, (next) => { hosts = next; }, () => {}, { ariaLabel: "Rows" });

    view.setRows(rows);

    expect(hosts.map((host) => host.id)).toContain("r0");
    view.destroy();
  });
});

describe("VirtualViewport row growth", () => {
  let deliver: ResizeObserverCallback;

  class ControlledObserver implements ResizeObserver {
    constructor(callback: ResizeObserverCallback) { deliver = callback; }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    vi.stubGlobal("ResizeObserver", ControlledObserver);
    stubReducedMotion(false);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
    document.body.append(document.createElement("div"));
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("moves the rows below a row that grew in the frame it was measured, so the two never overlap", () => {
    let hosts: readonly VirtualHost[] = [];
    const view = new VirtualViewport(document.body.firstElementChild as HTMLElement, (next) => { hosts = next; }, () => {}, { ariaLabel: "Rows" });
    view.setRows(rows);
    const growing = hosts.find((host) => host.id === "r0")!.element;
    const below = hosts.find((host) => host.id === "r1")!.element;
    expect(below.parentElement?.style.transform).toBe("translateY(40px)");

    // A streaming answer wraps onto more lines: the observer reports the new height with no timer or frame in between.
    deliver([{ target: growing, borderBoxSize: [{ blockSize: 100, inlineSize: 300 }] } as unknown as ResizeObserverEntry], {} as ResizeObserver);

    expect(below.parentElement?.style.transform).toBe("translateY(100px)");
    view.destroy();
  });
});
