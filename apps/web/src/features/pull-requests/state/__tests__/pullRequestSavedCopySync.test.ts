import type {
  PullRequestFile,
  PullRequestFilesResult,
  PullRequestGetResult,
  PullRequestPatchResult,
  PullRequestTimelineResult,
} from "@mcode/contracts/pull-requests";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearAttachmentTransportWsUrlCache, setAttachmentTransportWsUrl } from "@/lib/attachment-url";
import type { PullRequestTransport } from "@/transport/pull-requests";
import {
  FIXTURE_IDENTITY,
  createDetailGetResult,
  createPullRequestDetail,
  pullRequestFreshness,
} from "../../__tests__/fixtures";
import { usePullRequestCodeStore } from "../pullRequestCodeStore";
import { getPullRequestDetailKey, usePullRequestDetailStore } from "../pullRequestDetailStore";
import { createSavedCopyStore, savedCopyKey, setSavedCopyStoreForTests } from "../pullRequestSavedCopies";
import {
  hydrateFromSavedCopy,
  installPullRequestSavedCopySync,
  resetPullRequestSavedCopySyncForTests,
} from "../pullRequestSavedCopySync";
import { usePullRequestStore } from "../pullRequestStore";
import { createMemorySavedCopyBackend, type MemorySavedCopyBackend } from "./memorySavedCopyBackend";
import {
  BASE,
  GITHUB_HOST,
  NEW_HEAD,
  OLD_HEAD,
  TEST_WS_URL,
  changedFile,
  check,
  keyPartsFor,
  makeSavedCopy,
  patchOf,
  timelineItem,
  viewerActor,
} from "./savedCopyFixtures";

// The detail store reaches the ambient transport when a viewer change reopens a pane and a test passes none.
const ambient = vi.hoisted(() => ({ transport: null as PullRequestTransport | null }));
vi.mock("@/transport/pull-requests", () => ({
  getPullRequestTransport: () => {
    if (!ambient.transport) throw new Error("This test set no transport");
    return ambient.transport;
  },
}));

const IDENTITY_KEY = getPullRequestDetailKey(FIXTURE_IDENTITY);
const COPY_KEY = savedCopyKey(keyPartsFor("viewer-a"));

const unavailable = { ok: false, error: { code: "remote_unavailable", message: "GitHub is unreachable." } } as const;
const forbidden = { ok: false, error: { code: "forbidden", message: "You cannot see this pull request." } } as const;

function detailAt(title: string, headOid = OLD_HEAD): PullRequestGetResult {
  const base = createPullRequestDetail();
  return createDetailGetResult(
    createPullRequestDetail({ title, head: { ...base.head, oid: headOid }, base: { ...base.base, oid: BASE } }),
  );
}

function checksNamed(...names: string[]): PullRequestGetResult {
  return { ok: true, resource: "checks", items: names.map(check), nextCursor: null, ...pullRequestFreshness() };
}

/**
 * A fake GitHub: each test decides how the detail read answers; checks and comments answer at once. `silentChecksReads`
 * makes the first reads of Checks never answer, so a test can look at the saved checks before GitHub replaces them.
 */
function githubAnswering(
  detail: () => PullRequestGetResult | Promise<PullRequestGetResult>,
  silentChecksReads = 0,
  checkName = "live-build",
): PullRequestTransport {
  let checksReads = 0;
  const transport: PullRequestTransport = {
    getCapabilities: vi.fn().mockResolvedValue({ ok: false }),
    list: vi.fn().mockResolvedValue({ ok: false }),
    get: vi.fn().mockImplementation(async (request) => {
      if (request.resource === "detail") return detail();
      if (request.resource === "checks") {
        checksReads += 1;
        return checksReads <= silentChecksReads ? new Promise<PullRequestGetResult>(() => {}) : checksNamed(checkName);
      }
      if (request.resource === "comments") {
        return { ok: true, resource: "comments", items: [], nextCursor: null, ...pullRequestFreshness() };
      }
      return unavailable;
    }),
    timeline: vi.fn().mockResolvedValue(unavailable),
    files: vi.fn().mockResolvedValue({ ok: false }),
    patch: vi.fn().mockResolvedValue({ ok: false }),
    cancel: vi.fn().mockResolvedValue({ ok: true, cancelled: false }),
  };
  ambient.transport = transport;
  return transport;
}

