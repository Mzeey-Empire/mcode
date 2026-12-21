import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { Effect, Exit, Scope, type Supervisor } from "effect";
import { TestClock } from "effect/testing";
import { expect, it, vi } from "vitest";
import { runWithLayer } from "../../effect/testing.js";
import { Sink } from "../internal/sink.js";

it("flushes after 250 ms, flushes on disposal, and leaves no scheduled flush", async () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-sink-effect-"));
  const file = NodePath.join(dir, "p", "run.jsonl");
  const first = { t: 0, n: 1, ch: "diag", k: "run", run: "run", pid: 1, state: "on" } as const;
  const last = { ...first, n: 2, state: "off" } as const;
  const runningFibers = new Set<number>();
  const supervisor: Supervisor.Supervisor = {
    onStart: (fiber) => { runningFibers.add(fiber.id); },
    onEnd: (fiber) => { runningFibers.delete(fiber.id); },
    onBlock: () => {},
    onUnblock: () => {},
  };
  try {
    await runWithLayer(Effect.gen(function* () {
      const scope = yield* Scope.make();
      const sink = yield* Effect.withSupervisor(Effect.provideService(Sink.make({
        dir,
        runId: "run",
        onFailure: (error) => { throw error; },
        onDropped: () => { throw new Error("Unexpected dropped records"); },
      }), Scope.Scope, scope), supervisor);
      sink.write(first);
      yield* TestClock.adjust(249);
      expect(NodeFS.existsSync(file)).toBe(false);
      yield* TestClock.adjust(1);
      yield* Effect.promise(() => vi.waitFor(() => {
        expect(NodeFS.readFileSync(file, "utf8")).toBe(JSON.stringify(first) + "\n");
      }));
      sink.write(last);
      yield* Scope.close(scope, Exit.void);
      const finalText = JSON.stringify(first) + "\n" + JSON.stringify(last) + "\n";
      expect(NodeFS.readFileSync(file, "utf8")).toBe(finalText);
      yield* TestClock.adjust(1000);
      sink.write(first);
      expect(NodeFS.readFileSync(file, "utf8")).toBe(finalText);
      const sleeps = yield* TestClock.testClockWith((clock) => Effect.sync(() => clock.stateUnsafe().sleeps));
      expect(sleeps).toEqual([]);
      expect([...runningFibers]).toEqual([]);
    }), TestClock.layer());
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});
