import "reflect-metadata";
import { describe, expect, it } from "vitest";
import { ManagedRuntime } from "effect";
import { makeBoundaryRunner } from "@mcode/shared/effect";
import { getDefaultSettings } from "@mcode/contracts/models/settings";
import { UtilityCompletionEffects, UtilityCompletionService } from "../utility-completion-service.js";

describe("utility completion scope disposal", () => {
  it.each(["resolve", "reject"])("drains admitted work when availability checks %s and refuses later requests", async (outcome) => {
    const availability = Promise.withResolvers<void>();
    const admitted = Promise.withResolvers<void>();
    const providerFailure = new Error("Provider unavailable");
    let availabilityChecks = 0;
    const runtime = ManagedRuntime.make(UtilityCompletionService.layer(
      { get: getDefaultSettings },
      { resolve: () => { throw providerFailure; } },
      { assertUsable: () => {
        availabilityChecks++;
        admitted.resolve();
        return availability.promise;
      } },
    ));
    try {
      const service = await makeBoundaryRunner(runtime).run(UtilityCompletionEffects);
      const result = service.complete("summarise", ".").catch((error: unknown) => error);
      await admitted.promise;
      let disposed = false;
      const disposal = runtime.dispose().then(() => { disposed = true; });
      await Promise.resolve();
      await Promise.resolve();
      expect(disposed).toBe(false);
      await expect(service.complete("late request", ".")).rejects.toBeInstanceOf(Error);
      expect(availabilityChecks).toBe(1);

      if (outcome === "reject") availability.reject(providerFailure);
      else availability.resolve();
      expect(await result).toBe(providerFailure);
      await disposal;
      expect(disposed).toBe(true);
    } finally {
      availability.resolve();
      await runtime.dispose();
    }
  });
});
