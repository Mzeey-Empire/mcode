import {
  createMockChecksStatus,
  createMockLinkChecks,
  createMockThread,
  createMockThreadPullRequest,
} from "@mcode/contracts/testing";
import type { ThreadChecks } from "@mcode/contracts/github";
import { mockTransport } from "@/__tests__/mocks/transport";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useConnectionStore } from "@/stores/connectionStore";
import { act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startThreadChecksSync } from "../thread-checks-sync";

vi.mock("@/transport", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/transport")>(),
  getTransport: () => mockTransport,
}));

const link = (number: number, linkVersion: string | null, state: "open" | "draft" | "merged" = "open") =>
  createMockThreadPullRequest({ number, state, linkVersion });

function threadWith(id: string, links: ReturnType<typeof link>[]) {
  return createMockThread({ id, workspace_id: "ws-1", pull_requests: links });
}

/** Answers `github.checkStatus` with one passing entry per link, read at the generation the link carries now. */
function answerFromStore() {
  vi.mocked(mockTransport.checkStatus).mockImplementation(async (threadId): Promise<ThreadChecks> => {
    const thread = useWorkspaceStore.getState().threads.find((candidate) => candidate.id === threadId);
    const links = (thread?.pull_requests ?? [])
      .filter((pr) => pr.linkVersion != null && (pr.state === "open" || pr.state === "draft"))
      .map((pr) => createMockLinkChecks({
        prNumber: pr.number, linkVersion: pr.linkVersion ?? null, checks: createMockChecksStatus({ passing: pr.number }, 5),
      }));
    return { threadId, links };
  });
}

async function settle() {
  await act(async () => {});
}

let stop: () => void = () => {};

beforeEach(() => {
  vi.mocked(mockTransport.checkStatus).mockReset();
  useWorkspaceStore.setState({ threads: [], linkChecks: {} });
  useConnectionStore.setState({ status: "connecting" });
});

afterEach(() => {
  stop();
});

describe("startThreadChecksSync", () => {
  it("loads every link of a thread in one read, so three linked PRs each have checks after a reload", async () => {
    answerFromStore();
    useWorkspaceStore.setState({ threads: [threadWith("t1", [link(10, "g1"), link(11, "g2"), link(12, "g3", "draft")])] });

    stop = startThreadChecksSync();
    await settle();

    expect(mockTransport.checkStatus).toHaveBeenCalledTimes(1);
    expect(Object.keys(useWorkspaceStore.getState().linkChecks.t1 ?? {})).toEqual(["10", "11", "12"]);
  });

  it("asks nothing for a link without a generation or a merged link", async () => {
    answerFromStore();
    useWorkspaceStore.setState({ threads: [threadWith("t1", [link(10, null), link(11, "g2", "merged")])] });

    stop = startThreadChecksSync();
    await settle();

    expect(mockTransport.checkStatus).not.toHaveBeenCalled();
  });

  it("reads again for every thread on reconnect even when checks are already cached", async () => {
    answerFromStore();
    useWorkspaceStore.setState({ threads: [threadWith("t1", [link(10, "g1")]), threadWith("t2", [link(20, "g2")])] });
    stop = startThreadChecksSync();
    await settle();
    expect(mockTransport.checkStatus).toHaveBeenCalledTimes(2);

    act(() => useConnectionStore.setState({ status: "reconnecting" }));
    act(() => useConnectionStore.setState({ status: "connected" }));
    await settle();

    expect(mockTransport.checkStatus).toHaveBeenCalledTimes(4);
    expect(vi.mocked(mockTransport.checkStatus).mock.calls.slice(2).map(([threadId]) => threadId).sort()).toEqual(["t1", "t2"]);
  });

  it("reads a link that appears after load, once, and again after a repair gives a null-generation link its version", async () => {
    answerFromStore();
    useWorkspaceStore.setState({ threads: [threadWith("t1", [link(10, null)])] });
    stop = startThreadChecksSync();
    await settle();
    expect(mockTransport.checkStatus).not.toHaveBeenCalled();

    act(() => useWorkspaceStore.getState().applyThreadPullRequests("t1", [link(10, "g9")]));
    await settle();

    expect(mockTransport.checkStatus).toHaveBeenCalledTimes(1);
    expect(useWorkspaceStore.getState().linkChecks.t1?.[10]?.linkVersion).toBe("g9");
  });

  it("drops a read that returns for a generation the link no longer has", async () => {
    let release: (result: ThreadChecks) => void = () => {};
    answerFromStore();
    vi.mocked(mockTransport.checkStatus).mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    useWorkspaceStore.setState({ threads: [threadWith("t1", [link(10, "g1")])] });
    stop = startThreadChecksSync();
    await settle();

    // The number is unlinked and linked again while the first read is still out.
    act(() => useWorkspaceStore.getState().applyThreadPullRequests("t1", []));
    act(() => useWorkspaceStore.getState().applyThreadPullRequests("t1", [link(10, "g2")]));
    await act(async () => release({ threadId: "t1", links: [createMockLinkChecks({ prNumber: 10, linkVersion: "g1", checks: createMockChecksStatus({ failing: 4 }, 99) })] }));

    // Only the read made for the new generation paints, though the stale one arrived last and is newer by fetchedAt.
    expect(useWorkspaceStore.getState().linkChecks.t1?.[10]).toMatchObject({ linkVersion: "g2" });
    expect(useWorkspaceStore.getState().linkChecks.t1?.[10]?.checks.aggregate).toBe("passing");
  });

  it("does not retry a failed read until the next reconnect", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(mockTransport.checkStatus).mockRejectedValue(new Error("offline"));
    useWorkspaceStore.setState({ threads: [threadWith("t1", [link(10, "g1")])] });
    stop = startThreadChecksSync();
    await settle();

    act(() => useWorkspaceStore.setState({ threads: [{ ...threadWith("t1", [link(10, "g1")]), title: "renamed" }] }));
    await settle();
    expect(mockTransport.checkStatus).toHaveBeenCalledTimes(1);

    act(() => useConnectionStore.setState({ status: "connected" }));
    await settle();
    expect(mockTransport.checkStatus).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});
