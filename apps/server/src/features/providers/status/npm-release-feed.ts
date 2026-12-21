import { z } from "zod";
import { logger } from "@mcode/shared";
import { isSemver } from "@mcode/providers";
import { Data, Effect } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { ProviderResources } from "../composition/provider-resources.js";

const RELEASE = z.object({ version: z.string().refine(isSemver) });
const CACHE_MS = 24 * 60 * 60 * 1000;

class NpmRequestFailed extends Data.TaggedError("NpmRequestFailed") {}
class NpmReleaseInvalid extends Data.TaggedError("NpmReleaseInvalid") {}
class NpmReleaseTimedOut extends Data.TaggedError("NpmReleaseTimedOut") {}

/** Reads npm's latest release once a day per package, including unsuccessful checks. */
export class NpmReleaseFeed {
  private readonly cache = new Map<string, { expiresAt: number; result: Promise<string | null> }>();

  constructor(
    private readonly request: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
    private readonly resources: typeof ProviderResources.Service = ProviderResources.make(),
    private readonly runner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
  ) {
    resources.onDispose(runner, () => this.cache.clear());
  }

  /** Registry errors are deliberately invisible to the bell. Concurrent checks share the request. */
  latest(npmPackage: string): Promise<string | null> {
    if (this.resources.closed) return this.resources.run(this.runner, Effect.interrupt);
    const cached = this.cache.get(npmPackage);
    if (cached && this.now() < cached.expiresAt) return cached.result;
    const result = this.resources.run(this.runner, this.read(npmPackage));
    this.cache.set(npmPackage, { expiresAt: this.now() + CACHE_MS, result });
    return result;
  }

  private read(npmPackage: string): Effect.Effect<string | null> {
    return Effect.scoped(Effect.gen({ self: this }, function* () {
      const controller = yield* Effect.acquireRelease(
        Effect.sync(() => new AbortController()),
        (controller) => Effect.sync(() => controller.abort()),
      );
      return yield* Effect.raceFirst(
        this.fetchVersion(npmPackage, controller.signal),
        this.resources.sleep(5_000).pipe(Effect.andThen(Effect.fail(new NpmReleaseTimedOut()))),
      );
    })).pipe(Effect.catch((error) => {
      logger.debug("Provider CLI registry check failed", { error: error._tag });
      return Effect.succeed(null);
    }));
  }

  private fetchVersion(npmPackage: string, signal: AbortSignal) {
    return Effect.gen({ self: this }, function* () {
      const response = yield* Effect.tryPromise({
        try: () => this.request(`https://registry.npmjs.org/${encodeURIComponent(npmPackage)}/latest`, { signal }),
        catch: () => new NpmRequestFailed(),
      });
      if (!response.ok) return yield* Effect.fail(new NpmRequestFailed());
      const body: unknown = yield* Effect.tryPromise({ try: () => response.json(), catch: () => new NpmRequestFailed() });
      const release = RELEASE.safeParse(body);
      if (!release.success) return yield* Effect.fail(new NpmReleaseInvalid());
      return release.data.version;
    });
  }
}
