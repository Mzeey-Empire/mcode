import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { Context, Data, Effect, Fiber, Layer, Scope } from "effect";
import { LAUNCH_USABLE_LIMIT_MS } from "@mcode/contracts/launch-telemetry";
import { classifyLaunchBoot } from "./boot-history.js";
import type { createLaunchRecord } from "./launch-record.js";

/** Expected launch I/O failure, mapped to the existing result at the caller. */
export class LaunchOperationFailed extends Data.TaggedError("LaunchOperationFailed")<{
  readonly operation: string;
  readonly cause: unknown;
}> {}

/** Early telemetry state and native boundaries supplied by desktop composition. */
export interface LaunchRecordDependencies {
  readonly record: ReturnType<typeof createLaunchRecord>;
  readonly userData: string;
  readonly bootAt: number;
  readonly fetchTelemetry: (usableAt: number | undefined, signal: AbortSignal) => Promise<Response>;
}

/** Owns launch-record work without moving the synchronous single-write quit hook. */
export class LaunchRecord extends Context.Service<LaunchRecord, {
  readonly deadline: (finish: () => void) => Effect.Effect<void>;
  readonly fetchTelemetry: (usableAt?: number) => Effect.Effect<Response, LaunchOperationFailed>;
  readonly classifyBoot: Effect.Effect<boolean | null, LaunchOperationFailed>;
  readonly readVersion: Effect.Effect<string | null>;
  readonly writeVersion: (version: string) => Effect.Effect<void, LaunchOperationFailed>;
}>()("@mcode/desktop/LaunchRecord") {}

/** Compose launch-record ownership into the existing desktop runtime. */
export function makeLaunchRecordLayer(dependencies: LaunchRecordDependencies) {
  return Layer.effect(LaunchRecord)(Effect.gen(function* () {
    const scope = yield* Scope.make();
    // Close the synchronous writer before interruption rejects any held fetch Promise.
    yield* Effect.addFinalizer((exit) => Effect.gen(function* () {
      dependencies.record.dispose();
      yield* Scope.close(scope, exit);
    }));
    function owned<A, E>(work: Effect.Effect<A, E>): Effect.Effect<A, E> {
      return Effect.gen(function* () {
        const fiber = yield* Effect.forkIn(work, scope);
        return yield* Fiber.join(fiber).pipe(Effect.ensuring(Fiber.interrupt(fiber)));
      });
    }
    function fileIO<A>(operation: string, work: () => A) {
      return owned(Effect.try({ try: work, catch: (cause) => new LaunchOperationFailed({ operation, cause }) }));
    }
    const versionPath = NodePath.join(dependencies.userData, "launch-version.json");
    return {
      deadline: (finish: () => void) => owned(Effect.gen(function* () {
        yield* Effect.sleep(LAUNCH_USABLE_LIMIT_MS);
        finish();
      })),
      fetchTelemetry: (usableAt?: number) => owned(Effect.tryPromise({
        try: (signal) => dependencies.fetchTelemetry(usableAt, signal),
        catch: (cause) => new LaunchOperationFailed({ operation: "fetch-telemetry", cause }),
      })),
      // Node's accepted boot write must settle before the scope releases its ownership.
      classifyBoot: owned(Effect.tryPromise({
        try: () => classifyLaunchBoot(NodePath.join(dependencies.userData, "launch-boot.json"), dependencies.bootAt),
        catch: (cause) => new LaunchOperationFailed({ operation: "classify-boot", cause }),
      }).pipe(Effect.uninterruptible)),
      readVersion: fileIO("read-version", () => {
        const value: unknown = JSON.parse(NodeFS.readFileSync(versionPath, "utf8"));
        return typeof value === "object" && value !== null && "version" in value && typeof value.version === "string" ? value.version : null;
      }).pipe(Effect.catchTag("LaunchOperationFailed", () => Effect.succeed(null))),
      writeVersion: (version: string) => fileIO("write-version", () => {
        NodeFS.writeFileSync(`${versionPath}.tmp`, JSON.stringify({ version }), { mode: 0o600 });
        NodeFS.renameSync(`${versionPath}.tmp`, versionPath);
      }),
    };
  }));
}
