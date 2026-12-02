import type { PullRequestTarget } from "@mcode/contracts/github";
import { createMockThreadPullRequest } from "@mcode/contracts/testing";
import { describe, expect, it } from "vitest";
import {
  isOtherRepository,
  orderSuggestions,
  parseLinkQuery,
  searchTextFor,
  suggestionBlock,
  suggestionLinkUrl,
} from "../pull-request-link-query";

function target(number: number, state: PullRequestTarget["state"], url = `https://github.com/acme/app/pull/${number}`): PullRequestTarget {
  return { number, title: `PR ${number}`, headRefName: `b-${number}`, author: null, isCrossRepository: false, url, state };
}

describe("parseLinkQuery", () => {
  it.each([
    ["", { kind: "all" }],
    ["   ", { kind: "all" }],
    ["#412", { kind: "number", number: 412 }],
    [" 412 ", { kind: "number", number: 412 }],
    ["412abc", { kind: "text", text: "412abc" }],
    ["cache", { kind: "text", text: "cache" }],
    ["https://github.com/Acme/App/pull/412/files", { kind: "url", repository: "Acme/App", number: 412 }],
  ])("reads %j", (raw, expected) => {
    expect(parseLinkQuery(raw)).toEqual(expected);
  });

  it("searches a pasted address by its number, because the suggestions come from the workspace repository", () => {
    expect(searchTextFor(parseLinkQuery("https://github.com/acme/app/pull/9"))).toBe("9");
  });
});

describe("isOtherRepository", () => {
  const query = parseLinkQuery("https://github.com/Other/Lib/pull/9");

  it("compares repositories without case", () => {
    expect(isOtherRepository(query, "other/lib")).toBe(false);
    expect(isOtherRepository(query, "acme/app")).toBe(true);
  });

  it("does not claim another repository while the thread's own is unknown", () => {
    expect(isOtherRepository(query, null)).toBe(false);
  });
});

describe("suggestionBlock", () => {
  const links = [
    createMockThreadPullRequest({ number: 1, repository: "Acme/App" }),
    createMockThreadPullRequest({ number: 2, repository: null }),
    createMockThreadPullRequest({ number: 3, repository: "acme/other" }),
  ];

  it("marks a pull request the thread holds, whatever the repository's capitals", () => {
    expect(suggestionBlock(target(1, "open"), links)).toBe("linked");
  });

  it("marks a number held without a repository, which is never matched by guessing", () => {
    expect(suggestionBlock(target(2, "open"), links)).toBe("number-only");
  });

  it("leaves a number another repository holds to the server's numberTaken", () => {
    expect(suggestionBlock(target(3, "open"), links)).toBeNull();
    expect(suggestionBlock(target(4, "open"), links)).toBeNull();
  });
});

describe("orderSuggestions", () => {
  it("puts open before draft before merged before closed, keeps GitHub's order within a state, and stops at five", () => {
    const ordered = orderSuggestions([
      target(1, "closed"),
      target(2, "merged"),
      target(3, "open"),
      target(4, "draft"),
      target(5, "open"),
      target(6, "closed"),
      target(7, "open"),
    ]);

    expect(ordered.map((item) => item.number)).toEqual([3, 5, 7, 4, 2]);
  });
});

describe("suggestionLinkUrl", () => {
  it("builds the address from the repository in the pull request's own URL", () => {
    expect(suggestionLinkUrl(target(9, "open"))).toBe("https://github.com/acme/app/pull/9");
  });

  it("offers nothing to link for a URL that is not a GitHub pull request", () => {
    expect(suggestionLinkUrl(target(9, "open", "https://example.com/pulls/9"))).toBeNull();
  });
});
