import type { PullRequestFile, PullRequestFilesResult, PullRequestIdentity, PullRequestPatchResult } from "@mcode/contracts/pull-requests";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PullRequestTransport } from "@/transport/pull-requests";
import {
  getPullRequestPatchKey,
  patchRetainedBytes,
  PULL_REQUEST_CODE_CACHE_MAX_BYTES,
  usePullRequestCodeStore,
  type PullRequestPatchLaneState,
} from "../pullRequestCodeStore";
import {
  selectPullRequestCodeCore,
  selectPullRequestCodeView,
} from "../pull-request-code-selectors";
import { usePullRequestReviewDraftStore } from "../pullRequestReviewDraftStore";
import { applyPullRequestChange } from "../pullRequestChanges";

const IDENTITY: PullRequestIdentity = {
  provider: "github",
  repositoryNodeId: "REPO_1",
  owner: "Mzeey-Empire",
  repository: "mcode",
  number: 42,
};
const BASE_OID = "a".repeat(40);
const HEAD_OID = "b".repeat(40);
const FRESHNESS = {
  snapshotVersion: "files-v1",
  fetchedAt: "2026-07-11T12:00:00.000Z",
  staleAt: "2026-07-11T12:00:30.000Z",
};

function file(index: number): PullRequestFile {
  return {
    locator: `file_${index}`,
    path: `apps/web/src/file-${index}.ts`,
    previousPath: null,
    changeType: "modified",
    additions: 1,
    deletions: 1,
    changes: 2,
    blobOid: index.toString(16).padStart(40, "0"),
    patchStatus: "available",
  };
}

function filesResult(
  items: PullRequestFile[],
  nextCursor: string | null = null,
  oids: { baseOid: string; headOid: string } = { baseOid: BASE_OID, headOid: HEAD_OID },
): PullRequestFilesResult {
  return {
    ok: true,
    items,
    nextCursor,
    ...oids,
    boundedData: null,
    ...FRESHNESS,
  };
}

function patchResult(item: PullRequestFile, patch = "@@ -1 +1 @@\n-old\n+new"): PullRequestPatchResult {
  return {
    ok: true,
    status: "available",
    locator: item.locator,
    path: item.path,
    previousPath: item.previousPath,
    changeType: item.changeType,
    blobOid: item.blobOid,
    baseOid: BASE_OID,
    headOid: HEAD_OID,
    patch,
    parsedLineCount: patch.split("\n").length,
    fetchedAt: FRESHNESS.fetchedAt,
    staleAt: FRESHNESS.staleAt,
  };
}

/** The bytes the memory limit counts: only a lane that holds its patch counts. */
function heldBytes(lanes: readonly PullRequestPatchLaneState[]): number {
  return lanes.reduce((bytes, lane) => (lane.status === "ready" ? bytes + lane.rawBytes : bytes), 0);
}

function fakeTransport(
  overrides: Partial<PullRequestTransport> = {},
): PullRequestTransport {
  const base: PullRequestTransport = {
    getCapabilities: vi.fn().mockResolvedValue({ ok: false }),
    list: vi.fn().mockResolvedValue({ ok: false }),
    get: vi.fn().mockResolvedValue({ ok: false }),
    timeline: vi.fn().mockResolvedValue({ ok: false }),
    files: vi.fn().mockResolvedValue(filesResult([])),
    patch: vi.fn().mockResolvedValue({
      ok: false,
      error: { code: "remote_unavailable", message: "Unavailable" },
    }),
    cancel: vi.fn().mockResolvedValue({ ok: true, cancelled: true }),
  };
  return { ...base, ...overrides };
}

function activate(transport: PullRequestTransport, baseOid = BASE_OID, headOid = HEAD_OID) {
  return usePullRequestCodeStore.getState().activateSnapshot(
    {
      viewerNodeId: "VIEWER_1",
      identity: IDENTITY,
      baseOid,
      headOid,
    },
    transport,
  );
}

