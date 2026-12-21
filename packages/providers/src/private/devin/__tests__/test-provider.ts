import { Effect, Result } from "effect";
import { DevinProvider } from "../devin-provider.js";

/** Keep existing assertion bodies while executing the adapter's native commands. */
export function createTestDevinProvider(...args: ConstructorParameters<typeof DevinProvider>) {
  const provider = new DevinProvider(...args);
  const runner = args[0].effect.acpLifecycle?.runner ?? args[0].effect.runner;
  const run = <A>(program: Effect.Effect<A, { readonly cause: unknown }>, boundary = runner): Promise<A> =>
    boundary.run(Effect.result(program)).then((result) => {
      if (Result.isFailure(result)) throw result.failure.cause;
      return result.success;
    });
  return {
    id: provider.id, descriptor: provider.descriptor,
    subagentReporting: provider.subagentReporting, supportsCompletion: provider.supportsCompletion,
    maxInputCharactersPerTurn: provider.maxInputCharactersPerTurn,
    on: provider.on.bind(provider),
    sendTurn: (...input: Parameters<DevinProvider["sendTurn"]>) => run(provider.sendTurn(...input)),
    stopSession: (sessionId: string) => run(provider.stopSession(sessionId)),
    discardSession: (sessionId: string) => run(provider.discardSession(sessionId)),
    evictNonBusy: (reason: string) => run(provider.evictNonBusy(reason)),
    shutdown: () => run(provider.shutdown(), args[0].effect.runner),
    listModels: () => run(provider.listModels()),
    listModes: () => run(provider.listModes()),
    describeStatus: () => run(provider.describeStatus()),
    resolveApproval: (...input: Parameters<DevinProvider["resolveApproval"]>) => run(provider.resolveApproval(...input)),
    listPendingApprovals: (threadId?: string) => provider.listPendingApprovals(threadId),
  };
}
