// @vitest-environment jsdom
import { createMockWorkspace } from "@mcode/contracts/testing";
import type { BrowserAutomationRequest, BrowserAutomationResponse } from "@mcode/contracts/models/browser-automation";
import { makeBoundaryRunner, runBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Effect, Layer, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockTransport } from "@/__tests__/mocks/transport";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useBrowserAutomationStore, browserAutomationRequestKey, browserAutomationTargetKey } from "@/features/preview/automation/browserAutomationStore";
import { createBrowserAutomationBootstrapLifecycle, type BrowserAutomationBootstrapLifecycleState } from "@/features/preview/automation/browserAutomationHostLifecycle";
import { BrowserSessionDriver } from "@/features/preview/automation/services/browserSessionDriver";
import { BrowserAutomationHosts, makeBrowserAutomationHostLayer } from "../browserAutomationHostLayer";

vi.mock("@/transport", () => ({ getTransport: () => mockTransport }));

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(cleanups.splice(0).map((cleanup) => cleanup())); });

async function setup(execute: (request: BrowserAutomationRequest) => Promise<BrowserAutomationResponse> = async () => { throw new Error("Target unavailable"); }, controlEpoch?: number) {
  const runtime: ManagedRuntime.ManagedRuntime<BrowserAutomationHosts | TestClock.TestClock, never> = ManagedRuntime.make(
    makeBrowserAutomationHostLayer({ run: (program) => runner.run(program), start: (program) => runner.start(program) })
      .pipe(Layer.provideMerge(TestClock.layer())),
  );
  const runner: BoundaryRunner<BrowserAutomationHosts | TestClock.TestClock> = makeBoundaryRunner(runtime);
  const clock = runtime.runSync(TestClock.testClockWith(Effect.succeed));
  const host = runtime.runSync(BrowserAutomationHosts).create({
    register: async () => ({ hostId: "host", generation: 1, desktopInstanceId: "desktop" }),
    heartbeat: async () => {}, onLeaseChanged: () => {}, retryDelayMs: 1_000,
  });
  cleanups.push(() => runtime.dispose());
  await host.start();
  useWorkspaceStore.setState({ workspaces: [createMockWorkspace({ id: "workspace" })] });
  useBrowserAutomationStore.setState({ liveTargets: new Map(), controllers: new Map(), pendingAgentOpens: new Map() });
  vi.mocked(mockTransport.respondToBrowserAutomationRequest).mockClear().mockResolvedValue(undefined);
  const state: BrowserAutomationBootstrapLifecycleState = {
    inFlight: new Map(), requestAbort: new Map(), cancelled: new Set(), bootstrapPending: new Set(),
    bootstrapAbort: new Map(), bootstrapRequest: new Map(), agentOpenTabs: new Map(), persistentWebTabs: new Map(),
  };
  const projections: number[] = [];
  const targetKeys: string[] = [];
  const adapter = { execute: (dispatch: { readonly request: BrowserAutomationRequest }) => execute(dispatch.request) };
  const driver = new BrowserSessionDriver({
    web: adapter, electron: adapter, isElectron: () => false,
    getControlRevision: (dispatch) => useBrowserAutomationStore.getState().controllers.get(
      browserAutomationTargetKey(dispatch.scope.workspaceId, dispatch.target.threadId, dispatch.target.tabId),
    )?.controlEpoch ?? 0,
    onLifecycleChange: (tabs) => { projections.push(tabs.length); },
  });
  const lifecycle = createBrowserAutomationBootstrapLifecycle({
    bridge: undefined, sessionDriver: driver, state, getLease: () => host.currentLease, getSupervisor: () => host,
    getBackgroundScopes: () => [], setCurrentBackgroundScopes: () => {}, setRenderedBackgroundScopes: () => {},
    setHostedScopeIds: () => {}, isScopeBusy: () => false,
    addPersistentWebTab: (tab) => {
      const key = browserAutomationTargetKey(tab.workspaceId, tab.threadId, tab.tabId);
      targetKeys.push(key);
      state.persistentWebTabs.set(key, tab);
      useBrowserAutomationStore.getState().registerTarget(tab.workspaceId, tab.threadId, tab.tabId);
      if (controlEpoch !== undefined) useBrowserAutomationStore.getState().setControllerForTarget(tab.workspaceId, tab.threadId, tab.tabId, {
        tabId: tab.tabId, controller: "human", controlEpoch,
      });
    },
    removePersistentWebTab: (workspaceId, threadId, tabId) => {
      state.persistentWebTabs.delete(browserAutomationTargetKey(workspaceId, threadId, tabId));
      useBrowserAutomationStore.getState().unregisterTarget(workspaceId, threadId, tabId);
    },
  });
  const request: Extract<BrowserAutomationRequest, { operation: "open" }> = {
    contractVersion: 1, workspaceId: "workspace", threadId: "thread", providerSessionId: "session", providerInstanceId: "instance",
    requestId: "open", sequence: 1, deadline: 1_000, expectedControlEpoch: 0, operation: "open", args: { activate: false, idempotencyKey: "open-key" },
  };
  return {
    host, state, lifecycle, request, projections, targetKeys,
    emit: (generation = 1) => lifecycle({ hostId: "host", generation, request }),
    advance: (ms: number) => runBoundary(clock.adjust(ms)),
    responses: vi.mocked(mockTransport.respondToBrowserAutomationRequest),
  };
}

