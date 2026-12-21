import { afterEach, expect, it, vi } from "vitest";
import { getDefaultSettings } from "@mcode/contracts/models/settings";
import { runBoundary } from "@mcode/shared/effect";
import { Effect } from "effect";
import { nativeProviderFixture } from "../../../features/agents/orchestration/__tests__/native-provider-fixture.js";
import { UtilityCompletionEffects, UtilityCompletionService } from "../utility-completion-service.js";

afterEach(() => vi.restoreAllMocks());

it("constructs without metadata and shares completion admission and disposal across callers", async () => {
  const settings = getDefaultSettings();
  settings.model.utility.provider = "copilot";
  const checked: string[] = [];
  const unavailable = new Error("Configured provider unavailable");

  const services = UtilityCompletionService.layer(
    { get: () => settings },
    nativeProviderFixture({
      resolve: () => { throw new Error("Unavailable provider must not run"); },
      resolveAll: () => [],
      shutdown: async () => {},
    }),
    { assertUsable: async (provider: string) => {
      checked.push(provider);
      throw unavailable;
    } },
    { run: runBoundary },
  );
  await runBoundary(Effect.scoped(Effect.gen(function* () {
    const first = yield* UtilityCompletionEffects;
    yield* Effect.promise(async () => {
      await expect(first.complete("summarise", ".")).rejects.toBe(unavailable);
      expect(checked).toEqual(["copilot"]);
      await first.dispose();
    });
    const next = yield* UtilityCompletionEffects;
    expect(next).toBe(first);
    yield* Effect.promise(async () => {
      await expect(next.complete("late request", ".")).rejects.toBeInstanceOf(Error);
      expect(checked).toEqual(["copilot"]);
    });
  }).pipe(Effect.provide(services))));
});
