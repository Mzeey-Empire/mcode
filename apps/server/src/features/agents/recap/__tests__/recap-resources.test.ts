import "reflect-metadata";
import { Context, Exit, Layer, Scope } from "effect";
import { expect, it, vi } from "vitest";
import { getDefaultSettings } from "@mcode/contracts/models/settings";
import { runBoundary } from "@mcode/shared/effect";
import { UtilityCompletionEffects, UtilityCompletionService } from "../../../../shared/completion/utility-completion-service.js";
import { RecapService } from "../recap-service.js";
import { nativeProviderFixture } from "../../orchestration/__tests__/native-provider-fixture.js";

it("drains an accepted recap through the utility layer and refuses requests after it closes", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<string>();
  const complete = vi.fn(() => { entered.resolve(); return release.promise; });
  const scope = Scope.makeUnsafe();
  const context = await runBoundary(Layer.build(UtilityCompletionService.layer(
    { get: getDefaultSettings },
    nativeProviderFixture({ resolve: () => ({ id: "claude", supportsCompletion: true, maxInputCharactersPerTurn: 16_000,
      complete, sendTurn: vi.fn(), stopSession: vi.fn(), shutdown: vi.fn(), listModels: vi.fn(), on: vi.fn() }),
      resolveAll: () => [], shutdown: async () => {} }),
    { assertUsable: async () => {} },
  )).pipe(Scope.provide(scope)));
  const utility = Context.get(context, UtilityCompletionEffects);
  const recap = new RecapService(utility);
  const request = { threadId: "thread", messages: [{ role: "user" as const, content: "Finish the release" }], previousRecap: null };
  const accepted = recap.generate(request);
  let closed = false;
  let closing: Promise<void> | undefined;
  try {
    await entered.promise;
    closing = runBoundary(Scope.close(scope, Exit.void)).then(() => { closed = true; });
    expect(closed).toBe(false);
    const refusal = await utility.complete("late", ".").catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(Error);
    await expect(recap.generate(request)).rejects.toEqual(refusal);
    expect(complete).toHaveBeenCalledTimes(1);
    release.resolve("Summary: Release ready.\n");
    await expect(accepted).resolves.toEqual({ text: "Release ready." });
    await closing;
    expect(closed).toBe(true);
    await expect(recap.generate(request)).rejects.toEqual(refusal);
    expect(complete).toHaveBeenCalledTimes(1);
  } finally {
    release.resolve("Release ready.");
    await accepted.catch(() => {});
    await closing;
    await runBoundary(Scope.close(scope, Exit.void));
  }
});
