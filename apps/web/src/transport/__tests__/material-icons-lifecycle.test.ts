// @vitest-environment jsdom
import { makeBoundaryRunner, runBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Effect, Layer, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import { Package } from "lucide-react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveIconByName } from "@/lib/material-icons";
import { conversationHydration } from "../conversationHydrationLayer";
import { draftSubmissions } from "../draftSubmissionsLayer";
import { disposeTransport, initTransport } from "../index";
import { MaterialIcons, makeMaterialIconsLayer } from "../materialIconsLayer";
import { planDraftSessions } from "../planDraftSessionsLayer";
import { pullRequestSavedCopySync } from "../pullRequestSavedCopySyncLayer";
import { shikiWorkers } from "../shikiWorkerLayer";

// Keep real renderer composition and replace only its clock.
vi.mock("effect", async (importOriginal) => {
  const actual = await importOriginal<typeof import("effect")>();
  return { ...actual, ManagedRuntime: { ...actual.ManagedRuntime, make: vi.fn(actual.ManagedRuntime.make) } };
});

const releases: Array<() => Promise<void>> = [];
let advanceRenderer: (milliseconds: number) => Promise<void>;

beforeEach(async () => {
  const actual = await vi.importActual<typeof import("effect")>("effect");
  vi.mocked(ManagedRuntime.make).mockImplementation((layer, options) => {
    const runtime = actual.ManagedRuntime.make(layer.pipe(Layer.provideMerge(TestClock.layer())), options);
    const clock = runtime.runSync(TestClock.testClockWith(Effect.succeed));
    advanceRenderer = (milliseconds) => runBoundary(clock.adjust(milliseconds));
    return runtime;
  });
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = vi.fn(() => "blob:owned-icon");
    static revokeObjectURL = vi.fn();
  });
});

afterEach(async () => {
  await disposeTransport();
  await Promise.all(releases.splice(0).map((release) => release()));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setup() {
  const runtime: ManagedRuntime.ManagedRuntime<MaterialIcons | TestClock.TestClock, never> = ManagedRuntime.make(
    makeMaterialIconsLayer({ run: (program) => runner.run(program), start: (program) => runner.start(program) }, Effect.sleep)
      .pipe(Layer.provideMerge(TestClock.layer())),
  );
  const runner: BoundaryRunner<MaterialIcons | TestClock.TestClock> = makeBoundaryRunner(runtime);
  runtime.runSync(MaterialIcons);
  const clock = runtime.runSync(TestClock.testClockWith(Effect.succeed));
  releases.push(() => runtime.dispose());
  return { advance: (milliseconds: number) => runBoundary(clock.adjust(milliseconds)), shutdown: () => runtime.dispose(), clock };
}

function pending<A>() {
  let resolve: (value: A) => void = () => {};
  const promise = new Promise<A>((accept) => { resolve = accept; });
  return { promise, resolve };
}

function svgResponse() {
  return new Response("<svg/>", { headers: { "Content-Type": "image/svg+xml" } });
}

class RendererSocket {
  static readonly OPEN = 1;
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() {
    queueMicrotask(() => { this.readyState = RendererSocket.OPEN; this.onopen?.(); });
  }
  send(data: string): void {
    const request: { id: number; method: string } = JSON.parse(data);
    if (request.method === "terminal.capabilities") queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({
      id: request.id,
      result: { contractVersion: 0, backend: "legacy", publicFrameVersion: 0, recovery: { replay: true, checkpoint: true, gap: true } },
    }) }));
  }
  close(): void { this.readyState = 3; this.onclose?.({ code: 1000 }); }
}