describe("lease-owned browser bootstrap", () => {
  it("ignores a stale generation without reserving or responding", async () => {
    const fixture = await setup();
    fixture.emit(0);
    await fixture.advance(1_000);
    expect(fixture.state.bootstrapPending.size).toBe(0);
    expect(fixture.state.persistentWebTabs.size).toBe(0);
    expect(fixture.responses.mock.calls).toEqual([]);
  });

  it("reserves bootstrap correlation before its first yield", async () => {
    const fixture = await setup();
    fixture.emit();
    fixture.emit();
    const key = browserAutomationRequestKey("open", 1);
    expect([...fixture.state.bootstrapPending]).toEqual([key]);
    expect([...fixture.state.bootstrapRequest.keys()]).toEqual([key]);
    expect(fixture.host.hasRequest(fixture.host.currentLease!, key)).toBe(true);
    fixture.host.cancelRequest(key);
    await fixture.advance(0);
    expect([...fixture.state.bootstrapPending]).toEqual([]);
  });

  it("releases a failed open's session and removes its target scope", async () => {
    const fixture = await setup();
    fixture.emit();
    await vi.waitFor(() => expect(fixture.responses.mock.calls).toHaveLength(1));
    await fixture.advance(0);
    expect(fixture.responses.mock.calls[0]?.[2]).toMatchObject({ ok: false, error: { code: "TAB_UNAVAILABLE" } });
    expect(fixture.state.persistentWebTabs.size).toBe(0);
    expect(fixture.state.agentOpenTabs.size).toBe(0);
    expect(fixture.state.bootstrapPending.size).toBe(0);
    expect(fixture.projections.at(-1)).toBe(0);
    const count = fixture.projections.length;
    expect(fixture.targetKeys).toHaveLength(1);
    fixture.host.closeTarget(fixture.targetKeys[0]!);
    fixture.host.stop();
    await fixture.advance(0);
    expect(fixture.projections).toHaveLength(count);
  });

  it("reports the broker deadline and cleans up a hung target open", async () => {
    const fixture = await setup(() => new Promise(() => {}));
    fixture.emit();
    await vi.waitFor(() => expect(fixture.state.inFlight.size).toBe(1));
    await fixture.advance(999);
    expect(fixture.responses.mock.calls).toEqual([]);
    await fixture.advance(1);
    expect(fixture.responses.mock.calls[0]?.[2]).toMatchObject({ ok: false, error: { code: "DEADLINE_EXCEEDED" } });
    expect(fixture.state.persistentWebTabs.size).toBe(0);
    expect(fixture.state.bootstrapPending.size).toBe(0);
  });

  it("rejects a stale control epoch before executing the target open", async () => {
    const executed: string[] = [];
    const fixture = await setup(async (request) => { executed.push(request.requestId); throw new Error("Unexpected execution"); }, 2);
    fixture.emit();
    await vi.waitFor(() => expect(fixture.responses.mock.calls).toHaveLength(1));
    await fixture.advance(0);
    expect(executed).toEqual([]);
    expect(fixture.responses.mock.calls[0]?.[2]).toMatchObject({ ok: false, error: { code: "STALE_CONTROL_EPOCH" } });
    expect(fixture.state.persistentWebTabs.size).toBe(0);
  });
});
