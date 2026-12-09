import { makeBoundaryRunner, runBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Effect, Layer, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, it } from "vitest";
import { LegacyTerminalClient } from "../legacy-terminal-client";
import { emitPtyData, emitPtyExit, emitPtyReconnectGap } from "@/features/terminal/adapters/pty-data-registry";
import type { TerminalCheckpoint, TerminalRpcCall } from "@/features/terminal/adapters/terminal-client";
import { finishTerminalCleanup, makeTerminalClientLayer, TerminalClients } from "@/transport/terminalClientLayer";

const releases: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(releases.splice(0).map((release) => release())); });

function pending<A>() {
  let resolve = (_value: A) => {};
  const promise = new Promise<A>((accept) => { resolve = accept; });
  return { promise, resolve };
}

function setup(rpc: TerminalRpcCall) {
  const runtime: ManagedRuntime.ManagedRuntime<TerminalClients | TestClock.TestClock, never> = ManagedRuntime.make(
    makeTerminalClientLayer({ run: (program) => runner.run(program), start: (program) => runner.start(program) }, Effect.sleep)
      .pipe(Layer.provideMerge(TestClock.layer())),
  );
  const runner: BoundaryRunner<TerminalClients | TestClock.TestClock> = makeBoundaryRunner(runtime);
  const terminals = runtime.runSync(TerminalClients);
  const clock = runtime.runSync(TestClock.testClockWith(Effect.succeed));
  releases.push(() => runtime.dispose());
  return {
    terminals, client: new LegacyTerminalClient(rpc, {
      checkpoint: async (ptyId, seq, data) => {
        await rpc("terminal.checkpoint", { ptyId, seq, data });
        return { accepted: true };
      },
      pause: async (ptyId) => { await rpc("terminal.pause", { ptyId }); },
    }, terminals),
    advance: (ms: number) => runBoundary(clock.adjust(ms)),
    shutdown: () => runner.run(terminals.dispose),
  };
}

describe("terminal client scope", () => {
  it("saves the painted checkpoint before pausing the captured terminal", async () => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const saved = pending<unknown>();
    const { client, advance } = setup(async (method, params) => {
      calls.push([method, params]);
      return method === "terminal.checkpoint" ? saved.promise : undefined;
    });
    const painted = pending<TerminalCheckpoint | undefined>();
    const detach = client.detachForSwitch("old", painted.promise);
    await advance(0);
    expect(calls).toEqual([]);
    painted.resolve({ seq: 7, data: "painted screen" });
    await advance(0);
    expect(calls).toEqual([["terminal.checkpoint", { ptyId: "old", seq: 7, data: "painted screen" }]]);
    saved.resolve({ accepted: true });
    await detach;
    expect(calls).toEqual([
      ["terminal.checkpoint", { ptyId: "old", seq: 7, data: "painted screen" }],
      ["terminal.pause", { ptyId: "old" }],
    ]);
  });

  it("gives a hung renderer checkpoint and a hung pause their own two-second bounds", async () => {
    const calls: string[] = [];
    const { client, advance } = setup((method) => { calls.push(method); return pending<unknown>().promise; });
    let finished = false;
    const detach = client.detachForSwitch("old", pending<TerminalCheckpoint | undefined>().promise)
      .then(() => "resolved", (error: unknown) => { finished = true; return error; });
    await advance(1999);
    expect(calls).toEqual([]);
    expect(finished).toBe(false);
    await advance(1);
    expect(calls).toEqual(["terminal.pause"]);
    expect(finished).toBe(false);
    await advance(1999);
    expect(finished).toBe(false);
    await advance(1);
    expect(await detach).toBeInstanceOf(Error);
    expect(finished).toBe(true);
  });

  it("attempts pause after a hung checkpoint RPC without adding another cleanup bound", async () => {
    const calls: string[] = [];
    const { client, advance } = setup((method) => {
      calls.push(method);
      return method === "terminal.checkpoint" ? pending<unknown>().promise : Promise.resolve();
    });
    let finished = false;
    const detach = client.detachForSwitch("old", Promise.resolve({ seq: 8, data: "screen" }))
      .then(() => { finished = true; }, () => { finished = true; });
    await advance(1999);
    expect(calls).toEqual(["terminal.checkpoint"]);
    expect(finished).toBe(false);
    await advance(1);
    await detach;
    expect(calls).toEqual(["terminal.checkpoint", "terminal.pause"]);
    expect(finished).toBe(true);
  });

  it("finishes renderer shutdown at exactly two seconds when terminal detach hangs", async () => {
    const { advance, shutdown } = setup(async () => undefined);
    const disposed: string[] = [];
    const cleanup = finishTerminalCleanup(pending<void>().promise, () => { disposed.push("xterm"); });
    let stopped = false;
    const stopping = shutdown().then(() => { stopped = true; });
    await advance(1999);
    expect(disposed).toEqual([]);
    expect(stopped).toBe(false);
    await advance(1);
    await Promise.all([cleanup, stopping]);
    expect(disposed).toEqual(["xterm"]);
    expect(stopped).toBe(true);
  });

  it("ends every PTY subscription on shutdown and rejects later delivery and registration", async () => {
    const { client, terminals, shutdown, advance } = setup(async () => undefined);
    const delivered: string[] = [];
    const emit = () => {
      emitPtyData({ ptyId: "pty", seq: 1, payload: new Uint8Array([65]) });
      emitPtyExit({ ptyId: "pty", code: 7, seq: 2, runSeq: 1 });
      emitPtyReconnectGap({ ptyId: "pty" });
    };
    const unsubscribe = client.subscribe("pty", {
      onData: (event) => { delivered.push(`data:${event.payload[0]}`); },
      onExit: (event) => { delivered.push(`exit:${event.exit.code}`); },
      onReconnectGap: () => { delivered.push("gap"); },
    });
    emit();
    expect(delivered).toEqual(["data:65", "exit:7", "gap"]);
    terminals.closeAdmission();
    emit();
    await shutdown();
    unsubscribe();
    client.subscribe("pty", { onData: () => { delivered.push("late"); } });
    await advance(5000);
    emit();
    expect(delivered).toEqual(["data:65", "exit:7", "gap"]);
  });
});
