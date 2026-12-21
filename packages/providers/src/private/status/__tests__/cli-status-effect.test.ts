import * as NodePath from "node:path";
import * as Boundary from "@mcode/shared/effect";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it, vi } from "vitest";
import { createCliStatusRunner } from "../cli-status-runner.js";

const runBoundary = Boundary.runBoundary;
const binary = NodePath.resolve("status-probe");

describe("CLI status Effect boundary", () => {
  it("returns the timeout failure and aborts the process after five seconds", async () => {
    const boundary = vi.spyOn(Boundary, "runBoundary");
    let aborted = false;
    let settled = false;
    try {
      await runBoundary(Effect.gen(function* () {
        const context = yield* Effect.context();
        // Keep the Promise API while providing this test's clock at its boundary.
        boundary.mockImplementation((program) => runBoundary(Effect.provideContext(program, context)));
        const run = createCliStatusRunner({
          platform: process.platform,
          env: {},
          runProcess: ({ signal }) => new Promise(() => {
            signal?.addEventListener("abort", () => { aborted = true; }, { once: true });
          }),
        });
        const result = run(binary, ["--version"]).then((outcome) => {
          settled = true;
          return outcome;
        });
        yield* TestClock.adjust(4_999);
        expect(settled).toBe(false);
        expect(aborted).toBe(false);
        yield* TestClock.adjust(1);
        const outcome = yield* Effect.promise(() => result);
        expect(outcome).toEqual({ kind: "failed" });
        expect(aborted).toBe(true);
      }).pipe(Effect.provide(TestClock.layer())));
    } finally {
      boundary.mockRestore();
    }
  });

  it.each(["stdout", "stderr"] as const)("returns the buffer failure when %s exceeds 64 KiB", async (stream) => {
    const run = createCliStatusRunner({
      platform: process.platform,
      env: {},
      runProcess: async () => ({ stdout: "", stderr: "", [stream]: "é".repeat(32_769) }),
    });
    await expect(run(binary, ["--version"])).resolves.toEqual({ kind: "failed" });
  });
});
