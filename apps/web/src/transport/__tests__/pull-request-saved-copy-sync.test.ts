import type { PullRequestGetResult } from "@mcode/contracts/pull-requests";
import { makeBoundaryRunner, runBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Effect, Layer, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StoreApi } from "zustand/vanilla";
import { FIXTURE_IDENTITY, createDetailGetResult, pullRequestFreshness } from "@/features/pull-requests/__tests__/fixtures";
import { createMemorySavedCopyBackend } from "@/features/pull-requests/state/__tests__/memorySavedCopyBackend";
import { GITHUB_HOST, TEST_WS_URL, check, keyPartsFor, makeSavedCopy, viewerActor } from "@/features/pull-requests/state/__tests__/savedCopyFixtures";
import { usePullRequestCodeStore } from "@/features/pull-requests/state/pullRequestCodeStore";
import { getPullRequestDetailKey, usePullRequestDetailStore } from "@/features/pull-requests/state/pullRequestDetailStore";
import { createSavedCopyStore, savedCopyKey, setSavedCopyStoreForTests } from "@/features/pull-requests/state/pullRequestSavedCopies";
import { hydrateFromSavedCopy, installPullRequestSavedCopySync, resetPullRequestSavedCopySyncForTests, stopPullRequestSavedCopySync } from "@/features/pull-requests/state/pullRequestSavedCopySync";
import { usePullRequestStore } from "@/features/pull-requests/state/pullRequestStore";
import { clearAttachmentTransportWsUrlCache, setAttachmentTransportWsUrl } from "@/lib/attachment-url";
import type { PullRequestTransport } from "../pull-requests";
import { PullRequestSavedCopySync, makePullRequestSavedCopySyncLayer } from "../pullRequestSavedCopySyncLayer";

const unavailable = { ok: false, error: { code: "remote_unavailable", message: "Offline" } } as const;
const key = getPullRequestDetailKey(FIXTURE_IDENTITY);
const copyKey = savedCopyKey(keyPartsFor("viewer-a"));
const releases: Array<() => Promise<void>> = [];

vi.mock("@/transport/pull-requests", () => ({
  getPullRequestTransport: () => github,
}));

const github: PullRequestTransport = {
  getCapabilities: vi.fn().mockResolvedValue({ ok: false }),
  list: vi.fn().mockResolvedValue({ ok: false }),
  get: vi.fn().mockResolvedValue(unavailable),
  timeline: vi.fn().mockResolvedValue(unavailable),
  files: vi.fn().mockResolvedValue({ ok: false }),
  patch: vi.fn().mockResolvedValue({ ok: false }),
  cancel: vi.fn().mockResolvedValue({ ok: true, cancelled: false }),
};

afterEach(async () => {
  resetPullRequestSavedCopySyncForTests();
  await Promise.all(releases.splice(0).map((release) => release()));
  setSavedCopyStoreForTests(undefined);
  clearAttachmentTransportWsUrlCache();
  vi.restoreAllMocks();
  vi.mocked(github.get).mockReset().mockResolvedValue(unavailable);
});

function confirmViewer(nodeId: string) {
  usePullRequestStore.setState({ viewer: { status: "ready", viewer: viewerActor(nodeId) }, host: GITHUB_HOST });
}

function setup() {
  const runtime: ManagedRuntime.ManagedRuntime<PullRequestSavedCopySync | TestClock.TestClock, never> = ManagedRuntime.make(
    makePullRequestSavedCopySyncLayer({ run: (program) => runner.run(program), start: (program) => runner.start(program) }, Effect.sleep)
      .pipe(Layer.provideMerge(TestClock.layer())),
  );
  const runner: BoundaryRunner<PullRequestSavedCopySync | TestClock.TestClock> = makeBoundaryRunner(runtime);
  runtime.runSync(PullRequestSavedCopySync);
  const clock = runtime.runSync(TestClock.testClockWith(Effect.succeed));
  releases.push(() => runtime.dispose());
  resetPullRequestSavedCopySyncForTests();
  usePullRequestDetailStore.setState({ entries: {}, surfaces: {} });
  usePullRequestCodeStore.setState({ entries: {}, patches: {}, activeSnapshotKey: null });
  usePullRequestStore.getState().reset();
  const backend = createMemorySavedCopyBackend();
  const storage = createSavedCopyStore(backend);
  setSavedCopyStoreForTests(storage);
  setAttachmentTransportWsUrl(TEST_WS_URL);
  confirmViewer("viewer-a");
  return {
    storage, backend,
    advance: (milliseconds: number) => runBoundary(clock.adjust(milliseconds)),
    sleeps: () => clock.stateUnsafe().sleeps.map(([deadline]) => deadline),
    shutdown: () => runtime.dispose(),
  };
}

function open() {
  usePullRequestDetailStore.getState().open("screen", FIXTURE_IDENTITY, github);
}

