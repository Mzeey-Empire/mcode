import { makeBoundaryRunner, runBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Effect, Layer, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, it } from "vitest";
import { checkBrowserAutomationHostLease, StaleLease, type BrowserAutomationHostLease, type BrowserAutomationHostSupervisorOptions } from "@/features/preview/automation/services/browserAutomationHostSupervisor";
import { BrowserAutomationHosts, makeBrowserAutomationHostLayer } from "../browserAutomationHostLayer";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(cleanups.splice(0).map((cleanup) => cleanup())); });

function pending<A>() {
  let resolve = (_value: A) => {};
  const promise = new Promise<A>((accept) => { resolve = accept; });
  return { promise, resolve };
}

function registration(generation: number) {
  return { hostId: "host-1", generation, desktopInstanceId: `desktop-${generation}` };
}

function setup(register: BrowserAutomationHostSupervisorOptions["register"], heartbeat: BrowserAutomationHostSupervisorOptions["heartbeat"] = async () => {}, webHeartbeat = false) {
  const runtime: ManagedRuntime.ManagedRuntime<BrowserAutomationHosts | TestClock.TestClock, never> = ManagedRuntime.make(
    makeBrowserAutomationHostLayer({ run: (program) => runner.run(program), start: (program) => runner.start(program) }, Effect.sleep)
      .pipe(Layer.provideMerge(TestClock.layer())),
  );
  const runner: BoundaryRunner<BrowserAutomationHosts | TestClock.TestClock> = makeBoundaryRunner(runtime);
  const hosts = runtime.runSync(BrowserAutomationHosts);
  const clock = runtime.runSync(TestClock.testClockWith(Effect.succeed));
  const subscribers = new Set<() => void>();
  const leases: Array<BrowserAutomationHostLease | null> = [];
  const host = hosts.create({
    register, heartbeat, retryDelayMs: 1_000, webHeartbeat,
    onLeaseChanged: (lease) => { leases.push(lease); },
    subscribeHeartbeat: (pulse) => { subscribers.add(pulse); return () => { subscribers.delete(pulse); }; },
  });
  cleanups.push(() => runtime.dispose());
  return { host, hosts, leases, subscribers, advance: (ms: number) => runBoundary(clock.adjust(ms)), shutdown: () => runtime.dispose() };
}

describe("browser automation host scope", () => {
  it("rejects an old request lease after replacement while admitting the new generation", async () => {
    let generation = 0;
    const { host, advance } = setup(async () => registration(++generation), async () => { throw new Error("Lease rejected"); });
    await host.start();
    const oldRequest = { hostId: "host-1", generation: 1 };
    await host.pulse();
    await advance(0);
    expect(host.currentLease).toEqual({ ...registration(2), epoch: 2 });
    expect(checkBrowserAutomationHostLease(host.currentLease, oldRequest.hostId, oldRequest.generation)).toBeInstanceOf(StaleLease);
    expect(checkBrowserAutomationHostLease(host.currentLease, "host-1", 2)).toBe(host.currentLease);
  });

  it("recovers immediately after heartbeat rejection and retries failed registration at exactly one second", async () => {
    const attempts: number[] = [];
    const { host, subscribers, advance, leases } = setup(async (epoch) => {
      attempts.push(epoch);
      if (epoch === 2) throw new Error("Transport unavailable");
      return registration(epoch);
    }, async () => { throw new Error("Missed heartbeat"); });
    await host.start();
    for (const pulse of subscribers) { pulse(); pulse(); }
    await advance(0);
    expect(attempts).toEqual([1, 2]);
    expect(host.currentLease).toBeNull();
    await advance(999);
    expect(attempts).toEqual([1, 2]);
    await advance(1);
    expect(attempts).toEqual([1, 2, 3]);
    expect(leases.map((lease) => lease?.generation ?? null)).toEqual([1, null, 3]);
  });

  it("serializes concurrent registration starts into one live lease", async () => {
    const registered = pending<ReturnType<typeof registration>>();
    const attempts: number[] = [];
    const { host, leases, advance, subscribers } = setup((epoch) => { attempts.push(epoch); return registered.promise; });
    const first = host.start();
    const second = host.start();
    await advance(0);
    expect(attempts).toEqual([1]);
    expect(subscribers.size).toBe(1);
    registered.resolve(registration(1));
    await Promise.all([first, second]);
    expect(leases).toEqual([{ ...registration(1), epoch: 1 }]);
  });

  it("stops during registration without retaining a lease or heartbeat subscription", async () => {
    const registered = pending<ReturnType<typeof registration>>();
    const attempts: number[] = [];
    const { host, leases, subscribers, advance } = setup((epoch) => { attempts.push(epoch); return registered.promise; });
    const starting = host.start();
    await advance(0);
    expect(subscribers.size).toBe(1);
    host.stop();
    expect(subscribers.size).toBe(0);
    await starting;
    registered.resolve(registration(1));
    await advance(20_000);
    expect(host.currentLease).toBeNull();
    expect(leases).toEqual([]);
    expect(attempts).toEqual([1]);
  });

  it("ends heartbeat delivery and retry recovery when the renderer runtime shuts down", async () => {
    const attempts: number[] = [];
    const { host, hosts, subscribers, advance, shutdown } = setup(async (epoch) => {
      attempts.push(epoch);
      if (epoch > 1) throw new Error("Offline");
      return registration(epoch);
    }, async () => { throw new Error("Missed heartbeat"); });
    await host.start();
    const queuedPulse = [...subscribers][0]!;
    queuedPulse();
    await advance(0);
    expect(attempts).toEqual([1, 2]);
    await shutdown();
    expect(subscribers.size).toBe(0);
    queuedPulse();
    const lateHost = hosts.create({
      register: async (epoch) => { attempts.push(epoch); return registration(epoch); },
      heartbeat: async () => {}, onLeaseChanged: () => {}, retryDelayMs: 1_000,
      subscribeHeartbeat: (pulse) => { subscribers.add(pulse); return () => { subscribers.delete(pulse); }; },
    });
    await lateHost.start();
    await advance(60_000);
    expect(attempts).toEqual([1, 2]);
    expect(subscribers.size).toBe(0);
    expect(lateHost.currentLease).toBeNull();
    expect(host.currentLease).toBeNull();
  });

  it("keeps web heartbeat pulses at the ten-second boundary even when a prior pulse hangs", async () => {
    const pulses: number[] = [];
    const heartbeat = pending<void>();
    const { host, advance, shutdown } = setup(async () => registration(1), async (lease) => { pulses.push(lease.generation); await heartbeat.promise; }, true);
    await host.start();
    await advance(0);
    expect(pulses).toEqual([1]);
    await advance(9_999);
    expect(pulses).toEqual([1]);
    await advance(1);
    expect(pulses).toEqual([1, 1]);
    await shutdown();
    await advance(20_000);
    expect(pulses).toEqual([1, 1]);
  });
});
