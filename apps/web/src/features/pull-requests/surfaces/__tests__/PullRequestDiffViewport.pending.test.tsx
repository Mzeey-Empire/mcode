import type { PullRequestFile, PullRequestIdentity } from "@mcode/contracts/pull-requests";
import { WorkerPoolContext } from "@pierre/diffs/react";
import { act, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/transport")>()),
  getTransport: () => mockTransport,
}));
vi.mock("@/components/ui/file-type-icon", () => ({ FileTypeIcon: () => null }));
vi.mock("../RemoteMarkdown", () => ({ RemoteMarkdown: ({ content }: { content: string }) => <p>{content}</p> }));

import { mockTransport } from "@/__tests__/mocks/transport";
import {
  getPullRequestPatchKey,
  usePullRequestCodeStore,
} from "@/features/pull-requests/state/pullRequestCodeStore";
import { usePullRequestReviewDraftStore } from "@/features/pull-requests/state/pullRequestReviewDraftStore";
import { usePullRequestViewedStore } from "@/features/pull-requests/state/pullRequestViewedStore";
import { PullRequestDiffViewport } from "../PullRequestDiffViewport";
import { PullRequestCodeThreadProvider } from "../pullRequestCodeThreadContext";

const identity: PullRequestIdentity = {
  provider: "github",
  repositoryNodeId: "repository-node",
  owner: "owner",
  repository: "repo",
  number: 42,
};
const baseOid = "b".repeat(40);
const headOid = "c".repeat(40);

function fileAt(path: string): PullRequestFile {
  return {
    locator: `locator_${path}`,
    path,
    previousPath: null,
    changeType: "modified",
    additions: 2,
    deletions: 1,
    changes: 3,
    blobOid: "a".repeat(40),
    patchStatus: "available",
  };
}

const FILES = [fileAt("src/a.ts"), fileAt("src/b.ts"), fileAt("src/c.ts")];

/**
 * The worker pool of the library as it is in its first seconds: built, and still starting. The library's own
 * viewer draws nothing until it reports initialized.
 */
