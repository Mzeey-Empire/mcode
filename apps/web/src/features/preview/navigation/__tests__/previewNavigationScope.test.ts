// @vitest-environment jsdom
import { createMockThread, createMockWorkspace } from "@mcode/contracts/testing";
import { makeBoundaryRunner, runBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Effect, Layer, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { BrowserSurfaceWaitOwners, makeBrowserSurfaceHostLayer } from "@/transport/browserSurfaceHostLayer";
import type { PreviewSurfaceBridge } from "@/transport/desktop-bridge";
import { BrowserSurfaceHost, type BrowserSurfaceIdentity } from "../../browser-surfaces/BrowserSurfaceHost";
import { ElectronWebviewBrowserSurfaceAdapter } from "../../browser-surfaces/ElectronWebviewBrowserSurfaceAdapter";
import { openUrlInPreview } from "../open-url-in-preview";
import { closePreviewNavigationSessions, previewNavigationSession } from "../previewNavigationSession";

const identity: BrowserSurfaceIdentity = {
  workspaceId: "11111111-1111-4111-8111-111111111111", scope: { kind: "thread", id: "thread" }, tabId: "tab",
};
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  closePreviewNavigationSessions();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  Reflect.deleteProperty(window, "desktopBridge");
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function setup() {
  const runtime: ManagedRuntime.ManagedRuntime<BrowserSurfaceWaitOwners | TestClock.TestClock, never> = ManagedRuntime.make(
    makeBrowserSurfaceHostLayer({ run: (program) => runner.run(program), start: (program) => runner.start(program) })
      .pipe(Layer.provideMerge(TestClock.layer())),
  );
  const runner: BoundaryRunner<BrowserSurfaceWaitOwners | TestClock.TestClock> = makeBoundaryRunner(runtime);
  runtime.runSync(BrowserSurfaceWaitOwners);
  const clock = runtime.runSync(TestClock.testClockWith(Effect.succeed));
  cleanups.push(() => runtime.dispose());
  const bridge = {
    prepare: vi.fn<PreviewSurfaceBridge["prepare"]>().mockResolvedValue({ ok: true }),
    adopt: vi.fn<PreviewSurfaceBridge["adopt"]>().mockResolvedValue({ ok: false, error: "guest-not-found" }),
    navigate: vi.fn<PreviewSurfaceBridge["navigate"]>().mockResolvedValue({ ok: true }),
    release: vi.fn<PreviewSurfaceBridge["release"]>().mockResolvedValue({ ok: true }),
    hidden: vi.fn<PreviewSurfaceBridge["hidden"]>().mockResolvedValue({ ok: true }),
    onPopupRequested: vi.fn(() => () => undefined),
    onDiscardRequested: vi.fn(() => () => undefined),
  } satisfies PreviewSurfaceBridge;
  const host = new BrowserSurfaceHost({
    adapterFactory: (surface, generation) => new ElectronWebviewBrowserSurfaceAdapter(surface, generation, { bridge, root: document.body }),
  });
  cleanups.push(async () => host.disposeHost());
  const resolveNavigation = vi.fn(async (url: string) => ({ ok: true, url }));
  const open = vi.fn(async () => ({ ok: true, data: { tabId: "tab" } }));
  Object.defineProperty(window, "desktopBridge", {
    configurable: true,
    value: { preview: { resolveNavigation, tabs: { list: async () => ({ ok: true, data: { tabs: [], activeTabId: null } }), open } } },
  });
  useWorkspaceStore.setState({
    workspaces: [createMockWorkspace({ id: identity.workspaceId, path: "F:/fixture" })],
    threads: [createMockThread({ id: "thread", workspace_id: identity.workspaceId })],
  });
  return { runtime, host, bridge, resolveNavigation, open, advance: (milliseconds: number) => runBoundary(clock.adjust(milliseconds)) };
}

describe("Preview navigation scope", () => {
  it("sends no late open from a navigation session replaced while resolving", async () => {
    const { resolveNavigation, open, advance } = setup();
    let finish = (_result: { ok: boolean; url: string }): void => undefined;
    resolveNavigation.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    openUrlInPreview({ url: "https://old.example", threadId: "thread" });
    await advance(0);
    expect(resolveNavigation).toHaveBeenCalledWith("https://old.example", "F:/fixture");
    previewNavigationSession(identity.workspaceId, "thread").close();
    openUrlInPreview({ url: "https://new.example", threadId: "thread" });
    finish({ ok: true, url: "https://old.example" });
    await advance(0);
    expect(open.mock.calls).toEqual([["thread", identity.workspaceId, { activate: true, initialAddress: "https://new.example" }]]);
  });

  it("cancels a pending open when its Preview surface closes before mounting", async () => {
    const { host, resolveNavigation, open, advance } = setup();
    openUrlInPreview({ url: "https://closed.example", threadId: "thread" });
    host.dispose(identity);
    await advance(1);
    expect(resolveNavigation.mock.calls).toEqual([]);
    expect(open.mock.calls).toEqual([]);
  });

  it("applies no discovery result when renderer shutdown interrupts the retry sleep", async () => {
    const { runtime, host, bridge, advance } = setup();
    host.ensure(identity, { address: "https://pending.example" });
    await advance(0);
    expect(bridge.adopt).toHaveBeenCalledTimes(1);
    await runtime.dispose();
    bridge.adopt.mockResolvedValue({ ok: true });
    await advance(50);
    expect(bridge.adopt).toHaveBeenCalledTimes(1);
    expect(bridge.navigate.mock.calls).toEqual([]);
    expect(host.getSnapshot(identity)?.phase).toBeUndefined();
  });

  it("publishes today's error state when a navigation reaches the attachment deadline", async () => {
    const { host, bridge, advance } = setup();
    host.ensure(identity, { address: "https://pending.example" });
    await advance(29_999);
    expect(host.getSnapshot(identity)?.phase).toBe("loading");
    await advance(1);
    expect(host.getSnapshot(identity)).toMatchObject({ phase: "error", mainFrameError: "Preview is unavailable" });
    expect(bridge.navigate.mock.calls).toEqual([]);
  });
});
