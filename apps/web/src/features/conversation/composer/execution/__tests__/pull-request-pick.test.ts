import { describe, expect, it } from "vitest";
import {
  githubRepositoryOfWebUrl,
  pullRequestPickProblem,
  repositoryOfPullRequestUrl,
} from "../pull-request-pick";

const pick = { number: 412, repository: "acme/app", rejected: false };

describe("pullRequestPickProblem", () => {
  it("asks for a re-pick when the draft was saved with only a number", () => {
    expect(pullRequestPickProblem({ ...pick, repository: undefined }, "acme/app")).toEqual({
      reason: "missing-repository",
      message: "#412 was saved without its repository. Pick it again.",
    });
  });

  it("flags a pick in another repository once the project's repository is known", () => {
    expect(pullRequestPickProblem(pick, "acme/other")).toEqual({
      reason: "other-repository",
      message: "#412 is in another repository. Pick it again.",
    });
  });

  it("flags a pick the server refused even while the project's repository is unread", () => {
    expect(pullRequestPickProblem({ ...pick, rejected: true }, undefined)?.reason).toBe("other-repository");
  });

  it("leaves the pick to the server when the repository is unread or not on GitHub", () => {
    expect(pullRequestPickProblem(pick, undefined)).toBeNull();
    expect(pullRequestPickProblem(pick, null)).toBeNull();
  });

  it("matches repositories without regard to letter case", () => {
    expect(pullRequestPickProblem({ ...pick, repository: "ACME/App" }, "acme/app")).toBeNull();
  });
});

describe("githubRepositoryOfWebUrl", () => {
  it.each([
    ["https://github.com/Acme/App", "acme/app"],
    ["https://github.com/acme/app/", "acme/app"],
  ])("reads %s", (url, expected) => expect(githubRepositoryOfWebUrl(url)).toBe(expected));

  it.each([null, "", "not a url", "https://gitlab.com/acme/app", "https://github.com/acme", "https://github.com/acme/app/tree/main"])(
    "gives no repository for %s",
    (url) => expect(githubRepositoryOfWebUrl(url)).toBeNull(),
  );
});

describe("repositoryOfPullRequestUrl", () => {
  it("keeps the spelling GitHub uses", () => {
    expect(repositoryOfPullRequestUrl("https://github.com/Acme/App.js/pull/412")).toBe("Acme/App.js");
  });

  it.each(["https://github.com/acme/app/issues/412", "https://example.com/acme/app/pull/1", "https://github.com/acme/app/pull/x"])(
    "gives no repository for %s",
    (url) => expect(repositoryOfPullRequestUrl(url)).toBeNull(),
  );
});