describe("material icon and renderer lifetime", () => {
  it("returns the existing fallback at 5000ms, never at 4999ms, when fetch never answers", async () => {
    const { advance, clock } = setup();
    const response = pending<Response>();
    const fetchIcon = vi.fn<typeof fetch>().mockReturnValue(response.promise);
    vi.stubGlobal("fetch", fetchIcon);
    let settled = false;
    const loading = resolveIconByName("bun", Package, "dark").then((result) => { settled = true; return result; });
    await advance(4_999);
    expect(settled).toBe(false);
    expect(fetchIcon.mock.calls[0][1]?.signal?.aborted).toBe(false);
    await advance(1);
    expect(await loading).toEqual({ type: "lucide", icon: Package });
    expect(fetchIcon.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(clock.stateUnsafe().sleeps).toEqual([]);
    expect(await resolveIconByName("bun", Package, "dark")).toEqual({ type: "lucide", icon: Package });
    expect(fetchIcon).toHaveBeenCalledTimes(1);
  });

  it("aborts a load during its blob read, revokes owned URLs once and fences late cache writes", async () => {
    const { advance, shutdown, clock } = setup();
    const blob = pending<Blob>();
    const lateResponse = svgResponse();
    vi.spyOn(lateResponse, "blob").mockReturnValue(blob.promise);
    const fetchIcon = vi.fn<typeof fetch>().mockResolvedValueOnce(svgResponse()).mockResolvedValueOnce(lateResponse);
    vi.stubGlobal("fetch", fetchIcon);
    expect(await resolveIconByName("bun", Package, "dark")).toEqual({ type: "image", url: "blob:owned-icon" });
    const loading = resolveIconByName("docker", Package, "dark");
    await advance(0);
    expect(lateResponse.blob).toHaveBeenCalledTimes(1);
    await shutdown();
    expect(await loading).toEqual({ type: "lucide", icon: Package });
    expect(fetchIcon.mock.calls[1][1]?.signal?.aborted).toBe(true);
    expect(vi.mocked(URL.revokeObjectURL).mock.calls).toEqual([["blob:owned-icon"]]);
    blob.resolve(new Blob(["<svg/>"], { type: "image/svg+xml" }));
    await advance(0);
    expect(await resolveIconByName("docker", Package, "dark")).toEqual({ type: "lucide", icon: Package });
    expect(await resolveIconByName("bun", Package, "dark")).toEqual({ type: "lucide", icon: Package });
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    expect(fetchIcon).toHaveBeenCalledTimes(2);
    expect(clock.stateUnsafe().sleeps).toEqual([]);
    await shutdown();
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
  });

  it("one renderer shutdown releases all six feature owners exactly once and a second is a no-op", async () => {
    vi.stubGlobal("WebSocket", RendererSocket);
    vi.stubGlobal("desktopBridge", { getServerUrl: async () => ({ url: "ws://fixture.invalid", ipcPath: "" }) });
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(svgResponse()));
    await initTransport();
    const released: string[] = [];
    const waiters = new Set<() => void>();
    const deleteWaiter = vi.spyOn(waiters, "delete");
    const hydration = conversationHydration().openHydratorOwner();
    const waiting = hydration.wait(waiters, 10_000);
    planDraftSessions().subscribe(() => () => { released.push("plans"); });
    draftSubmissions().watchHolds(() => () => { released.push("drafts"); });
    pullRequestSavedCopySync().install({
      detail: () => () => { released.push("saved detail"); },
      code: () => () => { released.push("saved code"); },
      viewer: () => () => { released.push("saved viewer"); },
      initialize: () => {}, reset: () => {},
    });
    shikiWorkers().own(() => { released.push("shiki"); });
    expect(await resolveIconByName("bun", Package, "dark")).toEqual({ type: "image", url: "blob:owned-icon" });
    expect(waiters.size).toBe(1);
    await disposeTransport();
    await waiting;
    await advanceRenderer(10_000);
    expect(hydration.closed).toBe(true);
    expect(waiters.size).toBe(0);
    expect(deleteWaiter).toHaveBeenCalledTimes(1);
    expect(released.sort()).toEqual(["drafts", "plans", "saved code", "saved detail", "saved viewer", "shiki"]);
    expect(vi.mocked(URL.revokeObjectURL).mock.calls).toEqual([["blob:owned-icon"]]);
    await disposeTransport();
    expect(deleteWaiter).toHaveBeenCalledTimes(1);
    expect(released).toHaveLength(6);
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
  });
});
