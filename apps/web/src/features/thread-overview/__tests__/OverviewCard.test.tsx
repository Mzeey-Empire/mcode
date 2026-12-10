import { act, fireEvent, render, screen } from "@testing-library/react";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OverviewCard } from "../overview-card";
import { newThreadOverviewScope } from "../overview-presentation";
import type { OverviewEntry, OverviewSectionId } from "../overview-registry";
import type { OverviewSubject } from "../overview-subject";

// Vitest stubs imported CSS, so the card's section rules are loaded from disk.
// oxlint-disable-next-line mcode/no-source-text-test -- The CSS is injected into jsdom so the test checks computed layout, not text.
const cardCss = NodeFS.readFileSync(
  NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "../overview-card.css"),
  "utf8",
);

const subject: OverviewSubject = { kind: "new-thread", workspaceId: "card-workspace" };
const scope = newThreadOverviewScope("card-workspace");

function entry(id: string, section: OverviewSectionId, visible: boolean): OverviewEntry {
  return {
    id,
    section,
    order: 0,
    subjects: ["thread"],
    Entry: () => (visible ? <div data-testid={`row-${id}`}>{id}</div> : null),
  };
}

function sectionStyle(section: OverviewSectionId) {
  const element = screen.getByTestId("thread-overview-card").querySelector(`[data-overview-section="${section}"]`);
  if (!(element instanceof HTMLElement)) throw new Error(`missing section ${section}`);
  const style = getComputedStyle(element);
  return { hidden: style.display === "none", divider: style.borderTopStyle === "solid" };
}

describe("OverviewCard", () => {
  let styleTag: HTMLStyleElement;
  beforeEach(() => {
    styleTag = document.createElement("style");
    styleTag.textContent = cardCss;
    document.head.append(styleTag);
  });
  afterEach(() => styleTag.remove());

  it("hides empty sections and draws dividers only between sections with rows", () => {
    render(
      <OverviewCard
        subject={subject}
        scope={scope}
        presentation="docked"
        entries={[
          entry("lane-row", "lane", true),
          entry("activity-empty", "activity", false),
          entry("terminal-row", "terminals", true),
          entry("usage-empty", "usage", false),
          entry("recap-row", "recap", true),
        ]}
      />,
    );

    expect(sectionStyle("lane")).toEqual({ hidden: false, divider: false });
    expect(sectionStyle("activity").hidden).toBe(true);
    expect(sectionStyle("terminals")).toEqual({ hidden: false, divider: true });
    expect(sectionStyle("usage").hidden).toBe(true);
    expect(sectionStyle("recap")).toEqual({ hidden: false, divider: true });
  });

  it("puts the first non-empty section directly under the header without a divider", () => {
    render(
      <OverviewCard
        subject={subject}
        scope={scope}
        presentation="overlay"
        entries={[entry("lane-empty", "lane", false), entry("usage-row", "usage", true)]}
      />,
    );

    expect(screen.getByTestId("thread-overview-card")).toHaveAttribute("data-presentation", "overlay");
    expect(sectionStyle("usage")).toEqual({ hidden: false, divider: false });
    expect(screen.getByTestId("thread-overview-card-header")).toHaveTextContent("Overview");
  });
});

describe("OverviewCard more-below fade", () => {
  class ObservedResize implements ResizeObserver {
    static instances: ObservedResize[] = [];
    constructor(private readonly callback: ResizeObserverCallback) { ObservedResize.instances.push(this); }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {
      ObservedResize.instances = ObservedResize.instances.filter((instance) => instance !== this);
    }
    static report(): void {
      act(() => { for (const instance of ObservedResize.instances) instance.callback([], instance); });
    }
  }

  const layout = { scrollHeight: 400, clientHeight: 300 };
  let scrollHeightReads: number;

  beforeEach(() => {
    ObservedResize.instances = [];
    layout.scrollHeight = 400;
    layout.clientHeight = 300;
    scrollHeightReads = 0;
    vi.stubGlobal("ResizeObserver", ObservedResize);
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
      scrollHeightReads += 1;
      return layout.scrollHeight;
    });
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => layout.clientHeight);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const card = () => <OverviewCard subject={subject} scope={scope} presentation="docked" entries={[entry("lane-row", "lane", true)]} />;
  const fade = () => document.querySelector('[data-slot="overview-card-fade"]');

  it("reads layout only when the observer reports, then follows the overflow and scrolling", () => {
    render(card());
    expect(scrollHeightReads).toBe(0);

    ObservedResize.report();
    expect(fade()).not.toBeNull();

    layout.scrollHeight = 301;
    ObservedResize.report();
    expect(fade()).toBeNull();
    layout.scrollHeight = 302;
    ObservedResize.report();
    expect(fade()).not.toBeNull();

    const scroller = screen.getByTestId("thread-overview-card").querySelector(".overflow-y-auto");
    if (!(scroller instanceof HTMLElement)) throw new Error("missing scroller");
    scroller.scrollTop = 100;
    fireEvent.scroll(scroller);
    expect(fade()).toBeNull();
  });

  it("measures once after mount when the browser has no ResizeObserver", () => {
    vi.stubGlobal("ResizeObserver", undefined);
    render(card());
    expect(fade()).not.toBeNull();
  });
});
