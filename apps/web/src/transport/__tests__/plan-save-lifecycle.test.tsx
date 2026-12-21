import { makeBoundaryRunner, runBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import type { PlanSaveVersion, PlanVersion } from "@mcode/contracts/models/plan";
import { EditorView } from "@codemirror/view";
import { act, cleanup, render } from "@testing-library/react";
import { Effect, Layer, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockTransport } from "@/__tests__/mocks/transport";
import { PlanPanel } from "@/components/panels/plan/PlanPanel";
import { planSaveScheduler } from "@/components/panels/plan/plan-draft-sessions";
import { PlanSaveScheduler } from "@/components/panels/plan/plan-save-scheduler";
import { usePlanStore } from "@/stores/planStore";
import { PlanDraftSessions, makePlanDraftSessionsLayer } from "../planDraftSessionsLayer";

vi.mock("@/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/transport")>()),
  getTransport: () => mockTransport,
}));

const THREAD = "plan-save-lifecycle";
const READY_ID = "00000000-0000-4000-8000-000000000002";
const DRAFT_ID = "00000000-0000-4000-8000-000000000003";
const ready: PlanVersion = {
  id: READY_ID, threadId: THREAD, messageId: "message", version: 1, title: "Plan", contentMd: "Original",
  status: "ready", author: "agent", providerId: "codex", captureSource: "fence", baseVersionId: null,
  revision: 0, createdAt: "2026-10-09T00:00:00.000Z", updatedAt: "2026-10-09T00:00:00.000Z",
  acceptedAt: null, acceptedMessageId: null,
};

function saved(payload: PlanSaveVersion): PlanVersion {
  return { ...ready, id: payload.versionId, version: 2, status: "draft", author: "user", providerId: null,
    messageId: null, captureSource: "edit", baseVersionId: READY_ID, revision: 1, contentMd: payload.contentMd };
}

const releases: Array<() => Promise<void>> = [];
afterEach(async () => {
  cleanup();
  await Promise.all(releases.splice(0).map((release) => release()));
  vi.mocked(mockTransport.savePlanVersion).mockReset();
});

function setupRuntime() {
  const runtime: ManagedRuntime.ManagedRuntime<PlanDraftSessions | TestClock.TestClock, never> = ManagedRuntime.make(
    makePlanDraftSessionsLayer({ run: (program) => runner.run(program), start: (program) => runner.start(program) }, Effect.sleep)
      .pipe(Layer.provideMerge(TestClock.layer())),
  );
  const runner: BoundaryRunner<PlanDraftSessions | TestClock.TestClock> = makeBoundaryRunner(runtime);
  runtime.runSync(PlanDraftSessions);
  const clock = runtime.runSync(TestClock.testClockWith(Effect.succeed));
  releases.push(() => runtime.dispose());
  return { clock, advance: (ms: number) => runBoundary(clock.adjust(ms)), shutdown: () => runtime.dispose() };
}

function setupSave() {
  const lifecycle = setupRuntime();
  const saves: Array<{
    readonly payload: PlanSaveVersion;
    readonly resolve: (version: PlanVersion) => void;
    readonly reject: (cause: unknown) => void;
  }> = [];
  const versions: PlanVersion[] = [];
  const scheduler = new PlanSaveScheduler(THREAD, {
    save: (payload) => new Promise((resolve, reject) => saves.push({ payload, resolve, reject })),
    onVersion: (version) => versions.push(version),
    newId: () => DRAFT_ID,
    startTimeout: (ms, callback) => {
      const timer = setTimeout(callback, ms);
      return () => clearTimeout(timer);
    },
  });
  return { ...lifecycle, scheduler, saves, versions };
}

