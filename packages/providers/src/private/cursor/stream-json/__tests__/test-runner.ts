import { runBoundary } from "@mcode/shared/effect";
import { Effect, Result } from "effect";
import { runCursorTurn as nativeRunCursorTurn } from "../cursor-turn-runner.js";
export { buildCursorTurnArgs, type SpawnLike } from "../cursor-turn-runner.js";

/** Preserve existing assertion bodies while invoking the native stream command. */
export function runCursorTurn(...args: Parameters<typeof nativeRunCursorTurn>) {
  return (args[0].effect?.runner.run ?? runBoundary)(Effect.result(nativeRunCursorTurn(...args))).then((result) => {
    if (Result.isFailure(result)) throw result.failure.cause;
    return result.success;
  });
}