async function liveDetail() {
  vi.mocked(github.get).mockResolvedValueOnce(createDetailGetResult(makeSavedCopy("viewer-a", { title: "Live title" }).detail));
  await usePullRequestDetailStore.getState().loadDetail(key, github);
}

async function liveChecks() {
  const result: PullRequestGetResult = {
    ok: true, resource: "checks", items: [check("live-build")], nextCursor: null, ...pullRequestFreshness(),
  };
  vi.mocked(github.get).mockResolvedValueOnce(result);
  await usePullRequestDetailStore.getState().loadChecks(key, { transport: github });
}

function trackSubscriptions<State>(store: StoreApi<State>) {
  let live = 0;
  const subscribe = store.subscribe;
  vi.spyOn(store, "subscribe").mockImplementation((listener) => {
    live++;
    const unsubscribe = subscribe(listener);
    return () => { live--; unsubscribe(); };
  });
  return () => live;
}

describe("PR saved-copy scope", () => {
  it("writes at exactly one second from the first change, including later reads in that window", async () => {
    const { storage, advance } = setup();
    const save = vi.spyOn(storage, "save");
    installPullRequestSavedCopySync();
    open();
    await liveDetail();
    await advance(500);
    await liveChecks();
    await advance(499);
    expect(save.mock.calls).toEqual([]);
    await advance(1);
    expect(save).toHaveBeenCalledTimes(1);
    const copy = await storage.load(copyKey);
    expect(copy?.detail.title).toBe("Live title");
    expect(copy?.checks?.items.map((item) => item.name)).toEqual(["live-build"]);
  });

  it("drops a saved copy when the viewer changes during its load", async () => {
    const { storage, backend, advance } = setup();
    await storage.save(makeSavedCopy("viewer-a"));
    installPullRequestSavedCopySync();
    open();
    const deliver = backend.holdNextGet();
    const pending = hydrateFromSavedCopy(key, github);
    await advance(0);
    confirmViewer("viewer-b");
    await advance(0);
    const entries = usePullRequestDetailStore.getState().entries;
    deliver();
    await pending;
    await advance(0);
    expect(usePullRequestDetailStore.getState().entries[key]?.detail).toBeNull();
    expect(usePullRequestDetailStore.getState().entries).toBe(entries);
  });

  it("installs each subscription once and releases all three across repeated stop and install", async () => {
    const { storage, advance } = setup();
    const live = [trackSubscriptions(usePullRequestDetailStore), trackSubscriptions(usePullRequestCodeStore), trackSubscriptions(usePullRequestStore)];
    const save = vi.spyOn(storage, "save");
    for (let count = 0; count < 3; count++) {
      installPullRequestSavedCopySync();
      installPullRequestSavedCopySync();
      expect(live.map((read) => read())).toEqual([1, 1, 1]);
      stopPullRequestSavedCopySync();
      stopPullRequestSavedCopySync();
      expect(live.map((read) => read())).toEqual([0, 0, 0]);
    }
    open();
    await liveDetail();
    await advance(1_000);
    expect(save.mock.calls).toEqual([]);
  });

  it("cancels a pending write at renderer shutdown and ignores a late storage load", async () => {
    const { storage, backend, advance, sleeps, shutdown } = setup();
    await storage.save(makeSavedCopy("viewer-a"));
    const save = vi.spyOn(storage, "save");
    installPullRequestSavedCopySync();
    open();
    const deliver = backend.holdNextGet();
    const pending = hydrateFromSavedCopy(key, github);
    await advance(0);
    await liveDetail();
    expect(sleeps()).toEqual([1_000]);
    await shutdown();
    await pending;
    const entries = usePullRequestDetailStore.getState().entries;
    expect(sleeps()).toEqual([]);
    deliver();
    await advance(1_000);
    installPullRequestSavedCopySync();
    expect(save.mock.calls).toEqual([]);
    expect(usePullRequestDetailStore.getState().entries).toBe(entries);
    expect(usePullRequestDetailStore.getState().entries[key]?.detail?.title).toBe("Live title");
    expect(usePullRequestDetailStore.getState().entries[key]?.checks).toEqual([]);
  });

  it("does not acknowledge a late write from a stopped installation", async () => {
    const { storage, advance } = setup();
    vi.spyOn(Date, "now").mockReturnValue(123_000);
    let deliver = () => {};
    const pending = new Promise<void>((resolve) => { deliver = resolve; });
    const save = vi.spyOn(storage, "save").mockImplementationOnce(() => pending);
    installPullRequestSavedCopySync();
    open();
    await liveDetail();
    await advance(1_000);
    expect(save).toHaveBeenCalledTimes(1);
    stopPullRequestSavedCopySync();
    deliver();
    await advance(0);
    usePullRequestDetailStore.setState({ entries: {}, surfaces: {} });
    installPullRequestSavedCopySync();
    open();
    await liveDetail();
    await advance(1_000);
    expect(save).toHaveBeenCalledTimes(2);
    expect((await storage.load(copyKey))?.detail.title).toBe("Live title");
  });
});
