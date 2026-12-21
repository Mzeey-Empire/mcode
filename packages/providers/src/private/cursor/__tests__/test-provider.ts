import { Effect, Result } from "effect";
import { CursorProvider } from "../cursor-provider.js";

/** Execute native commands without changing existing provider behavior assertions. */
export function createTestCursorProvider(...args: ConstructorParameters<typeof CursorProvider>) {
  const provider = new CursorProvider(...args);
  const runner = args[0].effect.acpLifecycle?.runner ?? args[0].effect.runner;
  const run = <A>(program: Effect.Effect<A, { readonly cause: unknown }>, boundary = runner): Promise<A> =>
    boundary.run(Effect.result(program)).then((result) => {
      if (Result.isFailure(result)) throw result.failure.cause;
      return result.success;
    });
  const facade = {
    id: provider.id, descriptor: provider.descriptor, subagentReporting: provider.subagentReporting,
    supportsCompletion: provider.supportsCompletion, maxInputCharactersPerTurn: provider.maxInputCharactersPerTurn,
    on: provider.on.bind(provider), onTurnDiff: provider.onTurnDiff.bind(provider),
    onSkillRegistryDebouncedInvalidation: () => provider.onSkillRegistryDebouncedInvalidation(),
    listPendingApprovals: (threadId?: string) => provider.listPendingApprovals(threadId),
    sendTurn: (...input: Parameters<CursorProvider["sendTurn"]>) => run(provider.sendTurn(...input)),
    stopSession: (sessionId: string) => run(provider.stopSession(sessionId)),
    discardSession: (sessionId: string) => run(provider.discardSession(sessionId)),
    shutdown: () => run(provider.shutdown(), args[0].effect.runner),
    listModels: () => run(provider.listModels()),
    describeStatus: () => run(provider.describeStatus()),
    resolveApproval: (...input: Parameters<CursorProvider["resolveApproval"]>) => run(provider.resolveApproval(...input)),
  };
  // Existing tests inspect the real session pool through their private seam.
  Object.setPrototypeOf(facade, provider);
  return facade;
}
