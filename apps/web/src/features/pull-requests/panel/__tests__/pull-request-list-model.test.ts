import { createMockChecksStatus, createMockThreadPullRequest } from "@mcode/contracts/testing";
import { describe, expect, it } from "vitest";
import { orderPullRequestList, pullRequestTabLabel, rowBaseBranch } from "../pull-request-list-model";
import { linkTabEntryId, parsePullRequestTabEntryId, pullRequestTabEntryId, threadOwnRepository } from "../pull-request-tab-id";

const link = (number: number, state: "open" | "draft" | "merged" | "closed" = "open") =>
  createMockThreadPullRequest({ number, state });

describe("orderPullRequestList", () => {
  it("puts failing checks first, then running checks, then the rest by the shared rank", () => {
    const ordered = orderPullRequestList([
      { link: link(1), checks: createMockChecksStatus({ passing: 3 }) },
      { link: link(2), checks: createMockChecksStatus({ running: 1 }) },
      { link: link(3, "merged"), checks: null },
      { link: link(4), checks: createMockChecksStatus({ failing: 1, passing: 2 }) },
      { link: link(5, "draft"), checks: null },
    ]);

    expect(ordered.map((entry) => entry.link.number)).toEqual([4, 2, 1, 5, 3]);
  });

  it("never lets a merged or closed pull request lead on checks that can no longer change anything", () => {
    const ordered = orderPullRequestList([
      { link: link(7), checks: createMockChecksStatus({ passing: 1 }) },
      { link: link(8, "merged"), checks: createMockChecksStatus({ failing: 2 }) },
      { link: link(9, "closed"), checks: createMockChecksStatus({ running: 1 }) },
    ]);

    expect(ordered.map((entry) => entry.link.number)).toEqual([7, 8, 9]);
  });

  it("closes the list with a link made by number alone, even below merged and closed ones", () => {
    const ordered = orderPullRequestList([
      { link: createMockThreadPullRequest({ number: 57, state: "unresolved", repository: null }), checks: null },
      { link: link(8, "merged"), checks: null },
      { link: link(9, "closed"), checks: null },
    ]);

    expect(ordered.map((entry) => entry.link.number)).toEqual([8, 9, 57]);
  });

  it("keeps the newest pull request first among equals and leaves its input alone", () => {
    const input = [
      { link: link(10), checks: null },
      { link: link(12), checks: null },
      { link: link(11), checks: null },
    ];

    expect(orderPullRequestList(input).map((entry) => entry.link.number)).toEqual([12, 11, 10]);
    expect(input.map((entry) => entry.link.number)).toEqual([10, 12, 11]);
  });
});

describe("rowBaseBranch", () => {
  it("omits the base the thread started from and names any other", () => {
    expect(rowBaseBranch({ baseBranch: "main" }, "main")).toBeNull();
    expect(rowBaseBranch({ baseBranch: null }, "main")).toBeNull();
    expect(rowBaseBranch({ baseBranch: "release/2.0" }, "main")).toBe("release/2.0");
  });
});

describe("pullRequestTabLabel", () => {
  it("leaves the repository off for the thread's own and names every other", () => {
    expect(pullRequestTabLabel({ repository: "Acme/App", number: 12, title: "Fix it", ownRepository: "acme/app" })).toBe("#12 Fix it");
    expect(pullRequestTabLabel({ repository: "other/lib", number: 3, title: null, ownRepository: "acme/app" })).toBe("other/lib#3");
  });
});

describe("pull request tab ids", () => {
  it("gives every spelling of one pull request the same id, and reads it back", () => {
    expect(pullRequestTabEntryId("Acme/App", 12)).toBe("acme/app#12");
    expect(parsePullRequestTabEntryId("acme/app#12")).toEqual({ owner: "acme", repository: "app", number: 12 });
  });

  it.each(["acme#12", "acme/app#0", "acme/app#x", "acme/app/extra#1", ""])("rejects the malformed id %j", (id) => {
    expect(parsePullRequestTabEntryId(id)).toBeNull();
  });

  it("opens nothing for a link made by number alone", () => {
    expect(linkTabEntryId({ repository: null, number: 5 })).toBeNull();
    expect(linkTabEntryId({ repository: "  ", number: 5 })).toBeNull();
    expect(linkTabEntryId({ repository: "Acme/App", number: 5 })).toBe("acme/app#5");
  });

  it("takes the thread's own repository from the first link that names one", () => {
    expect(threadOwnRepository([{ repository: null }, { repository: "Acme/App" }])).toBe("acme/app");
    expect(threadOwnRepository([{ repository: null }])).toBeNull();
  });
});
