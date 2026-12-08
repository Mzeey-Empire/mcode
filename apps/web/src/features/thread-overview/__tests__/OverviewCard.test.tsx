import { render, screen } from "@testing-library/react";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
