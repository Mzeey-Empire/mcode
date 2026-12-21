import { makeBoundaryRunner, runBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Effect, Layer, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, it } from "vitest";
import { BrowserAutomationHosts, makeBrowserAutomationHostLayer } from "../browserAutomationHostLayer";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(cleanups.splice(0).map((cleanup) => cleanup())); });

function setup() {
  let generation = 0;
  const runtime: ManagedRuntime.ManagedRuntime<BrowserAutomationHosts | TestClock.TestClock, never> = ManagedRuntime.make(
    makeBrowserAutomationHostLayer({ run: (program) => runner.run(program), start: (program) => runner.start(program) })
      .pipe(Layer.provideMerge(TestClock.layer())),
  );
  const runner: BoundaryRunner<BrowserAutomationHosts | TestClock.TestClock> = makeBoundaryRunner(runtime);
  const clock = runtime.runSync(TestClock.testClockWith(Effect.succeed));
  const host = runtime.runSync(BrowserAutomationHosts).create({
    register: async () => ({ hostId: "host", generation: ++generation, desktopInstanceId: "desktop" }),
    heartbeat: async () => { throw new Error("Lease rejected"); },
    onLeaseChanged: () => {},
    retryDelayMs: 1_000,
  });
  cleanups.push(() => runtime.dispose());
  return { host, advance: (ms: number) => runBoundary(clock.adjust(ms)) };
}

function pending() {
  let resolve = () => {};
  const promise = new Promise<void>((accept) => { resolve = accept; });
  return { promise, resolve };
}

describe("target-owned browser dispatch", () => {
  it("ends a target's requests without releasing or interrupting another target", async () => {
    const { host, advance } = setup();
    await host.start();
    const lease = host.currentLease!;
    const first = pending();
    const second = pending();
    const firstController = new AbortController();
    const secondController = new AbortController();
    const events: string[] = [];
    host.startRequest(lease, "first-request", firstController, () => first.promise.then(() => {
      if (host.hasRequest(lease, "first-request")) events.push("first response");
    }), () => { events.push("first request closed"); }, {
      key: "first-target", releaseSession: () => { events.push("first session released"); },
    });
    host.startRequest(lease, "second-request", secondController, () => second.promise.then(() => {
      if (host.hasRequest(lease, "second-request")) events.push("second response");
    }), () => { events.push("second request closed"); }, {
      key: "second-target", releaseSession: () => { events.push("second session released"); },
    });
    host.closeTarget("first-target");
    expect(firstController.signal.aborted).toBe(true);
    expect(secondController.signal.aborted).toBe(false);
    await advance(0);
    expect(events).toEqual(["first request closed", "first session released"]);
    first.resolve();
    second.resolve();
    await advance(60_000);
    expect(events).toEqual(["first request closed", "first session released", "second response", "second request closed"]);
    host.closeTarget("second-target");
    await advance(0);
    expect(events.at(-1)).toBe("second session released");
  });

  it("releases every target session after its requests when a lease closes", async () => {
    const { host, advance } = setup();
    await host.start();
    const events: string[] = [];
    const controllers = [new AbortController(), new AbortController()];
    controllers.forEach((controller, index) => {
      host.startRequest(host.currentLease!, `request-${index}`, controller, () => new Promise(() => {}),
        () => { events.push(`request-${index} closed`); },
        { key: `target-${index}`, releaseSession: () => { events.push(`session-${index} released`); } });
    });
    await host.pulse();
    await advance(0);
    expect(host.currentLease?.generation).toBe(2);
    expect(controllers.map((controller) => controller.signal.aborted)).toEqual([true, true]);
    expect(events).toEqual(["request-1 closed", "session-1 released", "request-0 closed", "session-0 released"]);
    host.closeTarget("target-0");
    host.closeTarget("target-1");
    await advance(60_000);
    expect(events).toHaveLength(4);
  });

  it("keeps one session for concurrent requests and releases it once after completion", async () => {
    const { host, advance } = setup();
    await host.start();
    const events: string[] = [];
    const releaseSession = () => { events.push("session released"); };
    for (const key of ["first", "second"]) {
      host.startRequest(host.currentLease!, key, new AbortController(), async () => { events.push(key); }, () => {},
        { key: "target", releaseSession });
    }
    await advance(0);
    expect(events).toEqual(["first", "second"]);
    host.closeTarget("target");
    host.closeTarget("target");
    await advance(0);
    expect(events).toEqual(["first", "second", "session released"]);
  });
});
