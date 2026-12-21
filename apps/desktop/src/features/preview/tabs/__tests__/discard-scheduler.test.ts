import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Effect, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import { makeBoundaryRunner, runBoundary, startBoundary } from "@mcode/shared/effect";

const {
  findAdoptedWebContentsForWindow,
  requestRendererSurfaceDiscard,
} = vi.hoisted(() => ({
  findAdoptedWebContentsForWindow: vi.fn((): { getURL(): string } | null => null),
  requestRendererSurfaceDiscard: vi.fn(() => true),
}));

vi.mock("electron", () => ({ BrowserWindow: class {} }));
vi.mock("@mcode/shared", () => ({
  getMcodeDir: () => "Z:\\missing-mcode-test-dir",
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../surfaces/registry.js", () => ({
  findAdoptedWebContentsForWindow,
  requestRendererSurfaceDiscard,
}));
vi.mock("../../navigation/local-file.js", () => ({
  validateResumeUrl: vi.fn(async (url: string | null) => url),
}));
vi.mock("../../navigation/policy.js", () => ({
  isAllowedPreviewUrl: vi.fn(() => true),
}));

import {
  clearDiscardTimers,
  onPreviewHidden,
  onPreviewVisible,
  runDiscardSweep,
} from "../discard-scheduler.js";
import {
  getSession,
  previewTabScopeKey,
  sessions,
  type PreviewSession,
} from "../../state/window-session.js";
import { validateResumeUrl } from "../../navigation/local-file.js";

const window = {
  id: 7,
  isDestroyed: () => false,
  webContents: { isDestroyed: () => false, send: vi.fn() },
};

const runner = { run: runBoundary, start: startBoundary };

function session(): PreviewSession {
  const current = getSession(window as never);
  current.workspaceId = "workspace-A";
  current.lastPreviewThreadId = "thread-A";
  return current;
}

beforeEach(() => {
  vi.useFakeTimers();
  requestRendererSurfaceDiscard.mockClear();
  findAdoptedWebContentsForWindow.mockClear();
  sessions.clear();
});

afterEach(() => {
  const current = sessions.get(window.id);
  if (current) clearDiscardTimers(current);
  sessions.clear();
  vi.useRealTimers();
});

describe("Preview Memory Saver scheduler", () => {
  it("cancels a hidden discard when Preview becomes visible again", () => {
    const current = session();

    onPreviewVisible(window as never, current, runner);
    expect(current.discardSweepTimer).not.toBeNull();

    onPreviewHidden(window as never, current, runner);
    expect(current.discardSweepTimer).toBeNull();
    expect(current.discardHiddenTimer).not.toBeNull();

    onPreviewVisible(window as never, current, runner);
    expect(current.discardHiddenTimer).toBeNull();
    expect(current.discardSweepTimer).not.toBeNull();
  });

  it("requests deterministic exact-tab discards without destroying guests", async () => {
    const current = session();
    current.tabsByThread.set(previewTabScopeKey("workspace-A", "thread-A"), {
      threadId: "thread-A",
      activeTabId: "tab-newest",
      tabs: [
        { id: "tab-newest", threadId: "thread-A", resumeUrl: null, title: null, faviconUrl: null, lastActiveAt: 400, rendererSurfaceGeneration: 4 },
        { id: "tab-second", threadId: "thread-A", resumeUrl: null, title: null, faviconUrl: null, lastActiveAt: 300, rendererSurfaceGeneration: 3 },
        { id: "tab-oldest", threadId: "thread-A", resumeUrl: null, title: null, faviconUrl: null, lastActiveAt: 100, rendererSurfaceGeneration: 1 },
        { id: "tab-older", threadId: "thread-A", resumeUrl: null, title: null, faviconUrl: null, lastActiveAt: 200, rendererSurfaceGeneration: 2 },
      ],
    });

    vi.setSystemTime(100_000);
    await runDiscardSweep(window as never, current, false, {
      maxWarm: 2,
      bgIdleMs: 30_000,
      hiddenIdleMs: 1_000,
    }, runner);

    expect(requestRendererSurfaceDiscard.mock.calls).toEqual([
      [window, "workspace-A", "thread-A", "tab-older"],
      [window, "workspace-A", "thread-A", "tab-oldest"],
    ]);
    expect(current.discardSweepInProgress).toBe(false);
  });
});