/** A detail read that answers only when the test says so. */
function heldDetailRead() {
  let answer!: (result: PullRequestGetResult) => void;
  const pending = new Promise<PullRequestGetResult>((resolve) => {
    answer = resolve;
  });
  return { pending, answer };
}

function confirmViewer(nodeId: string): void {
  usePullRequestStore.setState({ viewer: { status: "ready", viewer: viewerActor(nodeId) }, host: GITHUB_HOST });
}

/** The page is closed and opened again: nothing in memory survives, the browser's storage does. */
function restartPage(): void {
  resetPullRequestSavedCopySyncForTests();
  usePullRequestDetailStore.setState({ entries: {}, surfaces: {} });
  usePullRequestCodeStore.setState({ entries: {}, patches: {}, activeSnapshotKey: null });
  usePullRequestStore.getState().reset();
}

function openPullRequest(transport: PullRequestTransport): void {
  usePullRequestDetailStore.getState().open("screen", FIXTURE_IDENTITY, transport);
}

function entry() {
  const found = usePullRequestDetailStore.getState().entries[IDENTITY_KEY];
  if (!found) throw new Error("The pull request is not open");
  return found;
}

function checkNames(): string[] {
  return entry().checks.map((item) => item.name);
}

describe("pull request saved copies across a restart", () => {
  let backend: MemorySavedCopyBackend;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    backend = createMemorySavedCopyBackend();
    setSavedCopyStoreForTests(createSavedCopyStore(backend));
    setAttachmentTransportWsUrl(TEST_WS_URL);
    restartPage();
    confirmViewer("viewer-a");
  });

  afterEach(() => {
    resetPullRequestSavedCopySyncForTests();
    setSavedCopyStoreForTests(undefined);
    clearAttachmentTransportWsUrlCache();
    ambient.transport = null;
    vi.useRealTimers();
  });

  async function saveCopyAsFirstSession(): Promise<void> {
    const first = githubAnswering(() => detailAt("Saved title"), 0, "saved-build");
    installPullRequestSavedCopySync();
    openPullRequest(first);
    const key = IDENTITY_KEY;
    await usePullRequestDetailStore.getState().loadDetail(key, first);
    await usePullRequestDetailStore.getState().loadChecks(key, { transport: first });
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(backend.records.has(COPY_KEY)).toBe(true));
    restartPage();
    confirmViewer("viewer-a");
  }

  it("paints the saved Summary before GitHub answers, then GitHub's answer replaces it", async () => {
    await saveCopyAsFirstSession();
    const live = heldDetailRead();
    const github = githubAnswering(() => live.pending, 1);
    installPullRequestSavedCopySync();
    openPullRequest(github);

    await hydrateFromSavedCopy(IDENTITY_KEY, github);

    expect(entry().detail?.title).toBe("Saved title");
    expect(entry().lanes.detail.status).toBe("saved-refreshing");
    expect(checkNames()).toEqual(["saved-build"]);
    await vi.waitFor(() => expect(github.get).toHaveBeenCalledWith(expect.objectContaining({ resource: "detail" })));

    live.answer(detailAt("Live title"));
    await vi.waitFor(() => expect(entry().lanes.detail.status).toBe("ready"));
    expect(entry().detail?.title).toBe("Live title");
  });

  it("does not overwrite a lane GitHub already answered when the saved copy arrives late", async () => {
    await saveCopy(makeSavedCopy("viewer-a"));
    // Only the first detail read answers, so a saved copy that overwrote it could not be put right by a second read.
    let detailReads = 0;
    const github = githubAnswering(() => {
      detailReads += 1;
      return detailReads === 1 ? detailAt("Live title") : new Promise<PullRequestGetResult>(() => {});
    });
    installPullRequestSavedCopySync();
    openPullRequest(github);
    const releaseDiskRead = backend.holdNextGet();
    const hydrating = hydrateFromSavedCopy(IDENTITY_KEY, github);

    await usePullRequestDetailStore.getState().loadDetail(IDENTITY_KEY, github);
    await usePullRequestDetailStore.getState().loadChecks(IDENTITY_KEY, { transport: github });
    releaseDiskRead();
    await hydrating;

    expect(entry().detail?.title).toBe("Live title");
    expect(entry().lanes.detail.status).toBe("ready");
    expect(checkNames()).toEqual(["live-build"]);
    expect(entry().lanes.checks.status).toBe("ready");
  });

  it("ignores a saved record that is not a pull request, and deletes it", async () => {
    backend.records.set(COPY_KEY, { key: COPY_KEY, savedAt: "yesterday", detail: "not a pull request" });
    const github = githubAnswering(() => detailAt("Live title"));
    installPullRequestSavedCopySync();
    openPullRequest(github);

    await hydrateFromSavedCopy(IDENTITY_KEY, github);

    expect(entry().detail).toBeNull();
    expect(entry().lanes.detail.status).toBe("idle");
    expect(backend.records.has(COPY_KEY)).toBe(false);
  });

  it("never shows one viewer's saved copy to another viewer", async () => {
    await saveCopy(makeSavedCopy("viewer-a"));
    restartPage();
    confirmViewer("viewer-b");
    const github = githubAnswering(() => detailAt("Live title"));
    openPullRequest(github);

    await hydrateFromSavedCopy(IDENTITY_KEY, github);

    expect(entry().detail).toBeNull();
    expect(checkNames()).toEqual([]);
  });

  it("deletes the former viewer's copies once another viewer is confirmed", async () => {
    await saveCopy(makeSavedCopy("viewer-a"));
    restartPage();
    confirmViewer("viewer-b");

    installPullRequestSavedCopySync();

    await vi.waitFor(() => expect(backend.records.size).toBe(0));
  });

  it("drops a saved copy that was still loading when the viewer changed", async () => {
    await saveCopy(makeSavedCopy("viewer-a"));
    const github = githubAnswering(() => detailAt("Live title for b"));
    installPullRequestSavedCopySync();
    openPullRequest(github);
    const releaseDiskRead = backend.holdNextGet();
    const hydrating = hydrateFromSavedCopy(IDENTITY_KEY, github);

    confirmViewer("viewer-b");
    releaseDiskRead();
    await hydrating;
    await vi.waitFor(() => expect(entry().lanes.detail.status).toBe("ready"));

    expect(entry().detail?.title).toBe("Live title for b");
    expect(checkNames()).toEqual([]);
    await vi.waitFor(() => expect(backend.records.size).toBe(0));
  });

  it("removes the saved content and the stored copy when GitHub says the viewer may not see the pull request", async () => {
    await saveCopy(
      makeSavedCopy("viewer-a", {
        codeSnapshots: [{ baseOid: BASE, headOid: OLD_HEAD, files: [changedFile(1)], patches: [patchOf(changedFile(1), OLD_HEAD)] }],
      }),
    );
    const github = githubAnswering(() => forbidden as unknown as PullRequestGetResult);
    installPullRequestSavedCopySync();
    openPullRequest(github);

    await hydrateFromSavedCopy(IDENTITY_KEY, github);

    await vi.waitFor(() => expect(entry().lanes.detail.error?.code).toBe("forbidden"));
    expect(entry().detail).toBeNull();
    expect(checkNames()).toEqual([]);
    expect(Object.keys(usePullRequestCodeStore.getState().patches)).toEqual([]);
    await vi.waitFor(() => expect(backend.records.has(COPY_KEY)).toBe(false));
  });

  it("keeps the saved copy on screen and on disk when the refresh fails, and Retry brings the live pull request", async () => {
    await saveCopy(makeSavedCopy("viewer-a"));
    let reads = 0;
    const github = githubAnswering(() => {
      reads += 1;
      return reads === 1 ? (unavailable as unknown as PullRequestGetResult) : detailAt("Live title");
    });
    installPullRequestSavedCopySync();
    openPullRequest(github);

    await hydrateFromSavedCopy(IDENTITY_KEY, github);
    await vi.waitFor(() => expect(entry().lanes.detail.status).toBe("saved-error"));

    expect(entry().detail?.title).toBe("Saved title");
    await vi.advanceTimersByTimeAsync(2_000);
    const stored = backend.records.get(COPY_KEY) as { detail: { title: string } } | undefined;
    expect(stored?.detail.title).toBe("Saved title");

    await usePullRequestDetailStore.getState().loadDetail(IDENTITY_KEY, github);

    expect(entry().lanes.detail.status).toBe("ready");
    expect(entry().detail?.title).toBe("Live title");
  });

  it("does not write checks GitHub failed to refresh back under a new date", async () => {
    await saveCopy(makeSavedCopy("viewer-a"));
    const github = githubAnswering(() => detailAt("Live title"));
    const answer = vi.mocked(github.get).getMockImplementation();
    if (!answer) throw new Error("The fake GitHub has no read");
    vi.mocked(github.get).mockImplementation(async (request) =>
      request.resource === "checks" ? (unavailable as unknown as PullRequestGetResult) : answer(request),
    );
    installPullRequestSavedCopySync();
    openPullRequest(github);

    await hydrateFromSavedCopy(IDENTITY_KEY, github);
    await vi.waitFor(() => expect(entry().lanes.detail.status).toBe("ready"));
    expect(entry().lanes.checks.status).toBe("saved-error");
    expect(checkNames()).toEqual(["saved-build"]);
    await vi.advanceTimersByTimeAsync(2_000);

    const stored = backend.records.get(COPY_KEY) as { detail: { title: string }; checks: unknown } | undefined;
    expect(stored?.detail.title).toBe("Live title");
    expect(stored?.checks).toBeNull();
  });

  describe("when the pull request has a new head since the copy was saved", () => {
    const savedPatchFile = changedFile(1);
    const oldHeadCode = {
      baseOid: BASE,
      headOid: OLD_HEAD,
      files: [savedPatchFile],
      patches: [patchOf(savedPatchFile, OLD_HEAD)],
    };

    it("does not carry the old head's patches or checks onto the new head", async () => {
      await saveCopy(makeSavedCopy("viewer-a", { codeSnapshots: [oldHeadCode] }));
      const live = heldDetailRead();
      const github = githubAnswering(() => live.pending, 1);
      installPullRequestSavedCopySync();
      openPullRequest(github);
      await hydrateFromSavedCopy(IDENTITY_KEY, github);
      expect(checkNames()).toEqual(["saved-build"]);

      live.answer(detailAt("Live title", NEW_HEAD));
      await vi.waitFor(() => expect(entry().lanes.detail.status).toBe("ready"));
      await vi.waitFor(() => expect(checkNames()).toEqual(["live-build"]));
      const newSnapshotKey = usePullRequestCodeStore.getState().activateSnapshot(
        {
          viewerNodeId: "viewer-a",
          identity: { ...FIXTURE_IDENTITY },
          baseOid: BASE,
          headOid: NEW_HEAD,
          commitOid: null,
          sinceReview: false,
        },
        github,
      );

      const code = usePullRequestCodeStore.getState();
      expect(Object.keys(code.entries)).toEqual([newSnapshotKey]);
      expect(code.entries[newSnapshotKey]?.files).toEqual([]);
      expect(Object.keys(code.patches)).toEqual([]);
    });

    it("keeps checks GitHub already answered for the new head when the live detail lands after them", async () => {
      await saveCopy(makeSavedCopy("viewer-a", { codeSnapshots: [oldHeadCode] }));
      const live = heldDetailRead();
      const github = githubAnswering(() => live.pending);
      installPullRequestSavedCopySync();
      openPullRequest(github);
      await hydrateFromSavedCopy(IDENTITY_KEY, github);
      await vi.waitFor(() => expect(checkNames()).toEqual(["live-build"]));
      expect(entry().lanes.checks.status).toBe("ready");

      live.answer(detailAt("Live title", NEW_HEAD));
      await vi.waitFor(() => expect(entry().lanes.detail.status).toBe("ready"));

      expect(entry().detail?.head.oid).toBe(NEW_HEAD);
      expect(checkNames()).toEqual(["live-build"]);
      expect(entry().lanes.checks.status).toBe("ready");
    });

    it("reads checks again when the detail names a new head after live checks landed", async () => {
      await saveCopy(makeSavedCopy("viewer-a"));
      const live = heldDetailRead();
      const github = githubAnswering(() => live.pending);
      let checksReads = 0;
      let answerSecondChecksRead!: (result: PullRequestGetResult) => void;
      const secondChecksRead = new Promise<PullRequestGetResult>((resolve) => {
        answerSecondChecksRead = resolve;
      });
      const answer = vi.mocked(github.get).getMockImplementation();
      if (!answer) throw new Error("The fake GitHub has no read");
      vi.mocked(github.get).mockImplementation(async (request) => {
        if (request.resource !== "checks") return answer(request);
        checksReads += 1;
        return checksReads === 1 ? checksNamed("build-for-old-head") : secondChecksRead;
      });
      installPullRequestSavedCopySync();
      openPullRequest(github);
      await hydrateFromSavedCopy(IDENTITY_KEY, github);
      await vi.waitFor(() => expect(checkNames()).toEqual(["build-for-old-head"]));

      live.answer(detailAt("Live title", NEW_HEAD));
      await vi.waitFor(() => expect(entry().detail?.head.oid).toBe(NEW_HEAD));

      // The old head's checks stay on screen, marked as being read again, until the new head's answer replaces them.
      expect(checksReads).toBe(2);
      expect(checkNames()).toEqual(["build-for-old-head"]);
      expect(entry().lanes.checks.status).toBe("refreshing");
      answerSecondChecksRead(checksNamed("build-for-new-head"));
      await vi.waitFor(() => expect(entry().lanes.checks.status).toBe("ready"));
      expect(checkNames()).toEqual(["build-for-new-head"]);
    });

    /**
     * Opens the pull request with a saved copy, lets checks answer for the old head, then lands the detail at the new
     * head, so the second checks read (the one that confirms the new head) is the one the test controls.
     */
    async function landNewHeadWithCheckedOldHead() {
      await saveCopy(makeSavedCopy("viewer-a"));
      const live = heldDetailRead();
      const github = githubAnswering(() => live.pending);
      let checksReads = 0;
      let answerSecondChecksRead!: (result: PullRequestGetResult) => void;
      const secondChecksRead = new Promise<PullRequestGetResult>((resolve) => {
        answerSecondChecksRead = resolve;
      });
      const answer = vi.mocked(github.get).getMockImplementation();
      if (!answer) throw new Error("The fake GitHub has no read");
      vi.mocked(github.get).mockImplementation(async (request) => {
        if (request.resource !== "checks") return answer(request);
        checksReads += 1;
        return checksReads === 1 ? checksNamed("build-for-old-head") : secondChecksRead;
      });
      installPullRequestSavedCopySync();
      openPullRequest(github);
      await hydrateFromSavedCopy(IDENTITY_KEY, github);
      await vi.waitFor(() => expect(checkNames()).toEqual(["build-for-old-head"]));
      live.answer(detailAt("Live title", NEW_HEAD));
      await vi.waitFor(() => expect(entry().detail?.head.oid).toBe(NEW_HEAD));
      expect(entry().lanes.checks.status).toBe("refreshing");
      return { answerSecondChecksRead, github };
    }

    function storedCopy() {
      return backend.records.get(COPY_KEY) as
        | { detail: { title: string }; checks: { items: { name: string }[] } | null }
        | undefined;
    }

    it("leaves checks out of the copy while the new head's checks read is still running, and adds them once it lands", async () => {
      const { answerSecondChecksRead } = await landNewHeadWithCheckedOldHead();

      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(storedCopy()?.detail.title).toBe("Live title"));
      expect(storedCopy()?.checks).toBeNull();

      answerSecondChecksRead(checksNamed("build-for-new-head"));
      await vi.waitFor(() => expect(entry().lanes.checks.status).toBe("ready"));
      await vi.advanceTimersByTimeAsync(1_000);

      await vi.waitFor(() => expect(storedCopy()?.checks?.items.map((item) => item.name)).toEqual(["build-for-new-head"]));
    });

    it("leaves checks out of the copy when the new head's checks read fails", async () => {
      const { answerSecondChecksRead } = await landNewHeadWithCheckedOldHead();
      answerSecondChecksRead(unavailable as unknown as PullRequestGetResult);
      await vi.waitFor(() => expect(entry().lanes.checks.status).toBe("error"));
      expect(checkNames()).toEqual(["build-for-old-head"]);

      await vi.advanceTimersByTimeAsync(1_000);

      await vi.waitFor(() => expect(storedCopy()?.detail.title).toBe("Live title"));
      expect(storedCopy()?.checks).toBeNull();
    });

    it("leaves the old head's checks out of the copy when the last surface closes before the new head's checks read lands", async () => {
      const { github } = await landNewHeadWithCheckedOldHead();

      // Closing the only surface cancels the running re-read, which settles the lane as "ready" with the old head's data.
      usePullRequestDetailStore.getState().close("screen", github);
      expect(entry().lanes.checks.status).toBe("ready");
      expect(checkNames()).toEqual(["build-for-old-head"]);
      await vi.advanceTimersByTimeAsync(1_000);

      await vi.waitFor(() => expect(storedCopy()?.detail.title).toBe("Live title"));
      expect(storedCopy()?.checks).toBeNull();
    });

    it("saves checks read for the head the detail names", async () => {
      const github = githubAnswering(() => detailAt("Live title", NEW_HEAD));
      installPullRequestSavedCopySync();
      openPullRequest(github);
      await usePullRequestDetailStore.getState().loadDetail(IDENTITY_KEY, github);
      await usePullRequestDetailStore.getState().loadChecks(IDENTITY_KEY, { transport: github });

      await vi.advanceTimersByTimeAsync(1_000);

      await vi.waitFor(() => expect(storedCopy()?.checks?.items.map((item) => item.name)).toEqual(["live-build"]));
    });

    it("leaves out checks whose read started before any detail named a head", async () => {
      const live = heldDetailRead();
      const github = githubAnswering(() => live.pending);
      installPullRequestSavedCopySync();
      openPullRequest(github);
      const detailRead = usePullRequestDetailStore.getState().loadDetail(IDENTITY_KEY, github);
      await usePullRequestDetailStore.getState().loadChecks(IDENTITY_KEY, { transport: github });
      live.answer(detailAt("Live title", NEW_HEAD));
      await detailRead;

      await vi.advanceTimersByTimeAsync(1_000);

      await vi.waitFor(() => expect(storedCopy()?.detail.title).toBe("Live title"));
      expect(storedCopy()?.checks).toBeNull();
    });

    /** Makes each Checks read wait for the test; `answers[n]` answers the n-th read started, in start order. */
    function holdChecksReads(github: PullRequestTransport): ((result: PullRequestGetResult) => void)[] {
      const answers: ((result: PullRequestGetResult) => void)[] = [];
      const answerOther = vi.mocked(github.get).getMockImplementation();
      if (!answerOther) throw new Error("The fake GitHub has no read");
      vi.mocked(github.get).mockImplementation(async (request) => {
        if (request.resource !== "checks") return answerOther(request);
        return new Promise<PullRequestGetResult>((resolve) => {
          answers.push(resolve);
        });
      });
      return answers;
    }

    it("drops a first checks read that was running when the detail named a new head, and reads again", async () => {
      await saveCopy(makeSavedCopy("viewer-a", { checks: null }));
      const live = heldDetailRead();
      const github = githubAnswering(() => live.pending);
      const checksAnswers = holdChecksReads(github);
      installPullRequestSavedCopySync();
      openPullRequest(github);
      await hydrateFromSavedCopy(IDENTITY_KEY, github);
      // The copy has no checks, so the view's own first read is the one in flight when the detail lands.
      void usePullRequestDetailStore.getState().loadChecks(IDENTITY_KEY, { transport: github });
      await vi.waitFor(() => expect(checksAnswers).toHaveLength(1));
      expect(entry().lanes.checks.status).toBe("loading");

      live.answer(detailAt("Live title", NEW_HEAD));
      await vi.waitFor(() => expect(entry().detail?.head.oid).toBe(NEW_HEAD));
      await vi.waitFor(() => expect(checksAnswers).toHaveLength(2));
      checksAnswers[0]?.(checksNamed("build-for-old-head"));
      await vi.waitFor(() => expect(github.cancel).toHaveBeenCalled());
      expect(checkNames()).toEqual([]);
      checksAnswers[1]?.(checksNamed("build-for-new-head"));

      await vi.waitFor(() => expect(entry().lanes.checks.status).toBe("ready"));
      expect(checkNames()).toEqual(["build-for-new-head"]);
    });

    it("drops a checks refresh that was running when the detail named a new head, and reads again", async () => {
      await saveCopy(makeSavedCopy("viewer-a", { checks: null }));
      const live = heldDetailRead();
      const github = githubAnswering(() => live.pending);
      const checksAnswers = holdChecksReads(github);
      installPullRequestSavedCopySync();
      openPullRequest(github);
      await hydrateFromSavedCopy(IDENTITY_KEY, github);
      void usePullRequestDetailStore.getState().loadChecks(IDENTITY_KEY, { transport: github });
      await vi.waitFor(() => expect(checksAnswers).toHaveLength(1));
      checksAnswers[0]?.(checksNamed("build-for-old-head"));
      await vi.waitFor(() => expect(entry().lanes.checks.status).toBe("ready"));
      void usePullRequestDetailStore.getState().loadChecks(IDENTITY_KEY, { transport: github });
      await vi.waitFor(() => expect(checksAnswers).toHaveLength(2));
      expect(entry().lanes.checks.status).toBe("refreshing");

      live.answer(detailAt("Live title", NEW_HEAD));
      await vi.waitFor(() => expect(entry().detail?.head.oid).toBe(NEW_HEAD));
      await vi.waitFor(() => expect(checksAnswers).toHaveLength(3));
      // The old head's list stays on screen, marked as read again, while the dropped refresh answers late.
      expect(checkNames()).toEqual(["build-for-old-head"]);
      expect(entry().lanes.checks.status).toBe("refreshing");
      checksAnswers[1]?.(checksNamed("late-build-for-old-head"));
      await vi.waitFor(() => expect(github.cancel).toHaveBeenCalled());
      expect(checkNames()).toEqual(["build-for-old-head"]);
      checksAnswers[2]?.(checksNamed("build-for-new-head"));

      await vi.waitFor(() => expect(entry().lanes.checks.status).toBe("ready"));
      expect(checkNames()).toEqual(["build-for-new-head"]);
    });

    it("drops a timeline read that was running when the saved detail was replaced on a new head", async () => {
      await saveCopy(
        makeSavedCopy("viewer-a", {
          timelineFirstPage: {
            items: [timelineItem("saved-event")],
            olderCursor: "older-1",
            newerCursor: null,
            hasMoreOlder: true,
            hasMoreNewer: false,
          },
        }),
      );
      const live = heldDetailRead();
      const github = githubAnswering(() => live.pending);
      let answerOlderRead!: (result: PullRequestTimelineResult) => void;
      vi.mocked(github.timeline).mockReturnValue(
        new Promise<PullRequestTimelineResult>((resolve) => {
          answerOlderRead = resolve;
        }),
      );
      installPullRequestSavedCopySync();
      openPullRequest(github);
      await hydrateFromSavedCopy(IDENTITY_KEY, github);
      expect(entry().timeline).toHaveLength(1);
      const reading = usePullRequestDetailStore.getState().loadOlderTimeline(IDENTITY_KEY, github);

      live.answer(detailAt("Live title", NEW_HEAD));
      await vi.waitFor(() => expect(entry().detail?.head.oid).toBe(NEW_HEAD));
      expect(entry().timeline).toEqual([]);
      answerOlderRead({
        ok: true,
        lane: "older",
        items: [timelineItem("older-event")],
        olderCursor: null,
        newerCursor: null,
        hasMoreOlder: false,
        hasMoreNewer: false,
        ...pullRequestFreshness(),
      });
      await reading;

      expect(entry().timeline).toEqual([]);
    });

    it("restores nothing for a pull request GitHub already answered with the new head", async () => {
      await saveCopy(makeSavedCopy("viewer-a", { codeSnapshots: [oldHeadCode] }));
      const github = githubAnswering(() => detailAt("Live title", NEW_HEAD));
      installPullRequestSavedCopySync();
      openPullRequest(github);
      await usePullRequestDetailStore.getState().loadDetail(IDENTITY_KEY, github);

      await hydrateFromSavedCopy(IDENTITY_KEY, github);

      expect(entry().detail?.head.oid).toBe(NEW_HEAD);
      expect(checkNames()).toEqual([]);
      expect(Object.keys(usePullRequestCodeStore.getState().entries)).toEqual([]);
      expect(Object.keys(usePullRequestCodeStore.getState().patches)).toEqual([]);
    });
  });

  describe("Code reads that finish after the first save of a copy", () => {
    function filesPage(...items: PullRequestFile[]): PullRequestFilesResult {
      return { ok: true, items, nextCursor: null, baseOid: BASE, headOid: OLD_HEAD, ...pullRequestFreshness() };
    }

    function held<T>() {
      let answer!: (result: T) => void;
      const pending = new Promise<T>((resolve) => {
        answer = resolve;
      });
      return { pending, answer };
    }

    async function openWithLiveDetail(github: PullRequestTransport): Promise<void> {
      installPullRequestSavedCopySync();
      openPullRequest(github);
      await usePullRequestDetailStore.getState().loadDetail(IDENTITY_KEY, github);
    }

    function activateAllCommits(github: PullRequestTransport): void {
      usePullRequestCodeStore.getState().activateSnapshot(
        { viewerNodeId: "viewer-a", identity: { ...FIXTURE_IDENTITY }, baseOid: BASE, headOid: OLD_HEAD },
        github,
      );
    }

    function storedSnapshots(): { files: unknown[]; patches: unknown[] }[] | undefined {
      const stored = backend.records.get(COPY_KEY) as { codeSnapshots: { files: unknown[]; patches: unknown[] }[] } | undefined;
      return stored?.codeSnapshots;
    }

    it("saves the file list when it finishes after a save that had none", async () => {
      const github = githubAnswering(() => detailAt("Live title"));
      const files = held<PullRequestFilesResult>();
      vi.mocked(github.files).mockReturnValue(files.pending);
      await openWithLiveDetail(github);
      activateAllCommits(github);
      const loading = usePullRequestCodeStore.getState().loadFiles({ transport: github });
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(storedSnapshots()).toEqual([]));

      // A file with no text patch, so finishing the list starts no patch read that would change anything else.
      files.answer(filesPage({ ...changedFile(1), patchStatus: "binary" }));
      await loading;
      await vi.advanceTimersByTimeAsync(1_000);

      await vi.waitFor(() => expect(storedSnapshots()).toHaveLength(1));
    });

    it("saves a patch that becomes ready after a save that held the file list without it", async () => {
      const github = githubAnswering(() => detailAt("Live title"));
      const patch = held<PullRequestPatchResult>();
      vi.mocked(github.files).mockResolvedValue(filesPage(changedFile(1)));
      vi.mocked(github.patch).mockReturnValue(patch.pending);
      await openWithLiveDetail(github);
      activateAllCommits(github);
      await usePullRequestCodeStore.getState().loadFiles({ transport: github });
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(storedSnapshots()).toHaveLength(1));
      expect(storedSnapshots()?.[0]?.patches).toEqual([]);

      patch.answer(patchOf(changedFile(1), OLD_HEAD));
      await vi.waitFor(() =>
        expect(Object.values(usePullRequestCodeStore.getState().patches).map((lane) => lane.status)).toEqual(["ready"]),
      );
      await vi.advanceTimersByTimeAsync(1_000);

      await vi.waitFor(() => expect(storedSnapshots()?.[0]?.patches).toHaveLength(1));
    });

    it("does not write the copy again when a patch that is already loaded is opened again", async () => {
      const github = githubAnswering(() => detailAt("Live title"));
      const files = [changedFile(1), changedFile(2)];
      vi.mocked(github.files).mockResolvedValue(filesPage(...files));
      vi.mocked(github.patch).mockImplementation(async (request) => {
        const file = files.find((candidate) => candidate.locator === request.locator);
        if (!file) throw new Error(`The fake GitHub has no patch for ${request.locator}`);
        return patchOf(file, OLD_HEAD);
      });
      const put = vi.spyOn(backend, "put");
      await openWithLiveDetail(github);
      activateAllCommits(github);
      await usePullRequestCodeStore.getState().loadFiles({ transport: github });
      for (const file of files) await usePullRequestCodeStore.getState().ensurePatch(file, github);
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(storedSnapshots()?.[0]?.patches).toHaveLength(2));
      const writes = put.mock.calls.length;

      // The first file was loaded first, so opening it again moves it ahead of the second in recency order.
      await usePullRequestCodeStore.getState().ensurePatch(files[0]!, github);
      await vi.advanceTimersByTimeAsync(2_000);

      expect(put).toHaveBeenCalledTimes(writes);
    });
  });

  async function saveCopy(copy: ReturnType<typeof makeSavedCopy>): Promise<void> {
    const store = createSavedCopyStore(backend);
    await store.save(copy);
  }
});