it("clears Code files on a head change for that identity", async () => {
  const transport = fakeTransport({ files: vi.fn().mockResolvedValue(filesResult([file(1)])) });
  const key = activate(transport);
  await usePullRequestCodeStore.getState().loadFiles({ transport });
  expect(usePullRequestCodeStore.getState().entries[key]?.files.map((item) => item.path)).toEqual([file(1).path]);
  applyPullRequestChange({ ...IDENTITY, revision: 1, changed: ["head"] }, transport);
  expect(usePullRequestCodeStore.getState().entries[key]?.files ?? []).toEqual([]);
});

describe("pullRequestCodeStore", () => {
  beforeEach(() => {
    usePullRequestCodeStore.setState({
      entries: {},
      patches: {},
      activeSnapshotKey: null,
    });
    usePullRequestReviewDraftStore.getState().reset();
  });

  it("returns stable empty selector values before a snapshot is active", () => {
    const state = usePullRequestCodeStore.getState();
    const firstCore = selectPullRequestCodeCore(state);
    const secondCore = selectPullRequestCodeCore(state);
    const firstView = selectPullRequestCodeView(state);
    const secondView = selectPullRequestCodeView(state);

    expect(firstCore.files).toBe(secondCore.files);
    expect(firstView.expandedPaths).toBe(secondView.expandedPaths);
    expect(firstView.query).toBe(secondView.query);
  });

  it("coalesces one file page and sends the immutable base and head", async () => {
    let resolveFiles!: (result: PullRequestFilesResult) => void;
    const pending = new Promise<PullRequestFilesResult>((resolve) => {
      resolveFiles = resolve;
    });
    const files = vi.fn().mockReturnValue(pending);
    const transport = fakeTransport({ files });
    const snapshotKey = activate(transport);

    const first = usePullRequestCodeStore.getState().loadFiles({ transport });
    const second = usePullRequestCodeStore.getState().loadFiles({ transport });
    expect(files).toHaveBeenCalledOnce();
    expect(files).toHaveBeenCalledWith(
      expect.objectContaining({
        identity: IDENTITY,
        baseOid: BASE_OID,
        headOid: HEAD_OID,
        limit: 100,
      }),
    );

    resolveFiles(filesResult([file(1)]));
    await Promise.all([first, second]);
    expect(usePullRequestCodeStore.getState().entries[snapshotKey]?.files).toEqual([
      file(1),
    ]);
  });

  it("expands only the first file from the initial page", async () => {
    const items = Array.from({ length: 25 }, (_, index) => file(index + 1));
    const transport = fakeTransport({
      files: vi.fn().mockResolvedValue(filesResult(items)),
    });
    const snapshotKey = activate(transport);

    await usePullRequestCodeStore.getState().loadFiles({ transport });

    const entry = usePullRequestCodeStore.getState().entries[snapshotKey];
    expect(entry?.activePath).toBe(file(1).path);
    expect(entry?.expandedPaths).toEqual({ [file(1).path]: true });
  });

  describe("open files' patches", () => {
    const patchedLocators = (patch: ReturnType<typeof vi.fn>) =>
      patch.mock.calls.map(([request]) => (request as { locator: string }).locator);

    it("asks for the open file's patch as soon as the file list lands, and not for the folded files'", async () => {
      const patch = vi.fn().mockImplementation(async (request) => patchResult(file(Number(request.locator.split("_")[1]))));
      const transport = fakeTransport({
        files: vi.fn().mockResolvedValue(filesResult([file(1), file(2), file(3), file(4), file(5)])),
        patch,
      });
      activate(transport);

      await usePullRequestCodeStore.getState().loadFiles({ transport });

      expect(patchedLocators(patch)).toEqual(["file_1"]);
    });

    it("reads no patch when the open file has no text patch, and does not move on to a folded one", async () => {
      const binary: PullRequestFile = { ...file(1), patchStatus: "binary" };
      const patch = vi.fn().mockImplementation(async (request) => patchResult(file(Number(request.locator.split("_")[1]))));
      const transport = fakeTransport({
        files: vi.fn().mockResolvedValue(filesResult([binary, file(2), file(3)])),
        patch,
      });
      activate(transport);

      await usePullRequestCodeStore.getState().loadFiles({ transport });

      expect(patch).not.toHaveBeenCalled();
    });

    it("does not read more patches when a later page of files lands", async () => {
      const files = vi.fn().mockImplementation(async (request) =>
        request.cursor ? filesResult([file(4), file(5)]) : filesResult([file(1), file(2)], "cursor-2"),
      );
      const patch = vi.fn().mockImplementation(async (request) => patchResult(file(Number(request.locator.split("_")[1]))));
      const transport = fakeTransport({ files, patch });
      activate(transport);

      await usePullRequestCodeStore.getState().loadFiles({ transport });
      await usePullRequestCodeStore.getState().loadFiles({ append: true, transport });

      expect(patchedLocators(patch)).toEqual(["file_1"]);
    });

    it("reads nothing for a comparison the viewer has already left", async () => {
      let resolveFirst!: (result: PullRequestFilesResult) => void;
      const files = vi.fn().mockImplementation((request: { headOid: string }) =>
        request.headOid === HEAD_OID
          ? new Promise<PullRequestFilesResult>((resolve) => {
              resolveFirst = resolve;
            })
          : Promise.resolve(filesResult([file(9)], null, { baseOid: BASE_OID, headOid: "c".repeat(40) })),
      );
      const patch = vi.fn().mockImplementation(async (request) => patchResult(file(Number(request.locator.split("_")[1]))));
      const transport = fakeTransport({ files, patch });

      activate(transport);
      const leaving = usePullRequestCodeStore.getState().loadFiles({ transport });
      activate(transport, BASE_OID, "c".repeat(40));
      await usePullRequestCodeStore.getState().loadFiles({ transport });
      patch.mockClear();

      resolveFirst(filesResult([file(1), file(2)]));
      await leaving;

      expect(patch).not.toHaveBeenCalled();
    });
  });

  it("exhausts a filtered file search and marks it complete", async () => {
    const files = vi.fn().mockImplementation(async (request) => {
      if (!request.cursor) return filesResult([file(1)], "cursor-2");
      return filesResult([file(2)]);
    });
    const transport = fakeTransport({ files });
    const snapshotKey = activate(transport);
    usePullRequestCodeStore.getState().setFileQuery(
      { search: " store ", changeTypes: ["renamed", "modified", "modified"] },
      transport,
    );

    await usePullRequestCodeStore.getState().loadAllFiles(transport);

    const entry = usePullRequestCodeStore.getState().entries[snapshotKey];
    expect(entry?.files.map((item) => item.locator)).toEqual(["file_1", "file_2"]);
    expect(entry?.filesLane.complete).toBe(true);
    expect(files).toHaveBeenCalledTimes(2);
    expect(files).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        search: "store",
        changeTypes: ["modified", "renamed"],
      }),
    );
    expect(files).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ cursor: "cursor-2" }),
    );
  });

  it("continues a filtered search through a catch-up marker", async () => {
    const files = vi.fn().mockImplementation(async (request) => {
      if (!request.cursor) {
        return {
          ...filesResult([], "cursor-continued"),
          boundedData: { reason: "catch_up_limit" as const },
        };
      }
      return filesResult([file(2)]);
    });
    const transport = fakeTransport({ files });
    const snapshotKey = activate(transport);
    usePullRequestCodeStore.getState().setFileQuery(
      { search: "needle", changeTypes: [] },
      transport,
    );

    await usePullRequestCodeStore.getState().loadAllFiles(transport);

    const entry = usePullRequestCodeStore.getState().entries[snapshotKey];
    expect(files).toHaveBeenCalledTimes(2);
    expect(files).toHaveBeenLastCalledWith(
      expect.objectContaining({ cursor: "cursor-continued" }),
    );
    expect(entry?.files.map((item) => item.locator)).toEqual(["file_2"]);
    expect(entry?.filesLane.complete).toBe(true);
    expect(entry?.filesLane.boundedData).toBeNull();
  });

  it("rejects a file page from a different base or head snapshot", async () => {
    const transport = fakeTransport({
      files: vi.fn().mockResolvedValue({
        ...filesResult([file(1)]),
        headOid: "c".repeat(40),
      }),
    });
    const snapshotKey = activate(transport);

    await usePullRequestCodeStore.getState().loadFiles({ transport });

    const entry = usePullRequestCodeStore.getState().entries[snapshotKey];
    expect(entry?.files).toEqual([]);
    expect(entry?.filesLane.error?.code).toBe("conflict");
  });

  it("coalesces each patch independently and reuses a ready immutable result", async () => {
    const patch = vi.fn().mockImplementation(async (request) => {
      const index = request.locator === "file_1" ? 1 : 2;
      return patchResult(file(index));
    });
    const transport = fakeTransport({ patch });
    activate(transport);
    const firstFile = file(1);
    const secondFile = file(2);

    await Promise.all([
      usePullRequestCodeStore.getState().ensurePatch(firstFile, transport),
      usePullRequestCodeStore.getState().ensurePatch(firstFile, transport),
      usePullRequestCodeStore.getState().ensurePatch(secondFile, transport),
    ]);
    await usePullRequestCodeStore.getState().ensurePatch(firstFile, transport);

    expect(patch).toHaveBeenCalledTimes(2);
    expect(patch.mock.calls.map(([request]) => request.locator).sort()).toEqual([
      "file_1",
      "file_2",
    ]);
  });

  it("turns a web-boundary line-count mismatch into too-large before rendering", async () => {
    const item = file(1);
    const transport = fakeTransport({
      patch: vi.fn().mockResolvedValue({
        ...patchResult(item),
        parsedLineCount: 1,
      }),
    });
    const snapshotKey = activate(transport);

    await usePullRequestCodeStore.getState().ensurePatch(item, transport);

    const patchKey = getPullRequestPatchKey(
      "VIEWER_1",
      IDENTITY,
      BASE_OID,
      HEAD_OID,
      item.locator,
    );
    const lane = usePullRequestCodeStore.getState().patches[patchKey];
    expect(lane?.snapshotKey).toBe(snapshotKey);
    expect(lane).toMatchObject({
      status: "ready",
      rawBytes: 0,
      result: { status: "too_large", patch: null, parsedLineCount: null },
    });
  });

  it("says why a patch read failed, and reads it again when asked", async () => {
    const item = file(1);
    const patch = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: { code: "remote_unavailable", message: "GitHub is unavailable" } })
      .mockResolvedValue(patchResult(item));
    const transport = fakeTransport({ patch });
    activate(transport);
    const patchKey = getPullRequestPatchKey("VIEWER_1", IDENTITY, BASE_OID, HEAD_OID, item.locator);

    await usePullRequestCodeStore.getState().ensurePatch(item, transport);
    expect(usePullRequestCodeStore.getState().patches[patchKey]).toMatchObject({
      status: "error",
      error: { message: "GitHub is unavailable" },
    });

    await usePullRequestCodeStore.getState().ensurePatch(item, transport);
    expect(patch).toHaveBeenCalledTimes(2);
    expect(usePullRequestCodeStore.getState().patches[patchKey]?.status).toBe("ready");
  });

  it("leaves a patch read that a comparison switch cancelled idle, not loading and not failed", async () => {
    const item = file(1);
    const patch = vi.fn().mockReturnValue(new Promise(() => {}));
    const transport = fakeTransport({
      patch,
      files: vi.fn().mockResolvedValue(filesResult([item])),
    });
    activate(transport);
    const patchKey = getPullRequestPatchKey("VIEWER_1", IDENTITY, BASE_OID, HEAD_OID, item.locator);
    void usePullRequestCodeStore.getState().ensurePatch(item, transport);
    expect(usePullRequestCodeStore.getState().patches[patchKey]?.status).toBe("loading");

    usePullRequestCodeStore.getState().activateSnapshot(
      {
        viewerNodeId: "VIEWER_1",
        identity: IDENTITY,
        baseOid: "c".repeat(40),
        headOid: "d".repeat(40),
        commitOid: "d".repeat(40),
      },
      transport,
    );

    expect(usePullRequestCodeStore.getState().patches[patchKey]).toMatchObject({ status: "idle" });
  });

  it("keeps patch text within the 16 MiB LRU and evicts the oldest patch", async () => {
    const bigPatch = `@@ -1,1500 +1,1500 @@\n${Array.from({ length: 1500 }, () => `+${"x".repeat(1_000)}`).join("\n")}`;
    const patch = vi.fn().mockImplementation(async (request) => {
      const index = Number(request.locator.split("_")[1]);
      return patchResult(file(index), bigPatch);
    });
    const transport = fakeTransport({ patch });
    activate(transport);
    const keyOf = (index: number) =>
      getPullRequestPatchKey("VIEWER_1", IDENTITY, BASE_OID, HEAD_OID, file(index).locator);

    for (let index = 1; index <= 12; index += 1) {
      await usePullRequestCodeStore.getState().ensurePatch(file(index), transport);
    }

    const { patches } = usePullRequestCodeStore.getState();
    expect(heldBytes(Object.values(patches))).toBeLessThanOrEqual(16 * 1024 * 1024);
    expect(patches[keyOf(1)]?.status).toBe("evicted");
    expect(patches[keyOf(12)]?.status).toBe("ready");
  });

  it("loads an evicted patch again when its file asks for it", async () => {
    const bigPatch = `@@ -1,1500 +1,1500 @@\n${Array.from({ length: 1500 }, () => `+${"x".repeat(1_000)}`).join("\n")}`;
    const patch = vi.fn().mockImplementation(async (request) => {
      const index = Number(request.locator.split("_")[1]);
      return patchResult(file(index), bigPatch);
    });
    const transport = fakeTransport({ patch });
    activate(transport);
    const keyOf = (index: number) =>
      getPullRequestPatchKey("VIEWER_1", IDENTITY, BASE_OID, HEAD_OID, file(index).locator);
    for (let index = 1; index <= 12; index += 1) {
      await usePullRequestCodeStore.getState().ensurePatch(file(index), transport);
    }
    expect(usePullRequestCodeStore.getState().patches[keyOf(1)]?.status).toBe("evicted");
    const requestsBefore = patch.mock.calls.length;

    await usePullRequestCodeStore.getState().ensurePatch(file(1), transport);

    expect(patch).toHaveBeenCalledTimes(requestsBefore + 1);
    expect(usePullRequestCodeStore.getState().patches[keyOf(1)]?.status).toBe("ready");
  });

  it("counts the parsed diff a loaded patch brings, so a large pull request keeps fewer patches than its text alone would allow", async () => {
    // 40 patches of about 150 KB are 6 MiB of text, well inside 16 MiB. Counting the parsed diff each one brings
    // with it, they are about 36 MiB, so the cache has to drop most of them.
    const patchText = `@@ -1,150 +1,150 @@\n${Array.from({ length: 150 }, () => `+${"x".repeat(1_000)}`).join("\n")}`;
    const patch = vi.fn().mockImplementation(async (request) => {
      const index = Number(request.locator.split("_")[1]);
      return patchResult(file(index), patchText);
    });
    const transport = fakeTransport({ patch });
    activate(transport);
    const fileCount = 40;

    for (let index = 1; index <= fileCount; index += 1) {
      await usePullRequestCodeStore.getState().ensurePatch(file(index), transport);
    }

    const lanes = Object.values(usePullRequestCodeStore.getState().patches);
    const held = lanes.filter((lane) => lane.status === "ready");
    const rawBytes = heldBytes(lanes);
    const retainedBytes = held.reduce((bytes, lane) => bytes + patchRetainedBytes(lane.rawBytes), 0);
    expect(rawBytes).toBeLessThan(PULL_REQUEST_CODE_CACHE_MAX_BYTES);
    expect(retainedBytes).toBeLessThanOrEqual(PULL_REQUEST_CODE_CACHE_MAX_BYTES);
    expect(held.length).toBeLessThan(fileCount / 2);
    expect(lanes.filter((lane) => lane.status === "evicted").length).toBe(fileCount - held.length);
    expect(lanes.some((lane) => lane.path === file(fileCount).path && lane.status === "ready")).toBe(true);
  });

  it("invalidates the same pull request on either OID change and marks drafts outdated", async () => {
    const transport = fakeTransport({
      patch: vi.fn().mockResolvedValue(patchResult(file(1))),
    });
    const firstSnapshotKey = activate(transport);
    const entry = usePullRequestCodeStore.getState().entries[firstSnapshotKey];
    expect(entry).toBeDefined();
    const draft = usePullRequestReviewDraftStore.getState().createDraft({
      snapshot: {
        identityKey: entry!.identityKey,
        baseOid: BASE_OID,
        headOid: HEAD_OID,
      },
      kind: "inline",
      path: file(1).path,
    });
    expect(draft.ok).toBe(true);
    await usePullRequestCodeStore.getState().ensurePatch(file(1), transport);

    const nextSnapshotKey = activate(transport, "c".repeat(40), HEAD_OID);

    const state = usePullRequestCodeStore.getState();
    expect(nextSnapshotKey).not.toBe(firstSnapshotKey);
    expect(state.entries[firstSnapshotKey]).toBeUndefined();
    expect(Object.keys(state.patches)).toHaveLength(0);
    if (draft.ok) {
      expect(
        usePullRequestReviewDraftStore.getState().drafts[draft.localId]?.outdated,
      ).toBe(true);
    }
  });
});

