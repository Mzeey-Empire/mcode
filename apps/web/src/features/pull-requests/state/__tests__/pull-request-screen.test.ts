import type { PullRequestIdentity, PullRequestSummary } from "@mcode/contracts/pull-requests";
import { beforeEach, describe, expect, it } from "vitest";
import { useUiStore } from "@/stores/uiStore";
import {
  openPullRequestOnScreen,
  resolvePullRequestIdentity,
} from "../pull-request-screen";
import {
  getPullRequestDetailKey,
  usePullRequestDetailStore,
} from "../pullRequestDetailStore";
import { usePullRequestStore } from "../pullRequestStore";
import { createMockPullRequestChecks } from "@mcode/contracts/testing";

function identity(number: number): PullRequestIdentity {
  return {
    provider: "github",
    repositoryNodeId: "R_repo",
    owner: "Mzeey-Empire",
    repository: "mcode",
    number,
  };
}

function listed(number: number): PullRequestSummary {
  return {
    identity: identity(number),
    url: `https://github.com/Mzeey-Empire/mcode/pull/${number}`,
    title: `Pull request ${number}`,
    author: null,
    state: "open",
    readiness: "ready",
    head: { owner: "Mzeey-Empire", repository: "mcode", name: `topic-${number}`, oid: null },
    base: { owner: "Mzeey-Empire", repository: "mcode", name: "main", oid: null },
    baseIsDefault: true,
    relationships: ["authored"],
    checks: createMockPullRequestChecks("passing"),
    commentCount: 0,
    additions: 1,
    deletions: 0,
    updatedAt: "2026-07-11T12:00:00.000Z",
  };
}

function seedInbox(...numbers: number[]): void {
  const keys = numbers.map((number) => getPullRequestDetailKey(identity(number)));
  usePullRequestStore.setState({
    entities: Object.fromEntries(numbers.map((number, index) => [keys[index]!, listed(number)])),
    orderedKeys: keys,
    selectedKey: keys[0] ?? null,
    status: "ready",
  });
}

describe("pull request screen entry", () => {
  beforeEach(() => {
    usePullRequestStore.getState().reset();
    usePullRequestDetailStore.setState({ entries: {}, surfaces: {} });
    useUiStore.setState({ primarySurface: "chat" });
  });

  it("opens a pull request outside every inbox section with no row selected", () => {
    seedInbox(1, 2);

    openPullRequestOnScreen(identity(99));

    expect(useUiStore.getState().primarySurface).toBe("pullRequests");
    expect(usePullRequestDetailStore.getState().surfaces.screen).toBe(
      getPullRequestDetailKey(identity(99)),
    );
    expect(usePullRequestStore.getState().selectedKey).toBeNull();
  });

  it("selects the row when an inbox section lists the pull request", () => {
    seedInbox(1, 2);

    openPullRequestOnScreen(identity(2));

    expect(usePullRequestStore.getState().selectedKey).toBe(
      getPullRequestDetailKey(identity(2)),
    );
  });

  it("opens beside a thread panel without touching the panel's pull request", () => {
    const panelKey = getPullRequestDetailKey(identity(5));
    usePullRequestDetailStore.getState().open("thread:thread-1", identity(5));

    openPullRequestOnScreen(identity(99));

    expect(usePullRequestDetailStore.getState().surfaces).toEqual({
      "thread:thread-1": panelKey,
      screen: getPullRequestDetailKey(identity(99)),
    });
  });

  it("resolves a key from the inbox, then from the detail cache for a pull request outside it", () => {
    seedInbox(1);
    usePullRequestDetailStore.getState().open("screen", identity(99));

    expect(resolvePullRequestIdentity(getPullRequestDetailKey(identity(1)))).toEqual(identity(1));
    expect(resolvePullRequestIdentity(getPullRequestDetailKey(identity(99)))).toEqual(identity(99));
    expect(resolvePullRequestIdentity(getPullRequestDetailKey(identity(7)))).toBeNull();
  });
});
