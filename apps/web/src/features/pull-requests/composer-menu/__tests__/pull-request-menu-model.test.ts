import type { PullRequestTarget } from "@mcode/contracts/github";
import { createMockThreadPullRequest } from "@mcode/contracts/testing";
import { describe, expect, it } from "vitest";
import {
  linkedMenuItems,
  PULL_REQUEST_MENU_MAX_ROWS,
  pullRequestMenuRows,
  pullRequestMenuView,
  readPullRequestMenuTrigger,
} from "../pull-request-menu-model";

function target(number: number, title: string, state: PullRequestTarget["state"] = "open"): PullRequestTarget {
  return { number, title, headRefName: `branch-${number}`, author: "octo", isCrossRepository: false, url: `https://github.com/acme/app/pull/${number}`, state };
}

const LINKS = [
  createMockThreadPullRequest({ number: 412, repository: "acme/app", title: "Link pull requests to threads", state: "open" }),
  createMockThreadPullRequest({ number: 398, repository: "Acme/App", title: "Move links into their own table", state: "merged" }),
  createMockThreadPullRequest({ number: 88, repository: "acme/infra", title: "Raise the search rate limit", state: "open" }),
];

function view(query: string, search: Parameters<typeof pullRequestMenuView>[0]["search"], repository: string | null = "acme/app") {
  return pullRequestMenuView({ repository, links: LINKS, query, search });
}

describe("readPullRequestMenuTrigger", () => {
  it.each([
    ["#", ""],
    ["Stack this on #", ""],
    ["Stack this on #41", "41"],
    ["see\n#fix-menu", "fix-menu"],
    ["#link threads", "link threads"],
    ["Stack this on #41 ", "41 "],
  ])("opens on %j with the query %j", (text, query) => {
    expect(readPullRequestMenuTrigger("node", text)?.query).toBe(query);
  });

  it("records where the # sits so a pick replaces only the typed word", () => {
    expect(readPullRequestMenuTrigger("node", "Stack this on #41")).toEqual({ nodeKey: "node", start: 14, query: "41" });
  });

  it.each([
    "issue#12",
    "https://example.com/page#top",
    "100%#",
    "Stack this on # ",
    "see #12 and # more",
    "#link\nthreads",
  ])("stays closed on %j", (text) => {
    expect(readPullRequestMenuTrigger("node", text)).toBeNull();
  });
});