function warmSession(): PreviewSession {
  const current = session();
  current.tabsByThread.set(previewTabScopeKey("workspace-A", "thread-A"), {
    threadId: "thread-A",
    activeTabId: "tab-3",
    tabs: Array.from({ length: 4 }, (_, index) => ({
      id: `tab-${index}`, threadId: "thread-A", resumeUrl: null, title: null,
      faviconUrl: null, lastActiveAt: index, rendererSurfaceGeneration: index + 1,
    })),
  });
  return current;
}

describe("Effect discard lifetime", () => {
  beforeEach(() => {
    // TestClock controls discard time; Effect still needs its host scheduler to run.
    vi.useRealTimers();
  });

  it("uses the test clock for visible idle age and stops every timer on window disposal", async () => {
    const runtime = ManagedRuntime.make(TestClock.layer());
    const runner = makeBoundaryRunner(runtime);
    try {
      await runner.run(Effect.void);
      await runner.run(TestClock.adjust(1_000));
      const current = warmSession();
      onPreviewVisible(window as never, current, runner);
      await runner.run(TestClock.adjust(299_999));
      expect(requestRendererSurfaceDiscard.mock.calls).toEqual([]);
      await runner.run(TestClock.adjust(1));
      expect(requestRendererSurfaceDiscard.mock.calls).toEqual([
        [window, "workspace-A", "thread-A", "tab-0"],
        [window, "workspace-A", "thread-A", "tab-1"],
        [window, "workspace-A", "thread-A", "tab-2"],
      ]);
      clearDiscardTimers(current);
      await runner.run(TestClock.adjust(600_000));
      expect(requestRendererSurfaceDiscard.mock.calls).toHaveLength(3);
      expect(await runner.run(TestClock.testClockWith((clock) => Effect.sync(() => clock.stateUnsafe().sleeps)))).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it("cancels the hidden delay on visibility and trims only the idle overflow tab", async () => {
    const runtime = ManagedRuntime.make(TestClock.layer());
    const runner = makeBoundaryRunner(runtime);
    try {
      await runner.run(Effect.void);
      await runner.run(TestClock.adjust(1_000));
      const current = warmSession();
      onPreviewHidden(window as never, current, runner);
      await runner.run(TestClock.adjust(59_999));
      expect(requestRendererSurfaceDiscard.mock.calls).toEqual([]);
      onPreviewVisible(window as never, current, runner);
      await runner.run(TestClock.adjust(1));
      expect(requestRendererSurfaceDiscard.mock.calls).toEqual([]);
      onPreviewHidden(window as never, current, runner);
      await runner.run(TestClock.adjust(60_000));
      expect(requestRendererSurfaceDiscard.mock.calls).toEqual([
        [window, "workspace-A", "thread-A", "tab-0"],
      ]);
      expect(current.tabsByThread.get(previewTabScopeKey("workspace-A", "thread-A"))?.tabs[3]?.lastActiveAt).toBe(61_000);
      await runner.run(TestClock.adjust(120_000));
      expect(requestRendererSurfaceDiscard.mock.calls).toHaveLength(1);
    } finally {
      await runtime.dispose();
    }
  });

  it("interrupts an in-flight sweep before a late URL validation can update or discard its tab", async () => {
    const runtime = ManagedRuntime.make(TestClock.layer());
    const runner = makeBoundaryRunner(runtime);
    let finishValidation: (url: string | null) => void = () => {};
    const validation = new Promise<string | null>((resolve) => { finishValidation = resolve; });
    vi.mocked(validateResumeUrl).mockReturnValueOnce(validation);
    findAdoptedWebContentsForWindow.mockReturnValue({ getURL: () => "https://example.com/late" });
    try {
      await runner.run(Effect.void);
      await runner.run(TestClock.adjust(1_000));
      const current = warmSession();
      onPreviewHidden(window as never, current, runner);
      await runner.run(TestClock.adjust(60_000));
      expect(current.discardSweepInProgress).toBe(true);
      clearDiscardTimers(current);
      expect(current.discardSweepInProgress).toBe(false);
      finishValidation("https://example.com/late");
      await runner.run(Effect.promise(() => validation));
      expect(requestRendererSurfaceDiscard.mock.calls).toEqual([]);
      expect(current.tabsByThread.get(previewTabScopeKey("workspace-A", "thread-A"))?.tabs[0]?.resumeUrl).toBeNull();
    } finally {
      finishValidation(null);
      await runtime.dispose();
      findAdoptedWebContentsForWindow.mockReturnValue(null);
    }
  });
});
