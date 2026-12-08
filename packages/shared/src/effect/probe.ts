import { Context, Data, Effect, Layer } from "effect";

/**
 * Typed failure of {@link EffectProbe}, kept so a boundary has a tagged error to map.
 */
export class ProbeUnavailable extends Data.TaggedError("ProbeUnavailable")<{
  readonly surface: string;
}> {}

/** The scoped resource's record: how many times it was acquired and released. */
export interface ProbeCounts {
  acquired: number;
  released: number;
}

/** Creates a fresh {@link ProbeCounts}. */
export function newProbeCounts(): ProbeCounts {
  return { acquired: 0, released: 0 };
}

/** The probe's service: reports whether the surface can run Effect code. */
export class EffectProbe extends Context.Service<
  EffectProbe,
  {
    readonly check: (surface: string) => Effect.Effect<string, ProbeUnavailable>;
  }
>()("@mcode/shared/effect/EffectProbe") {}

/**
 * Builds the live layer of {@link EffectProbe}.
 *
 * The layer acquires `counts` as a scoped resource, so `released` rises exactly
 * once when the scope that built the layer closes, on success, failure and interruption.
 *
 * @param options.counts Record to observe acquire and release; defaults to a fresh one.
 * @param options.available When false, `check` fails with {@link ProbeUnavailable}.
 */
export function makeEffectProbeLayer(options: {
  readonly counts?: ProbeCounts;
  readonly available?: boolean;
} = {}): Layer.Layer<EffectProbe> {
  const counts = options.counts ?? newProbeCounts();
  const available = options.available ?? true;
  return Layer.effect(EffectProbe)(
    Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          counts.acquired += 1;
          return counts;
        }),
        (resource) =>
          Effect.sync(() => {
            resource.released += 1;
          }),
      );
      return EffectProbe.of({
        check: (surface) => (available ? Effect.succeed(`effect-probe ok surface=${surface}`) : Effect.fail(new ProbeUnavailable({ surface }))),
      });
    }),
  );
}

/** The live layer used by every surface. */
export const EffectProbeLive: Layer.Layer<EffectProbe> = makeEffectProbeLayer();

/** Checks `surface` through {@link EffectProbe}. Needs the service and can fail with {@link ProbeUnavailable}. */
export function probeSurface(surface: string): Effect.Effect<string, ProbeUnavailable, EffectProbe> {
  return Effect.gen(function* () {
    const probe = yield* EffectProbe;
    return yield* probe.check(surface);
  });
}

/**
 * The sample every surface runs once at startup to prove Effect works in its build.
 *
 * It uses {@link EffectProbe}, maps {@link ProbeUnavailable} to a value, and
 * returns `effect-probe ok surface=<surface>` after the scope has released the
 * resource. Pass it to `runBoundary`; it has no failures and needs no services.
 *
 * This sample is replaced by real code in #2828 (server), #2848 (Electron main)
 * and #2851 (web).
 */
export function runEffectProbe(surface: string, layer: Layer.Layer<EffectProbe> = EffectProbeLive): Effect.Effect<string> {
  return probeSurface(surface).pipe(
    Effect.catchTag("ProbeUnavailable", (error) => Effect.succeed(`effect-probe unavailable surface=${error.surface}`)),
    Effect.provide(layer),
  );
}
