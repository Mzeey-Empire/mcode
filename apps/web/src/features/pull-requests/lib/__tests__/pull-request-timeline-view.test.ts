import type { PullRequestActor, PullRequestTimelineItem } from "@mcode/contracts/pull-requests";
import { describe, expect, it } from "vitest";
import {
  buildTimelineRows,
  formatMinimizedReason,
  githubCompareUrl,
  sortTimelineItems,
} from "../pull-request-timeline-view";

function actor(login: string): PullRequestActor {
  return { providerNodeId: `U_${login}`, login, avatarUrl: null, profileUrl: null };
}

const OID_A = "a".repeat(40);
const OID_B = "b".repeat(40);

function base(id: string, at: string, who: string | null = "ada") {
  return { providerNodeId: id, occurredAt: at, actor: who ? actor(who) : null, url: null };
}

function commit(id: string, at: string, who = "ada"): PullRequestTimelineItem {
  return { ...base(id, at, who), kind: "commit", oid: OID_A, messageHeadline: id };
}

function label(id: string, at: string): PullRequestTimelineItem {
  return { ...base(id, at), kind: "labeled", label: "ui" };
}

function comment(
  id: string,
  at: string,
  extra: { body?: string; isMinimized?: boolean; minimizedReason?: string | null } = {},
): PullRequestTimelineItem {
  return { ...base(id, at), kind: "issue_comment", body: "text", updatedAt: at, ...extra };
}

function opened(at: string): PullRequestTimelineItem {
  return { ...base("OPENED", at), kind: "opened" };
}

describe("buildTimelineRows", () => {
  it("lists events oldest first and keeps the opening row first even when a commit predates it", () => {
    const rows = buildTimelineRows([
      comment("C2", "2026-07-11T12:00:00.000Z"),
      commit("K1", "2026-07-10T08:00:00.000Z"),
      opened("2026-07-11T09:00:00.000Z"),
    ]);

    expect(rows.map((row) => row.id)).toEqual(["OPENED", "K1", "C2"]);
  });

  it("orders events of the same instant by provider ID, so two reads agree", () => {
    const at = "2026-07-11T12:00:00.000Z";
    expect(sortTimelineItems([comment("b", at), comment("a", at)]).map((item) => item.providerNodeId)).toEqual([
      "a",
      "b",
    ]);
  });

  it("shows a repeated event once, with its latest content", () => {
    const rows = buildTimelineRows([
      comment("C1", "2026-07-11T12:00:00.000Z", { body: "old" }),
      comment("C1", "2026-07-11T12:00:00.000Z", { body: "new" }),
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ item: { body: "new" } });
  });

  it("groups consecutive commits by one author into one push timed at the last commit", () => {
    const rows = buildTimelineRows([
      commit("K1", "2026-07-11T10:00:00.000Z"),
      commit("K2", "2026-07-11T10:05:00.000Z"),
      commit("K3", "2026-07-11T10:07:00.000Z", "grace"),
    ]);

    expect(rows).toMatchObject([
      { kind: "push", id: "K1", at: "2026-07-11T10:05:00.000Z", commits: [{ providerNodeId: "K1" }, { providerNodeId: "K2" }] },
      { kind: "push", id: "K3", commits: [{ providerNodeId: "K3" }] },
    ]);
  });

  it("splits a push where a force-push or comment sits between commits", () => {
    const rows = buildTimelineRows([
      commit("K1", "2026-07-11T10:00:00.000Z"),
      comment("C1", "2026-07-11T10:30:00.000Z"),
      commit("K2", "2026-07-11T11:00:00.000Z"),
    ]);

    expect(rows.map((row) => row.kind)).toEqual(["push", "item", "push"]);
  });

  it("folds two or more consecutive minor events into one counted row", () => {
    const rows = buildTimelineRows([
      label("L1", "2026-07-11T10:00:00.000Z"),
      {
        ...base("RR1", "2026-07-11T10:01:00.000Z"),
        kind: "review_requested",
        reviewer: { kind: "user", actor: actor("grace") },
      },
      { ...base("RN1", "2026-07-11T10:02:00.000Z"), kind: "renamed", previousTitle: "a", currentTitle: "b" },
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "minor", id: "L1", events: [{ kind: "labeled" }, { kind: "review_requested" }, { kind: "renamed" }] });
  });

  it("leaves a lone minor event as a plain row and does not fold across another event", () => {
    const rows = buildTimelineRows([
      label("L1", "2026-07-11T10:00:00.000Z"),
      comment("C1", "2026-07-11T10:30:00.000Z"),
      label("L2", "2026-07-11T11:00:00.000Z"),
    ]);

    expect(rows.map((row) => row.kind)).toEqual(["item", "item", "item"]);
  });

  it("marks a GitHub-minimized comment hidden with the reason in words, and never hides a visible one", () => {
    const rows = buildTimelineRows([
      comment("HIDDEN", "2026-07-11T10:00:00.000Z", { isMinimized: true, minimizedReason: "OFF_TOPIC" }),
      comment("SHOWN", "2026-07-11T11:00:00.000Z", { isMinimized: false, minimizedReason: null }),
      comment("LEGACY", "2026-07-11T12:00:00.000Z"),
    ]);

    expect(rows.map((row) => (row.kind === "item" ? row.hidden : "n/a"))).toEqual([
      { who: "ada", reason: "off-topic" },
      null,
      null,
    ]);
  });

  it("reads a line-comment thread as hidden when its first comment is hidden", () => {
    const thread: PullRequestTimelineItem = {
      ...base("T1", "2026-07-11T10:00:00.000Z"),
      kind: "review_thread",
      path: "src/a.ts",
      line: 4,
      startLine: null,
      side: "right",
      isResolved: false,
      isOutdated: false,
      totalCount: 1,
      comments: [
        {
          providerNodeId: "RC1",
          author: actor("grace"),
          body: "secret",
          createdAt: "2026-07-11T10:00:00.000Z",
          updatedAt: "2026-07-11T10:00:00.000Z",
          url: null,
          isMinimized: true,
          minimizedReason: "SPAM",
        },
      ],
    };

    const [row] = buildTimelineRows([thread]);

    expect(row).toMatchObject({ kind: "item", hidden: { who: "grace", reason: "spam" } });
  });
});

describe("formatMinimizedReason", () => {
  it("reads GitHub's reason as words and treats an empty reason as none", () => {
    expect(formatMinimizedReason("OUTDATED")).toBe("outdated");
    expect(formatMinimizedReason("OFF_TOPIC")).toBe("off-topic");
    expect(formatMinimizedReason("  ")).toBeNull();
    expect(formatMinimizedReason(null)).toBeNull();
  });
});

describe("githubCompareUrl", () => {
  it("opens the comparison between the old and new head", () => {
    expect(githubCompareUrl({ owner: "acme", name: "app" }, OID_A, OID_B)).toBe(
      `https://github.com/acme/app/compare/${OID_A}...${OID_B}`,
    );
  });

  it("has no link when either commit is unknown", () => {
    expect(githubCompareUrl({ owner: "acme", name: "app" }, null, OID_B)).toBeNull();
    expect(githubCompareUrl({ owner: "acme", name: "app" }, OID_A, null)).toBeNull();
  });

  it("cannot add path segments through the repository name", () => {
    expect(githubCompareUrl({ owner: "acme", name: "app/../../x" }, OID_A, OID_B)).toBe(
      `https://github.com/acme/app%2F..%2F..%2Fx/compare/${OID_A}...${OID_B}`,
    );
  });
});
