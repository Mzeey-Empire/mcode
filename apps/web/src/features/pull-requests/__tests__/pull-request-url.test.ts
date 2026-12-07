import { describe, expect, it } from "vitest";
import { pullRequestOfUrl, splitPullRequestUrls } from "../pull-request-url";

describe("pullRequestOfUrl", () => {
  it.each([
    "https://github.com/acme/app/pull/12",
    "https://github.com/acme/app/pull/12/files",
    "https://github.com/acme/app/pull/12?diff=split",
    "https://github.com/acme/app/pull/12#issuecomment-1",
  ])("reads %s", (url) => {
    expect(pullRequestOfUrl(url)).toEqual({ repository: "acme/app", number: 12 });
  });

  it.each([
    "https://github.com/acme/app/issues/12",
    "https://github.com/acme/app/pull/12abc",
    "https://github.com/acme/app/pull/0",
    "http://github.com/acme/app/pull/12",
    "https://github.com.evil.test/acme/app/pull/12",
    "https://example.com/acme/app/pull/12",
  ])("leaves %s as an ordinary link", (url) => {
    expect(pullRequestOfUrl(url)).toBeNull();
  });
});

describe("splitPullRequestUrls", () => {
  it("finds an address inside a sentence and leaves the closing punctuation as text", () => {
    expect(splitPullRequestUrls("Look at https://github.com/acme/app/pull/12/files, then (https://github.com/acme/app/pull/13).")).toEqual([
      { text: "Look at " },
      { url: "https://github.com/acme/app/pull/12/files" },
      { text: ", then (" },
      { url: "https://github.com/acme/app/pull/13" },
      { text: ")." },
    ]);
  });

  it("returns text with no address as one run and ignores other addresses", () => {
    expect(splitPullRequestUrls("see #12 and https://github.com/acme/app/issues/12")).toEqual([
      { text: "see #12 and https://github.com/acme/app/issues/12" },
    ]);
  });
});
