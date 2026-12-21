import type { BoundaryRunner } from "@mcode/shared/effect";
import { Context, Effect, Layer, Scope } from "effect";
import {
  createApplicationUpdates,
  type ApplicationUpdates as ApplicationUpdatesFeature,
  type ApplicationUpdatesDependencies,
  type UpdaterClient,
} from "./index.js";

/** Owns update checks, installation, status and notifications in the desktop runtime. */
export class ApplicationUpdates extends Context.Service<ApplicationUpdates, {
  readonly open: (
    dependencies: ApplicationUpdatesDependencies & { updater: UpdaterClient & Required<Pick<UpdaterClient, "removeListener">> },
    runner: BoundaryRunner<never>,
  ) => Effect.Effect<ApplicationUpdatesFeature>;
}>()("@mcode/desktop/ApplicationUpdates") {}

/** Compose update ownership beside the other desktop process services. */
export const ApplicationUpdatesLive = Layer.effect(ApplicationUpdates)(Effect.gen(function* () {
  const lifetime = yield* Scope.make();
  yield* Effect.addFinalizer((exit) => Scope.close(lifetime, exit));
  let feature: ApplicationUpdatesFeature | undefined;
  return ApplicationUpdates.of({
    open: (dependencies, runner) => Effect.sync(() => feature ??= createApplicationUpdates(dependencies, lifetime, runner)),
  });
}));