function startingPool() {
  const listeners = new Set<(stats: unknown) => void>();
  const stats = {
    managerState: "waiting",
    workersFailed: false,
    totalWorkers: 3,
    busyWorkers: 0,
    queuedTasks: 0,
    activeTasks: 0,
    themeSubscribers: 0,
    fileCacheSize: 0,
    diffCacheSize: 0,
  };
  const manager = {
    getStats: () => stats,
    isInitialized: () => stats.managerState === "initialized",
    initialize: () => new Promise<void>(() => {}),
    subscribeToStatChanges: (listener: (next: unknown) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    subscribeToThemeChanges: () => () => {},
    unsubscribeToThemeChanges: () => {},
    getFileRenderOptions: () => ({ theme: "github-dark" }),
    getDiffRenderOptions: () => ({ theme: "github-dark" }),
    getPreferredHighlighter: () => "shiki-js",
    cleanUpTasks: () => {},
    highlightDiffAST: () => {},
    getPlainDiffAST: () => undefined,
    getDiffResultCache: () => undefined,
    isWorkingPool: () => true,
  };
  return {
    manager,
    finishStarting() {
      stats.managerState = "initialized";
      for (const listener of listeners) listener(stats);
    },
  };
}

const PATCH = "@@ -1,3 +1,4 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n+const c = 4;\n export {};";

type FirstFileLane = "none" | "loading" | "ready" | "binary";

/** The lane the first file holds, in the state a read leaves it in. */
function firstFileLane(laneStatus: FirstFileLane, identityOf: { patchKey: string; snapshotKey: string }) {
  const [first] = FILES;
  const lane = {
    ...identityOf,
    locator: first!.locator,
    path: first!.path,
    blobOid: first!.blobOid,
    generation: 1,
    lastAccessedAt: 1,
  };
  const result = {
    ok: true as const,
    locator: first!.locator,
    path: first!.path,
    previousPath: null,
    changeType: "modified" as const,
    blobOid: first!.blobOid,
    baseOid,
    headOid,
    fetchedAt: "2026-07-11T10:00:00.000Z",
    staleAt: "2026-07-11T10:10:00.000Z",
  };
  switch (laneStatus) {
    case "none":
      return null;
    case "loading":
      return { ...lane, status: "loading" as const, operationId: "patch-1" };
    case "ready":
      return {
        ...lane,
        status: "ready" as const,
        result: { ...result, status: "available" as const, patch: PATCH, parsedLineCount: 5 },
        rawBytes: PATCH.length,
      };
    case "binary":
      return {
        ...lane,
        status: "ready" as const,
        result: { ...result, status: "binary" as const, patch: null, parsedLineCount: null },
        rawBytes: 0,
      };
  }
}

function seed(laneStatus: FirstFileLane) {
  const snapshotKey = usePullRequestCodeStore.getState().activateSnapshot({
    viewerNodeId: "viewer-node",
    identity,
    baseOid,
    headOid,
  });
  const [first] = FILES;
  const patchKey = getPullRequestPatchKey("viewer-node", identity, baseOid, headOid, first!.locator, null, false);
  const lane = firstFileLane(laneStatus, { patchKey, snapshotKey });
  usePullRequestCodeStore.setState((state) => ({
    entries: {
      ...state.entries,
      [snapshotKey]: {
        ...state.entries[snapshotKey]!,
        files: [...FILES],
        expandedPaths: { "src/a.ts": true },
        activePath: "src/a.ts",
      },
    },
    patches: lane ? { [patchKey]: lane } : {},
    patchPresentationRevision: state.patchPresentationRevision + 1,
  }));
}

function renderBehindPool(pool: ReturnType<typeof startingPool>) {
  return render(
    <WorkerPoolContext.Provider value={pool.manager as never}>
      <PullRequestCodeThreadProvider value={{ identity, expected: null }}>
        <PullRequestDiffViewport
          identity={identity}
          identityKey="github:repository-node:42"
          baseOid={baseOid}
          headOid={headOid}
          files={FILES}
          reviewThreads={[]}
          commentsComplete
          commentsBounded={null}
          activePath="src/a.ts"
          isNarrow={false}
          onActivePathChange={vi.fn()}
        />
      </PullRequestCodeThreadProvider>
    </WorkerPoolContext.Provider>,
  );
}

describe("PullRequestDiffViewport while the diff workers start", () => {
  beforeEach(() => {
    usePullRequestCodeStore.getState().reset();
    usePullRequestCodeStore.setState({ ensurePatch: vi.fn(() => Promise.resolve()) });
    usePullRequestReviewDraftStore.getState().reset();
    usePullRequestViewedStore.getState().reset();
  });

  it("shows every file's header and says an open file is loading, instead of a blank pane", async () => {
    seed("none");
    renderBehindPool(startingPool());

    expect(await screen.findByRole("button", { name: "Collapse src/a.ts" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Expand src/b.ts" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Expand src/c.ts" })).toBeVisible();
    expect(screen.getByText("Loading patch")).toBeVisible();
  });

  it("says an open file is loading while its read is on its way", async () => {
    seed("loading");
    renderBehindPool(startingPool());

    expect(await screen.findByText("Loading patch")).toBeVisible();
  });

  it("says an open file is loading when its patch is already read but the workers that draw it are not up", async () => {
    seed("ready");
    renderBehindPool(startingPool());

    expect(await screen.findByText("Loading patch")).toBeVisible();
    expect(screen.getAllByText("Loading patch")).toHaveLength(1);
  });

  it("keeps a settled note on an open file instead of calling it loading", async () => {
    seed("binary");
    renderBehindPool(startingPool());

    expect(await screen.findByText("Binary file. Text diff unavailable.")).toBeVisible();
    expect(screen.queryByText("Loading patch")).toBeNull();
  });

  it("puts the loading note under the open file only, not under the closed ones", async () => {
    seed("none");
    renderBehindPool(startingPool());

    await screen.findByRole("button", { name: "Expand src/b.ts" });
    expect(screen.getAllByText("Loading patch")).toHaveLength(1);
  });

  it("hands over to the library once the workers are up, without drawing a header twice", async () => {
    seed("none");
    const pool = startingPool();
    renderBehindPool(pool);
    await screen.findByRole("button", { name: "Expand src/b.ts" });

    await act(async () => {
      pool.finishStarting();
      await Promise.resolve();
    });

    expect(await screen.findAllByRole("button", { name: "Expand src/b.ts" })).toHaveLength(1);
    expect(screen.getAllByText("Patch not loaded")).toHaveLength(1);
  });
});