describe("plan save scope", () => {
  it("saves at 500ms, and a later edit restarts the quiet period", async () => {
    const { scheduler, saves, advance } = setupSave();
    scheduler.edit("First", ready);
    await advance(499);
    expect(saves).toEqual([]);
    await advance(1);
    expect(saves.map(({ payload }) => payload.contentMd)).toEqual(["First"]);
    saves[0].resolve(saved(saves[0].payload));
    await advance(0);

    scheduler.edit("Second", ready);
    await advance(300);
    scheduler.edit("Final", ready);
    await advance(499);
    expect(saves.map(({ payload }) => payload.contentMd)).toEqual(["First"]);
    await advance(1);
    expect(saves.map(({ payload }) => payload)).toEqual([
      { threadId: THREAD, versionId: DRAFT_ID, baseVersionId: READY_ID, baseRevision: 0, contentMd: "First" },
      { threadId: THREAD, versionId: DRAFT_ID, baseVersionId: READY_ID, baseRevision: 1, contentMd: "Final" },
    ]);
  });

  it("retries the identical save at 1/2/4/8 seconds and caps subsequent delays at 16 seconds", async () => {
    const { scheduler, saves, advance } = setupSave();
    scheduler.edit("Keep this payload", ready);
    scheduler.flush();
    const payload = saves[0].payload;
    for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000, 16_000]) {
      const count = saves.length;
      saves[count - 1].reject(new Error("Connection lost"));
      await advance(0);
      await advance(delay - 1);
      expect(saves).toHaveLength(count);
      await advance(1);
      expect(saves).toHaveLength(count + 1);
      expect(saves[count].payload).toBe(payload);
    }
    expect(saves.map(({ payload: sent }) => sent.contentMd)).toEqual(Array(7).fill("Keep this payload"));
  });

  it("flushes on PlanPanel unmount and still retries that thread's pending save", async () => {
    const { advance } = setupRuntime();
    const save = vi.mocked(mockTransport.savePlanVersion);
    save.mockRejectedValueOnce(new Error("Connection lost")).mockImplementation(async (payload) => saved(payload));
    usePlanStore.setState({ plansByThread: { [THREAD]: [ready] }, activeVersionByThread: {}, pendingImplementByThread: {} });
    const panel = render(<PlanPanel threadId={THREAD} />);
    const host = document.querySelector<HTMLElement>(".cm-editor");
    const editor = host ? EditorView.findFromDOM(host) : null;
    if (!editor) throw new Error("Plan editor is not mounted");
    act(() => editor.dispatch({ changes: { from: editor.state.doc.length, insert: " edited" }, userEvent: "input.type" }));
    const scheduler = planSaveScheduler(THREAD);

    panel.unmount();
    await advance(0);
    expect(save.mock.calls.map(([payload]) => payload.contentMd)).toEqual(["Original edited"]);
    await advance(999);
    expect(save.mock.calls).toHaveLength(1);
    await advance(1);

    expect(save.mock.calls.map(([payload]) => payload.contentMd)).toEqual(["Original edited", "Original edited"]);
    expect(planSaveScheduler(THREAD)).toBe(scheduler);
    expect(usePlanStore.getState().plansByThread[THREAD].at(-1)?.contentMd).toBe("Original edited");
  });

  it("cancels a pending debounce and closes save admission on renderer shutdown", async () => {
    const { scheduler, saves, clock, advance, shutdown } = setupSave();
    scheduler.edit("Pending", ready);
    await advance(100);
    await shutdown();
    expect(clock.stateUnsafe().sleeps).toEqual([]);
    const snapshot = scheduler.getSnapshot();
    scheduler.edit("After shutdown", ready);
    scheduler.flush();
    await advance(60_000);
    expect(saves).toEqual([]);
    expect(scheduler.getSnapshot()).toBe(snapshot);
  });

  it("cancels a pending retry on renderer shutdown", async () => {
    const { scheduler, saves, clock, advance, shutdown } = setupSave();
    scheduler.edit("Retry", ready);
    scheduler.flush();
    saves[0].reject(new Error("Connection lost"));
    await advance(0);
    await shutdown();
    expect(clock.stateUnsafe().sleeps).toEqual([]);
    await advance(60_000);
    expect(saves).toHaveLength(1);
  });

  it.each(["resolve", "reject"])("fences a late save %s after shutdown without changing state or notifying", async (outcome) => {
    const { scheduler, saves, versions, clock, advance, shutdown } = setupSave();
    scheduler.edit("In flight", ready);
    scheduler.flush();
    scheduler.edit("Newer pending text", ready);
    const notifications: string[] = [];
    scheduler.subscribe(() => notifications.push("changed"));
    const snapshot = scheduler.getSnapshot();
    await shutdown();
    expect(clock.stateUnsafe().sleeps).toEqual([]);
    if (outcome === "resolve") saves[0].resolve(saved(saves[0].payload));
    else saves[0].reject(new Error("Late connection loss"));
    await advance(60_000);

    expect(scheduler.getSnapshot()).toBe(snapshot);
    expect(versions).toEqual([]);
    expect(notifications).toEqual([]);
    expect(saves).toHaveLength(1);
  });
});
