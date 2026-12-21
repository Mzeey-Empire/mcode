import { Effect, Result } from "effect";
import type { BoundaryRunner } from "@mcode/shared/effect";
import type { PersistenceScope } from "../../../runtime/persistence/persistence-scope.js";
import type { PersistenceFailure } from "../../../runtime/persistence/sqlite/database-writer.js";

/** Retain accepted writes through runtime disposal and restore the Promise facade's original failure. */
export async function runProviderWrite<A>(write: Effect.Effect<A, PersistenceFailure>, runner: BoundaryRunner<never>, persistence?: PersistenceScope): Promise<A> {
  const result = await (persistence ?? runner).run(Effect.result(write));
  if (Result.isFailure(result)) throw result.failure.cause;
  return result.success;
}
