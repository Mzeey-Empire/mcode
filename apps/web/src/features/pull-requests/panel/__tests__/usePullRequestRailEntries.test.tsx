import { createMockThread, createMockThreadPullRequest } from "@mcode/contracts/testing";
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { pullRequestTabInstance, rightPanelToolInstance } from "@/stores/diffStore";
import { createResolveResult } from "../../__tests__/fixtures";
import { usePullRequestPanelStore } from "../pullRequestPanelStore";
import { usePullRequestRailEntries } from "../usePullRequestRailEntries";

const THREAD_ID = "thread-1";
const TABS = [rightPanelToolInstance("pull-requests"), pullRequestTabInstance("mzeey-empire/mcode#42"), pullRequestTabInstance("other/lib#9")];

describe("usePullRequestRailEntries", () => {
  beforeEach(() => {
    usePullRequestPanelStore.setState({ resolutions: {}, lists: {} });
    useWorkspaceStore.setState({
      threads: [
        createMockThread({
          id: THREAD_ID,
          pull_requests: [createMockThreadPullRequest({ number: 42, repository: "Mzeey-Empire/mcode", title: "From the link", state: "draft" })],
        }),
      ],
    });
  });

  it("reads nothing for a rail without pull request tabs", () => {
    const { result } = renderHook(() => usePullRequestRailEntries(THREAD_ID, [rightPanelToolInstance("pull-requests")]));

    expect(result.current).toBeUndefined();
  });

  it("names a tab from its link, leaves the thread's own repository off, and names any other repository", () => {
    const { result } = renderHook(() => usePullRequestRailEntries(THREAD_ID, TABS));

    expect(result.current?.get("mzeey-empire/mcode#42")).toEqual({ label: "#42 From the link", state: "draft" });
    expect(result.current?.get("other/lib#9")).toEqual({ label: "other/lib#9", state: "unresolved" });
  });

  it("takes the looked-up title and state over the link's once the tab resolves", () => {
    const { result } = renderHook(() => usePullRequestRailEntries(THREAD_ID, TABS));
    const resolved = createResolveResult();
    if (!resolved.ok) throw new Error("fixture must resolve");

    act(() => {
      usePullRequestPanelStore.setState({
        resolutions: {
          "mzeey-empire/mcode#42": {
            status: "resolved",
            known: { identity: resolved.identity, url: resolved.url, title: "Looked up", state: "merged", readiness: "ready", author: null },
          },
        },
      });
    });

    expect(result.current?.get("mzeey-empire/mcode#42")).toEqual({ label: "#42 Looked up", state: "merged" });
  });
});