describe("pullRequestCodeStore commit comparisons", () => {
  const COMMIT_A = "c".repeat(40);
  const COMMIT_B = "d".repeat(40);
  const PARENT_A = "e".repeat(40);
  const PARENT_B = COMMIT_A;

  function activateCommit(transport: PullRequestTransport, commitOid: string, parentOid: string) {
    return usePullRequestCodeStore.getState().activateSnapshot(
      { viewerNodeId: "VIEWER_1", identity: IDENTITY, baseOid: parentOid, headOid: commitOid, commitOid },
      transport,
    );
  }

  function commitFiles(commitOid: string, parentOid: string, items: PullRequestFile[]): PullRequestFilesResult {
    return filesResult(items, null, { baseOid: parentOid, headOid: commitOid });
  }

  beforeEach(() => {
    usePullRequestCodeStore.setState({ entries: {}, patches: {}, activeSnapshotKey: null });
    usePullRequestReviewDraftStore.getState().reset();
  });

  it("shows only each commit's own files and names the commit in every request", async () => {
    const files = vi.fn().mockImplementation(async (request: { commitOid?: string }) =>
      request.commitOid === COMMIT_A
        ? commitFiles(COMMIT_A, PARENT_A, [file(1)])
        : commitFiles(COMMIT_B, PARENT_B, [file(2), file(3)]),
    );
    const transport = fakeTransport({ files });

    const keyA = activateCommit(transport, COMMIT_A, PARENT_A);
    await usePullRequestCodeStore.getState().loadFiles({ transport });
    const keyB = activateCommit(transport, COMMIT_B, PARENT_B);
    await usePullRequestCodeStore.getState().loadFiles({ transport });

    const { entries } = usePullRequestCodeStore.getState();
    expect(entries[keyA]?.files.map((item) => item.locator)).toEqual(["file_1"]);
    expect(entries[keyB]?.files.map((item) => item.locator)).toEqual(["file_2", "file_3"]);
    expect(files).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ baseOid: PARENT_A, headOid: COMMIT_A, commitOid: COMMIT_A }),
    );
  });

  it("never paints a slow response for a commit that is no longer selected", async () => {
    let resolveA!: (result: PullRequestFilesResult) => void;
    const files = vi.fn().mockImplementation((request: { commitOid?: string }) =>
      request.commitOid === COMMIT_A
        ? new Promise<PullRequestFilesResult>((resolve) => {
            resolveA = resolve;
          })
        : Promise.resolve(commitFiles(COMMIT_B, PARENT_B, [file(2)])),
    );
    const transport = fakeTransport({ files });

    const keyA = activateCommit(transport, COMMIT_A, PARENT_A);
    const loadingA = usePullRequestCodeStore.getState().loadFiles({ transport });
    const keyB = activateCommit(transport, COMMIT_B, PARENT_B);
    await usePullRequestCodeStore.getState().loadFiles({ transport });

    resolveA(commitFiles(COMMIT_A, PARENT_A, [file(1)]));
    await loadingA;

    const { entries, activeSnapshotKey } = usePullRequestCodeStore.getState();
    expect(activeSnapshotKey).toBe(keyB);
    expect(entries[keyA]?.files).toEqual([]);
    expect(entries[keyB]?.files.map((item) => item.locator)).toEqual(["file_2"]);
  });

  it("returns to All commits with the full diff still loaded", async () => {
    const files = vi.fn().mockImplementation(async (request: { commitOid?: string }) =>
      request.commitOid
        ? commitFiles(COMMIT_A, PARENT_A, [file(1)])
        : filesResult([file(1), file(2), file(3)]),
    );
    const transport = fakeTransport({ files });

    const allKey = activate(transport);
    await usePullRequestCodeStore.getState().loadFiles({ transport });
    activateCommit(transport, COMMIT_A, PARENT_A);
    await usePullRequestCodeStore.getState().loadFiles({ transport });
    expect(activate(transport)).toBe(allKey);

    const state = usePullRequestCodeStore.getState();
    expect(state.activeSnapshotKey).toBe(allKey);
    expect(state.entries[allKey]?.files).toHaveLength(3);
    expect(state.entries[allKey]?.filesLane.status).toBe("ready");
  });

  it("keeps a one-commit pull request's commit view apart from All commits", () => {
    const transport = fakeTransport();
    const allKey = usePullRequestCodeStore.getState().activateSnapshot(
      { viewerNodeId: "VIEWER_1", identity: IDENTITY, baseOid: PARENT_A, headOid: COMMIT_A },
      transport,
    );
    const commitKey = activateCommit(transport, COMMIT_A, PARENT_A);
    expect(commitKey).not.toBe(allKey);
    expect(Object.keys(usePullRequestCodeStore.getState().entries)).toHaveLength(2);
  });

  it("does not reconcile review drafts against a commit view", () => {
    const reconcile = vi.spyOn(usePullRequestReviewDraftStore.getState(), "reconcileActiveSnapshot");
    activateCommit(fakeTransport(), COMMIT_A, PARENT_A);
    expect(reconcile).not.toHaveBeenCalled();
    activate(fakeTransport());
    expect(reconcile).toHaveBeenCalledOnce();
    reconcile.mockRestore();
  });

  it("sends the commit with every patch request and keeps patch lanes apart", async () => {
    const item = file(1);
    const patch = vi.fn().mockImplementation(async (request: { commitOid?: string }) => ({
      ...patchResult(item),
      baseOid: request.commitOid ? PARENT_A : BASE_OID,
      headOid: request.commitOid ? COMMIT_A : HEAD_OID,
    }));
    const transport = fakeTransport({
      files: vi.fn().mockResolvedValue(commitFiles(COMMIT_A, PARENT_A, [item])),
      patch,
    });
    activateCommit(transport, COMMIT_A, PARENT_A);
    await usePullRequestCodeStore.getState().loadFiles({ transport });
    await usePullRequestCodeStore.getState().ensurePatch(item, transport);
    expect(patch).toHaveBeenCalledWith(expect.objectContaining({ commitOid: COMMIT_A }));
    const lanes = Object.values(usePullRequestCodeStore.getState().patches);
    expect(lanes).toHaveLength(1);
    expect(lanes[0]?.status).toBe("ready");
  });

  describe("Since your last review range", () => {
    const REVIEWED = "9".repeat(40);

    function activateRange(transport: PullRequestTransport) {
      return usePullRequestCodeStore.getState().activateSnapshot(
        { viewerNodeId: "VIEWER_1", identity: IDENTITY, baseOid: REVIEWED, headOid: HEAD_OID, sinceReview: true },
        transport,
      );
    }

    it("reads the net range, keeps All commits loaded, and never mixes the two", async () => {
      const files = vi.fn().mockImplementation(async (request: { range?: true }) =>
        request.range
          ? filesResult([file(2)], null, { baseOid: REVIEWED, headOid: HEAD_OID })
          : filesResult([file(1), file(2), file(3)]),
      );
      const transport = fakeTransport({ files });

      const allKey = activate(transport);
      await usePullRequestCodeStore.getState().loadFiles({ transport });
      const rangeKey = activateRange(transport);
      await usePullRequestCodeStore.getState().loadFiles({ transport });

      expect(rangeKey).not.toBe(allKey);
      expect(files).toHaveBeenLastCalledWith(
        expect.objectContaining({ range: true, baseOid: REVIEWED, headOid: HEAD_OID }),
      );
      expect(files).not.toHaveBeenLastCalledWith(expect.objectContaining({ commitOid: expect.anything() }));
      const { entries } = usePullRequestCodeStore.getState();
      expect(entries[rangeKey]?.files.map((item) => item.locator)).toEqual(["file_2"]);
      expect(entries[allKey]?.files).toHaveLength(3);
      expect(activate(transport)).toBe(allKey);
    });

    it("sends the range flag with every patch request", async () => {
      const item = file(2);
      const patch = vi.fn().mockResolvedValue({ ...patchResult(item), baseOid: REVIEWED, headOid: HEAD_OID });
      const transport = fakeTransport({
        files: vi.fn().mockResolvedValue(filesResult([item], null, { baseOid: REVIEWED, headOid: HEAD_OID })),
        patch,
      });
      activateRange(transport);
      await usePullRequestCodeStore.getState().loadFiles({ transport });
      await usePullRequestCodeStore.getState().ensurePatch(item, transport);

      expect(patch).toHaveBeenCalledWith(expect.objectContaining({ range: true, baseOid: REVIEWED }));
      expect(Object.values(usePullRequestCodeStore.getState().patches)).toHaveLength(1);
    });

    it("does not reconcile review drafts against a range view", () => {
      const reconcile = vi.spyOn(usePullRequestReviewDraftStore.getState(), "reconcileActiveSnapshot");
      activateRange(fakeTransport());
      expect(reconcile).not.toHaveBeenCalled();
      reconcile.mockRestore();
    });
  });

  it("opens and folds files without touching the others", async () => {
    const transport = fakeTransport({
      files: vi.fn().mockResolvedValue(filesResult([file(1), file(2), file(3)])),
    });
    const key = activate(transport);
    await usePullRequestCodeStore.getState().loadFiles({ transport });
    usePullRequestCodeStore.getState().revealPath(file(3).path);
    expect(usePullRequestCodeStore.getState().entries[key]?.expandedPaths).toEqual({
      [file(1).path]: true,
      [file(3).path]: true,
    });
    expect(usePullRequestCodeStore.getState().entries[key]?.activePath).toBe(file(3).path);
    usePullRequestCodeStore.getState().collapsePaths([file(1).path, file(2).path]);
    expect(usePullRequestCodeStore.getState().entries[key]?.expandedPaths).toEqual({ [file(3).path]: true });
  });
});
