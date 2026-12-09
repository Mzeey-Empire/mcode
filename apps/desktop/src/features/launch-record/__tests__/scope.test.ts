import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { Effect, Layer, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import { makeBoundaryRunner, runBoundary } from "@mcode/shared/effect";
import type { LaunchRecord as LaunchTelemetryRecord } from "@mcode/contracts/launch-telemetry";
import { expect, it } from "vitest";
import { createLaunchRecord } from "../launch-record.js";
import { LaunchRecord, makeLaunchRecordLayer } from "../scope.js";

function setup(fetchTelemetry: (usableAt: number | undefined, signal: AbortSignal) => Promise<Response> = async () => new Response("{}")) {
  const userData = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-launch-record-scope-"));
  const writes: LaunchTelemetryRecord[] = [];
  const fetches: Promise<Response>[] = [];
  const record = createLaunchRecord({
    launchId: "d98138cd-a571-49b8-ae76-8ec6507c3201", appVersion: "1.0", t0: 900, bootAt: 0, mainModuleStart: 1000,
    now: () => 1000, setTimeout, clearTimeout,
    scheduleDeadline: (finish) => runner.start(Effect.flatMap(LaunchRecord, (service) => service.deadline(finish))),
    fetch: (usableAt) => {
      const pending = runner.run(Effect.flatMap(LaunchRecord, (service) => service.fetchTelemetry(usableAt)).pipe(
        Effect.match({
          onFailure: (failure) => ({ ok: false as const, failure }),
          onSuccess: (response) => ({ ok: true as const, response }),
        }),
      )).then((result) => {
        if (!result.ok) throw result.failure.cause;
        return result.response;
      });
      fetches.push(pending);
      return pending;
    },
    write: (value) => writes.push(value),
  });
  const runtime = ManagedRuntime.make(makeLaunchRecordLayer({ record, userData, bootAt: 1000, fetchTelemetry }).pipe(
    Layer.provideMerge(TestClock.layer()),
  ));
  const runner = makeBoundaryRunner(runtime);
  return {
    record, writes, fetches, runner, runtime, userData,
    cleanup: async () => {
      await runtime.dispose();
      NodeFS.rmSync(userData, { recursive: true, force: true });
    },
  };
}

it("writes at 120 seconds after first health, never one millisecond early", async () => {
  const test = setup();
  try {
    await test.runner.run(Effect.void);
    await test.runner.run(TestClock.adjust(600_000));
    test.record.serverHealthy("reused");
    await test.runner.run(TestClock.adjust(119_999));
    expect(test.writes).toEqual([]);
    await test.runner.run(TestClock.adjust(1));
    expect(test.writes).toHaveLength(1);
    expect(test.writes[0]).toMatchObject({ writtenBecause: "usable-timeout", serverMode: "reused", serverTelemetry: null });
  } finally { await test.cleanup(); }
});

it("disposal cancels the record deadline and prevents a later quit write", async () => {
  const test = setup();
  try {
    const clock = await test.runner.run(TestClock.testClockWith(Effect.succeed));
    test.record.serverHealthy("spawned");
    await test.runner.run(TestClock.adjust(119_999));
    await test.runtime.dispose();
    await runBoundary(clock.adjust(1));
    test.record.quit();
    expect(clock.stateUnsafe().sleeps).toEqual([]);
    expect(test.fetches).toEqual([]);
    expect(test.writes).toEqual([]);
  } finally { await test.cleanup(); }
});

it("disposal before the deadline aborts a held fetch and ignores its late answer", async () => {
  let resolve!: (response: Response) => void;
  let started!: (signal: AbortSignal) => void;
  const signalReady = new Promise<AbortSignal>((done) => { started = done; });
  const test = setup((_usableAt, signal) => {
    started(signal);
    return new Promise<Response>((done) => { resolve = done; });
  });
  try {
    const clock = await test.runner.run(TestClock.testClockWith(Effect.succeed));
    test.record.serverHealthy("spawned");
    test.record.rendererMark(1, 1, "usable", 1100);
    const signal = await signalReady;
    await test.runtime.dispose();
    expect(signal.aborted).toBe(true);
    resolve(new Response("{}"));
    await Promise.allSettled(test.fetches);
    await runBoundary(clock.adjust(120_000));
    test.record.quit();
    expect(clock.stateUnsafe().sleeps).toEqual([]);
    expect(test.writes).toEqual([]);
  } finally { await test.cleanup(); }
});

it("writes once when quit races the deadline's held telemetry fetch", async () => {
  let resolve!: (response: Response) => void;
  const test = setup(() => new Promise<Response>((done) => { resolve = done; }));
  try {
    await test.runner.run(Effect.void);
    test.record.serverHealthy("spawned");
    await test.runner.run(TestClock.adjust(120_000));
    expect(test.fetches).toHaveLength(1);
    test.record.quit();
    resolve(new Response("{}"));
    await Promise.all(test.fetches);
    test.record.quit();
    expect(test.writes).toHaveLength(1);
    expect(test.writes[0]).toMatchObject({ writtenBecause: "quit", serverTelemetry: null, serverTelemetryError: null });
  } finally { await test.cleanup(); }
});

it("surfaces an unreadable boot record as a tagged operation failure", async () => {
  const test = setup();
  try {
    NodeFS.mkdirSync(NodePath.join(test.userData, "launch-boot.json"));
    const result = await test.runner.run(Effect.flatMap(LaunchRecord, (service) => service.classifyBoot).pipe(
      Effect.match({ onSuccess: () => null, onFailure: (failure) => failure }),
    ));
    expect(result).toMatchObject({ _tag: "LaunchOperationFailed", operation: "classify-boot", cause: { code: "EISDIR" } });
    expect(NodeFS.statSync(NodePath.join(test.userData, "launch-boot.json")).isDirectory()).toBe(true);
  } finally { await test.cleanup(); }
});

it("keeps the unreadable-version result and atomically remembers a successful version", async () => {
  const test = setup();
  try {
    const versionPath = NodePath.join(test.userData, "launch-version.json");
    NodeFS.mkdirSync(versionPath);
    expect(await test.runner.run(Effect.flatMap(LaunchRecord, (service) => service.readVersion))).toBeNull();
    NodeFS.rmdirSync(versionPath);
    const result = await test.runner.run(Effect.flatMap(LaunchRecord, (service) => service.writeVersion("2.4.0")).pipe(
      Effect.match({ onSuccess: () => "written", onFailure: (failure) => failure }),
    ));
    expect(result).toBe("written");
    expect(JSON.parse(NodeFS.readFileSync(versionPath, "utf8"))).toEqual({ version: "2.4.0" });
    expect(NodeFS.existsSync(`${versionPath}.tmp`)).toBe(false);
    expect(await test.runner.run(Effect.flatMap(LaunchRecord, (service) => service.readVersion))).toBe("2.4.0");
  } finally { await test.cleanup(); }
});