describe("pullRequestMenuView", () => {
  it("lists only this repository's links first, in the thread's order", () => {
    const result = view("", { kind: "ready", targets: [] });
    expect(result.kind === "list" && result.linked.map((item) => item.number)).toEqual([412, 398]);
  });

  it("matches digits against the start of a linked number and words against its title", () => {
    const byDigits = view("39", { kind: "ready", targets: [] });
    const byWord = view("TABLE", { kind: "ready", targets: [] });
    expect(byDigits.kind === "list" && byDigits.linked.map((item) => item.number)).toEqual([398]);
    expect(byWord.kind === "list" && byWord.linked.map((item) => item.number)).toEqual([398]);
  });

  it("lists the links whose titles match best first, whatever their spelling", () => {
    const links = [
      createMockThreadPullRequest({ number: 1, repository: "acme/app", title: "Rework the shutdown sequence for model discovery" }),
      createMockThreadPullRequest({ number: 2, repository: "acme/app", title: "Complete shutdown" }),
      createMockThreadPullRequest({ number: 3, repository: "acme/app", title: "Shut down quietly" }),
      createMockThreadPullRequest({ number: 4, repository: "acme/app", title: "Raise the search rate limit" }),
    ];
    const numbers = (query: string) => linkedMenuItems(links, "acme/app", query).map((item) => item.number);
    // Shorter titles win among whole-word matches, and "Shut down" counts as the words "shutdown".
    expect(numbers("shutdown")).toEqual([2, 3, 1]);
    expect(numbers("ShutDown")).toEqual([2, 3, 1]);
    // A misspelt word still finds the titles that have it, a whole word before the start of the title.
    expect(numbers("shutdwon")).toEqual([2, 1, 3]);
    expect(numbers("zzqx")).toEqual([]);
    expect(numbers("")).toEqual([1, 2, 3, 4]);
  });

  it("finds a title by several words in any order, and needs every word", () => {
    const links = [
      createMockThreadPullRequest({ number: 1, repository: "acme/app", title: "Shut down the discovery menu on exit" }),
      createMockThreadPullRequest({ number: 2, repository: "acme/app", title: "Replay recorded traffic" }),
    ];
    const numbers = (query: string) => linkedMenuItems(links, "acme/app", query).map((item) => item.number);
    expect(numbers("discovery shutdown")).toEqual([1]);
    expect(numbers("shutdown discovery")).toEqual([1]);
    expect(numbers("traffic recorded replay")).toEqual([2]);
    expect(numbers("discovery replay")).toEqual([]);
    expect(numbers("replay recorded trafic")).toEqual([2]);
  });

  it("puts repository results after the links, open first, and drops a pull request the thread already links", () => {
    const result = view("", {
      kind: "ready",
      targets: [target(401, "Old closed", "closed"), target(412, "Link pull requests to threads"), target(415, "Draft one", "draft"), target(417, "Fresh open"), target(376, "Merged one", "merged")],
    });
    expect(result.kind === "list" && result.repository.map((item) => item.number)).toEqual([417, 415, 376, 401]);
  });

  it("finds an exact number in any state and ignores titles that only mention it", () => {
    const result = view("41", {
      kind: "ready",
      targets: [target(100, "Mentions 41 in passing"), target(41, "Retry a flaky git fetch on startup", "merged")],
    });
    expect(result.kind === "list" && result.repository).toEqual([
      { number: 41, state: "merged", title: "Retry a flaky git fetch on startup", url: "https://github.com/acme/app/pull/41" },
    ]);
  });

  it("builds each pick's address from the repository the link or result names", () => {
    const result = view("", { kind: "ready", targets: [target(417, "Fresh open")] });
    expect(result.kind === "list" && [...result.linked, ...result.repository].map((item) => item.url)).toEqual([
      "https://github.com/acme/app/pull/412",
      "https://github.com/Acme/App/pull/398",
      "https://github.com/acme/app/pull/417",
    ]);
  });

  it("keeps the links and adds one row while the search runs or after it failed", () => {
    for (const kind of ["loading", "failed"] as const) {
      const result = view("", { kind });
      expect(result).toMatchObject({ kind: "list", tail: kind });
      expect(result.kind === "list" && result.linked).toHaveLength(2);
      expect(result.kind === "list" && result.repository).toEqual([]);
    }
  });

  it("says nothing matched only when neither the links nor the search found a row", () => {
    expect(view("zzz", { kind: "ready", targets: [] })).toMatchObject({ tail: "no-match" });
    expect(view("zzz", { kind: "loading" })).toMatchObject({ tail: "loading" });
    expect(view("tab", { kind: "ready", targets: [] })).toMatchObject({ tail: "none" });
  });

  it("caps the rows of both groups together", () => {
    const many = Array.from({ length: 20 }, (_, index) => target(500 + index, `Open ${index}`));
    const result = view("", { kind: "ready", targets: many });
    expect(pullRequestMenuRows(result)).toHaveLength(PULL_REQUEST_MENU_MAX_ROWS);
    expect(pullRequestMenuRows(result).slice(0, 2).map((item) => item.number)).toEqual([412, 398]);
  });

  it("shows a link whose state is not read yet with no state", () => {
    const unresolved = pullRequestMenuView({
      repository: "acme/app",
      links: [createMockThreadPullRequest({ number: 9, repository: "acme/app", title: null, state: "unresolved" })],
      query: "",
      search: { kind: "ready", targets: [] },
    });
    expect(unresolved.kind === "list" && unresolved.linked[0]).toMatchObject({ number: 9, state: null, title: null });
  });

  it("offers no list for a folder that is not on GitHub", () => {
    expect(view("", { kind: "ready", targets: [] }, null)).toEqual({ kind: "no-repository" });
  });
});
