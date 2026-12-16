// @vitest-environment jsdom
import * as NodeBuffer from "node:buffer";
import { BROWSER_AUTOMATION_CONTRACT_VERSION, type BrowserAutomationHostDispatch, type BrowserAutomationResponse } from "@mcode/contracts/models/browser-automation";
import { makeBoundaryRunner, runBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { renderHook } from "@testing-library/react";
import { Clock, Effect, Layer, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import { useEffect, useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserAutomationHosts, makeBrowserAutomationHostLayer } from "@/transport/browserAutomationHostLayer";
import { BrowserAutomationRecorder } from "../browserAutomationRecorder";
import { useBrowserAutomationRecorder } from "../useBrowserAutomationRecorder";

class Encoder {
  static instances: Encoder[] = [];
  static isTypeSupported() { return true; }
  state: RecordingState = "inactive";
  ondataavailable: ((event: BlobEvent) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  stop = vi.fn(() => { this.state = "inactive"; });
  constructor() { Encoder.instances.push(this); }
  start() { this.state = "recording"; }
  finish() {
    this.ondataavailable?.(new BlobEvent("dataavailable", { data: new globalThis.Blob(["final"], { type: "video/webm" }) }));
    this.onstop?.();
  }
}

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function setup(recorder = new BrowserAutomationRecorder()) {
  vi.stubGlobal("Blob", NodeBuffer.Blob);
  vi.stubGlobal("BlobEvent", class extends Event {
    readonly data: globalThis.Blob;
    constructor(type: string, init: BlobEventInit) { super(type); this.data = init.data; }
  });
  vi.stubGlobal("MediaRecorder", Encoder);
  Encoder.instances = [];
  vi.stubGlobal("MediaStreamTrack", class { stop = vi.fn(); });
  const stops = [new MediaStreamTrack(), new MediaStreamTrack()];
  const tracks = stops.map((track) => vi.mocked(track.stop));
  vi.stubGlobal("MediaStream", class { getTracks() { return stops; } });
  const stream = new MediaStream();
  const getUserMedia = vi.fn(async () => stream);
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  const runtime: ManagedRuntime.ManagedRuntime<BrowserAutomationHosts | TestClock.TestClock, never> = ManagedRuntime.make(
    makeBrowserAutomationHostLayer({ run: (program) => runner.run(program), start: (program) => runner.start(program) })
      .pipe(Layer.provideMerge(TestClock.layer())),
  );
  const runner: BoundaryRunner<BrowserAutomationHosts | TestClock.TestClock> = makeBoundaryRunner(runtime);
  cleanups.push(() => runtime.dispose(), () => recorder.dispose());
  const now = runtime.runSync(Clock.currentTimeMillis);
  vi.spyOn(Date, "now").mockReturnValue(now);
  const clock = runtime.runSync(TestClock.testClockWith(Effect.succeed));
  const advance = (ms: number) => runBoundary(clock.adjust(ms));
  const bridge = {
    getMediaSourceId: async () => ({ ok: true, mediaSourceId: "source", expiresAt: now + 60_000 }),
    setRecordingCursor: async () => true,
  } satisfies Parameters<BrowserAutomationRecorder["start"]>[1];
  const host = runtime.runSync(BrowserAutomationHosts).create({
    register: async () => ({ hostId: "host", generation: 1, desktopInstanceId: "desktop" }),
    heartbeat: async () => {}, onLeaseChanged: () => {}, retryDelayMs: 1_000,
  });
  await host.start();
  const responses: BrowserAutomationResponse[] = [];
  let sequence = 0;
  const request = (operation: "recordingStart" | "recordingStop", activeRecorder = recorder) => {
    const current = ++sequence;
    const key = `recording:${current}`;
    const controller = new AbortController();
    const dispatch = {
      scope: { workspaceId: "workspace", threadId: "thread", providerSessionId: "session", providerInstanceId: "instance" },
      connection: { desktopInstanceId: "desktop", windowId: 1, connectionGeneration: 1, targetGeneration: 1 },
      target: { desktopInstanceId: "desktop", windowId: 1, connectionGeneration: 1, threadId: "thread", tabId: "tab", targetGeneration: 1, active: true, focused: true, lastUsedAt: 1 },
      request: {
        contractVersion: BROWSER_AUTOMATION_CONTRACT_VERSION,
        workspaceId: "workspace", threadId: "thread", providerSessionId: "session", providerInstanceId: "instance",
        requestId: key, sequence: current, deadline: now + 60_000, expectedControlEpoch: 0,
        ...(operation === "recordingStart"
          ? { operation, args: { maxDurationMs: 60_000 } }
          : { operation, args: {} }),
      },
    } satisfies BrowserAutomationHostDispatch;
    host.startRequest(host.currentLease!, key, controller, () => Effect.promise(() => operation === "recordingStart"
      ? activeRecorder.start(dispatch, bridge, controller.signal)
      : activeRecorder.stop(dispatch, controller.signal)).pipe(Effect.tap((response) => Effect.sync(() => { responses.push(response); }))),
    () => {}, { key: "target", releaseSession: () => {} });
    return key;
  };
  return { host, request, responses, advance, getUserMedia, stream, tracks };
}

describe("scoped browser recording", () => {
  it("stops every track of a stream acquired after request closure without creating an encoder", async () => {
    const { host, request, responses, advance, getUserMedia, stream, tracks } = await setup();
    let deliver!: (stream: MediaStream) => void;
    getUserMedia.mockReturnValueOnce(new Promise((resolve) => { deliver = resolve; }));
    const key = request("recordingStart");
    await advance(0);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    host.cancelRequest(key);
    await advance(0);
    deliver(stream);
    await advance(0);
    expect(tracks.map((stop) => stop.mock.calls.length)).toEqual([1, 1]);
    expect(Encoder.instances).toEqual([]);
    expect(responses).toEqual([]);
  });

  it("closing a target stops its active recording and discards late chunks without publishing", async () => {
    const { host, request, responses, advance, tracks } = await setup();
    request("recordingStart");
    await advance(0);
    expect(responses).toMatchObject([{ ok: true, result: { operation: "recordingStart" } }]);
    const encoder = Encoder.instances[0]!;
    host.closeTarget("target");
    await advance(0);
    encoder.finish();
    await advance(1_000);
    expect(encoder.stop).toHaveBeenCalledTimes(1);
    expect(tracks.map((stop) => stop.mock.calls.length)).toEqual([1, 1]);
    expect(encoder.ondataavailable).toBeNull();
    expect(encoder.onstop).toBeNull();
    expect(responses).toHaveLength(1);
  });

  it("waits for the final encoder chunk before returning the unchanged WebM payload", async () => {
    const { request, responses, advance } = await setup();
    request("recordingStart");
    await advance(0);
    request("recordingStop");
    await advance(499);
    expect(responses).toHaveLength(1);
    Encoder.instances[0]!.finish();
    await advance(0);
    expect(responses[1]).toMatchObject({ ok: true, result: { operation: "recordingStop", dataBase64: "ZmluYWw=", mediaType: "video/webm", truncation: { truncated: false, originalCount: 5 } } });
  });

  it("bounds a silent encoder stop at exactly one second", async () => {
    const { request, responses, advance, tracks } = await setup();
    request("recordingStart");
    await advance(0);
    request("recordingStop");
    await advance(999);
    expect(responses).toHaveLength(1);
    expect(tracks.map((stop) => stop.mock.calls.length)).toEqual([0, 0]);
    await advance(1);
    expect(responses[1]).toMatchObject({ ok: false, error: { code: "RECORDING_NOT_ACTIVE" } });
    expect(tracks.map((stop) => stop.mock.calls.length)).toEqual([1, 1]);
  });

  it("acquires a fresh recorder after a StrictMode rehearsal disposes the first mount", async () => {
    const { request, responses, advance, tracks } = await setup();
    const mounts: BrowserAutomationRecorder[] = [];
    const hook = renderHook(() => {
      const recorder = useRef(new BrowserAutomationRecorder());
      useBrowserAutomationRecorder(recorder);
      useEffect(() => { mounts.push(recorder.current); }, [recorder]);
      return recorder;
    }, { reactStrictMode: true });
    cleanups.push(() => hook.unmount());
    expect(mounts).toHaveLength(2);
    expect(mounts[0]).not.toBe(mounts[1]);
    request("recordingStart", hook.result.current.current);
    await advance(0);
    expect(responses).toMatchObject([{ ok: true, result: { operation: "recordingStart" } }]);
    expect(Encoder.instances.map((encoder) => encoder.state)).toEqual(["recording"]);
    hook.unmount();
    await advance(0);
    expect(Encoder.instances.map((encoder) => encoder.state)).toEqual(["inactive"]);
    expect(tracks.map((stop) => stop.mock.calls.length)).toEqual([1, 1]);
  });
});
