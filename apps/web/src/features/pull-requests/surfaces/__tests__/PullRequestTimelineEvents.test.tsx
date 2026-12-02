import type { PullRequestActor, PullRequestTimelineItem } from "@mcode/contracts/pull-requests";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PullRequestTimeline, type PullRequestTimelineProps } from "../PullRequestTimeline";

// The real scroll area measures itself after mount, which lands outside act() and is not what these tests cover.
vi.mock("@/components/ui/scroll-area", () => ({
  ScrollArea: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

const NOW = Date.parse("2026-07-20T12:00:00.000Z");
const OID_OLD = "7f21c0b" + "0".repeat(33);
const OID_NEW = "e51a9c4" + "0".repeat(33);
const REPOSITORY = { owner: "acme", name: "app" };

function actor(login: string): PullRequestActor {
  return { providerNodeId: `U_${login}`, login, avatarUrl: null, profileUrl: null };
}

function hoursAgo(hours: number): string {
  return new Date(NOW - hours * 3_600_000).toISOString();
}

function base(id: string, at: string, who = "ada") {
  return { providerNodeId: id, occurredAt: at, actor: actor(who), url: null };
}

function renderTimeline(items: PullRequestTimelineItem[], props: Partial<PullRequestTimelineProps> = {}) {
  return render(<PullRequestTimeline items={items} repository={REPOSITORY} {...props} />);
}

function rowText(id: string): string {
  const row = document.querySelector(`[data-provider-node-id="${id}"]`);
  return row?.textContent ?? "";
}

describe("PullRequestTimeline events", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads a mixed history oldest first with each event attributed to its author", () => {
    renderTimeline([
      { ...base("MERGED", hoursAgo(1), "cj"), kind: "merged", commitOid: null, refName: "main" },
      { ...base("OPENED", hoursAgo(100)), kind: "opened" },
      { ...base("REVIEW", hoursAgo(30), "grace"), kind: "review", state: "approved", body: "", commitOid: null },
      { ...base("K1", hoursAgo(90)), kind: "commit", oid: OID_OLD, messageHeadline: "one" },
      { ...base("K2", hoursAgo(89)), kind: "commit", oid: OID_NEW, messageHeadline: "two" },
    ]);

    const rows = within(screen.getByRole("list", { name: "Pull request timeline" })).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("ada opened this pull request"),
      expect.stringContaining("ada pushed 2 commits"),
      expect.stringContaining("grace approved"),
      expect.stringContaining("cj merged into main"),
    ]);
  });

  describe("force-push", () => {
    const forcePush = (beforeOid: string | null, afterOid: string | null): PullRequestTimelineItem => ({
      ...base("FP", hoursAgo(5), "cj"),
      kind: "force_push",
      beforeOid,
      afterOid,
    });

    it("names the old and new head and opens GitHub's comparison of them", () => {
      renderTimeline([forcePush(OID_OLD, OID_NEW)]);

      expect(rowText("FP")).toContain("force-pushed from 7f21c0b to e51a9c4");
      expect(screen.getByRole("link", { name: "Compare on GitHub" })).toHaveAttribute(
        "href",
        `https://github.com/acme/app/compare/${OID_OLD}...${OID_NEW}`,
      );
    });

    it.each([
      ["before", null, OID_NEW],
      ["after", OID_OLD, null],
    ])("reads force-pushed with no hashes and no Compare when the %s commit is missing", (_name, before, after) => {
      renderTimeline([forcePush(before, after)]);

      expect(rowText("FP")).toContain("cj force-pushed");
      expect(rowText("FP")).not.toMatch(/from|[0-9a-f]{7}/);
      expect(screen.queryByRole("link", { name: "Compare on GitHub" })).not.toBeInTheDocument();
    });
  });

  it("shows a general comment in full under its own attributed row", () => {
    renderTimeline([
      {
        ...base("IC", hoursAgo(3), "grace"),
        kind: "issue_comment",
        body: "Please **rebase** first",
        bodyHtml: "<p>Please <strong>rebase</strong> first</p>",
        updatedAt: hoursAgo(3),
      },
    ]);

    const row = document.querySelector('[data-provider-node-id="IC"]');
    expect(row).not.toBeNull();
    expect(within(row as HTMLElement).getByText("grace")).toBeVisible();
    expect(within(row as HTMLElement).getByText("rebase")).toBeVisible();
  });

  describe("line comment", () => {
    const thread: PullRequestTimelineItem = {
      ...base("THREAD", hoursAgo(4), "grace"),
      kind: "review_thread",
      path: "apps/web/src/Panel.tsx",
      line: 12,
      startLine: null,
      side: "right",
      isResolved: false,
      isOutdated: false,
      totalCount: 1,
      comments: [
        {
          providerNodeId: "RC1",
          author: actor("grace"),
          body: "Rename this",
          createdAt: hoursAgo(4),
          updatedAt: hoursAgo(4),
          url: null,
        },
      ],
    };

    it("is one attributed row whose file opens the thread in Code, and shows no comment text", async () => {
      const onShowInCode = vi.fn();
      renderTimeline([thread], { onShowInCode });

      expect(rowText("THREAD")).toContain("grace commented on Panel.tsx");
      expect(screen.queryByText("Rename this")).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "Open apps/web/src/Panel.tsx in Code" }));

      expect(onShowInCode).toHaveBeenCalledExactlyOnceWith({ path: "apps/web/src/Panel.tsx", threadId: "THREAD" });
    });

    it("has no file button when nothing can open Code", () => {
      renderTimeline([thread]);

      expect(screen.queryByRole("button", { name: /in Code/ })).not.toBeInTheDocument();
      expect(rowText("THREAD")).toContain("Panel.tsx");
    });
  });

  describe("minor events", () => {
    const events: PullRequestTimelineItem[] = [
      { ...base("L1", hoursAgo(50)), kind: "labeled", label: "ui" },
      {
        ...base("RR1", hoursAgo(49)),
        kind: "review_requested",
        reviewer: { kind: "user", actor: actor("grace") },
      },
      { ...base("RN1", hoursAgo(48)), kind: "renamed", previousTitle: "Draft", currentTitle: "Search index" },
    ];

    it("shows one counted row, hides the review requests, and expands to every event", async () => {
      renderTimeline(events);

      const fold = screen.getByRole("button", { name: "3 minor events" });
      expect(fold).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByText(/requested review/)).not.toBeInTheDocument();

      await userEvent.click(fold);

      expect(fold).toHaveAttribute("aria-expanded", "true");
      const list = screen.getByRole("list", { name: "Minor events" });
      expect(within(list).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
        expect.stringContaining("ada added the ui label"),
        expect.stringContaining("ada requested review from grace"),
        expect.stringContaining("ada changed the title from Draft to Search index"),
      ]);
    });

    it("keeps the group open when an older page adds an event to it", async () => {
      const view = renderTimeline(events);
      await userEvent.click(screen.getByRole("button", { name: "3 minor events" }));

      view.rerender(
        <PullRequestTimeline
          items={[{ ...base("L0", hoursAgo(60)), kind: "unlabeled", label: "wip" }, ...events]}
          repository={REPOSITORY}
        />,
      );

      expect(screen.getByRole("button", { name: "4 minor events" })).toHaveAttribute("aria-expanded", "true");
    });
  });

  describe("minimized comment", () => {
    const hidden: PullRequestTimelineItem = {
      ...base("HIDDEN", hoursAgo(6), "github-actions"),
      kind: "issue_comment",
      body: "Bundle size grew by 4.1 kB",
      updatedAt: hoursAgo(6),
      isMinimized: true,
      minimizedReason: "OUTDATED",
    };

    it("folds to who and GitHub's reason without putting the content on the page", () => {
      renderTimeline([hidden]);

      expect(rowText("HIDDEN")).toContain("github-actions’s comment was hidden as outdated");
      expect(screen.queryByText(/Bundle size grew/)).not.toBeInTheDocument();
    });

    it("reveals the content when opened, including a comment that arrived on a later page", async () => {
      const first: PullRequestTimelineItem = { ...base("OPENED", hoursAgo(100)), kind: "opened" };
      const view = renderTimeline([first]);
      view.rerender(<PullRequestTimeline items={[first, hidden]} repository={REPOSITORY} />);

      await userEvent.click(screen.getByRole("button", { name: /comment was hidden as outdated/ }));

      expect(await screen.findByText("Bundle size grew by 4.1 kB", {}, { timeout: 12_000 })).toBeVisible();
    }, 15_000);

    it("folds a line comment whose first comment is hidden, and opens its file row on expand", async () => {
      renderTimeline([
        {
          ...base("THREAD", hoursAgo(4), "grace"),
          kind: "review_thread",
          path: "src/a.ts",
          line: 3,
          startLine: null,
          side: "right",
          isResolved: false,
          isOutdated: false,
          totalCount: 1,
          comments: [
            {
              providerNodeId: "RC1",
              author: actor("grace"),
              body: "spam",
              createdAt: hoursAgo(4),
              updatedAt: hoursAgo(4),
              url: null,
              isMinimized: true,
              minimizedReason: "SPAM",
            },
          ],
        },
      ]);

      expect(rowText("THREAD")).toContain("grace’s comment was hidden as spam");
      expect(screen.queryByText("a.ts")).not.toBeInTheDocument();

      await userEvent.click(screen.getByRole("button", { name: /comment was hidden/ }));

      expect(screen.getByText("a.ts")).toBeVisible();
    });
  });

  describe("ages", () => {
    it("reads a review and a comment of the same age in the same day units, never as 24h", () => {
      const at = hoursAgo(26);
      renderTimeline([
        { ...base("REVIEW", at, "grace"), kind: "review", state: "approved", body: "", commitOid: null },
        { ...base("IC", at), kind: "issue_comment", body: "ok", updatedAt: at },
        { ...base("FAIL", hoursAgo(24)), kind: "checks", commitOid: OID_OLD, outcome: "failed", count: 1, name: "build" },
      ]);

      expect(rowText("REVIEW")).toMatch(/1d ago$/);
      expect(rowText("IC")).toContain("1d ago");
      expect(rowText("FAIL")).toMatch(/1d ago$/);
      expect(document.body.textContent).not.toMatch(/24h/);
    });
  });

  describe("checks and merge", () => {
    it("shows a failure and a start at their own times, with the check's name or a count", () => {
      renderTimeline([
        { ...base("FAIL", hoursAgo(10)), kind: "checks", commitOid: OID_OLD, outcome: "failed", count: 1, name: "build" },
        { ...base("RUN", hoursAgo(2)), kind: "checks", commitOid: OID_NEW, outcome: "started", count: 3, name: null },
      ]);

      expect(rowText("FAIL")).toBe("build failed10h ago");
      expect(rowText("RUN")).toBe("3 checks started2h ago");
    });

    it("keeps an older commit's checks row beside the newer commit's row", () => {
      renderTimeline([
        { ...base("OLD", hoursAgo(10)), kind: "checks", commitOid: OID_OLD, outcome: "failed", count: 2, name: null },
        { ...base("NEW", hoursAgo(2)), kind: "checks", commitOid: OID_NEW, outcome: "failed", count: 1, name: "lint" },
      ]);

      const rows = screen.getAllByRole("listitem");
      expect(rows.map((row) => row.dataset.providerNodeId)).toEqual(["OLD", "NEW"]);
    });
  });

  it("opens an event's age as a link to GitHub only when the link is safe", () => {
    renderTimeline([
      { ...base("SAFE", hoursAgo(3)), kind: "opened", url: "https://github.com/acme/app/pull/1" },
      { ...base("UNSAFE", hoursAgo(2)), kind: "closed", url: "javascript:alert(1)" },
    ]);

    expect(within(screen.getByText("3h ago").closest("li") as HTMLElement).getByRole("link")).toHaveAttribute(
      "href",
      "https://github.com/acme/app/pull/1",
    );
    expect(within(screen.getByText("2h ago").closest("li") as HTMLElement).queryByRole("link")).toBeNull();
  });
});
