import { Effect, Result } from "effect";
import { createCopilotProvider, type ProviderFactoryInput } from "../../../index.js";

/** Run native commands while preserving the existing Promise-based behavior assertions. */
export function createTestCopilotProvider(input: ProviderFactoryInput) {
  const provider = createCopilotProvider(input);
  const runner = input.host.effect.copilotLifecycle?.runner ?? input.host.effect.runner;
  const run = <A>(program: Effect.Effect<A, { readonly cause: unknown }>, boundary = runner): Promise<A> =>
    boundary.run(Effect.result(program)).then((result) => {
      if (Result.isFailure(result)) throw result.failure.cause;
      return result.success;
    });
  const facade = {
    id: provider.id, descriptor: provider.descriptor, subagentReporting: provider.subagentReporting,
    supportsCompletion: provider.supportsCompletion, maxInputCharactersPerTurn: provider.maxInputCharactersPerTurn,
    on: provider.on.bind(provider), clearCliVersionCache: () => provider.clearCliVersionCache?.(),
    setCanonicalTurnDeliveryFailureHandler: provider.setCanonicalTurnDeliveryFailureHandler.bind(provider),
    sendTurn: (...args: Parameters<typeof provider.sendTurn>) => run(provider.sendTurn(...args)),
    stopSession: (sessionId: string) => run(provider.stopSession(sessionId)),
    discardSession: (sessionId: string) => run(provider.discardSession(sessionId)),
    evictNonBusySessions: (...args: Parameters<typeof provider.evictNonBusySessions>) => run(provider.evictNonBusySessions(...args)),
    listModels: () => run(provider.listModels()),
    complete: (...args: Parameters<typeof provider.complete>) => run(provider.complete(...args)),
    shutdown: () => run(provider.shutdown(), input.host.effect.runner),
    prepareImplement: (...args: Parameters<NonNullable<typeof provider.prepareImplement>>) => {
      if (!provider.prepareImplement) throw new TypeError("Copilot plan preparation is unavailable");
      return run(provider.prepareImplement(...args));
    },
    resolveApproval: (...args: Parameters<NonNullable<typeof provider.resolveApproval>>) => {
      if (!provider.resolveApproval) throw new TypeError("Copilot approvals are unavailable");
      return run(provider.resolveApproval(...args));
    },
    listPendingApprovals: (threadId?: string) => provider.listPendingApprovals?.(threadId) ?? [],
    getUsage: () => {
      if (!provider.getUsage) throw new TypeError("Copilot usage is unavailable");
      return run(provider.getUsage());
    },
    describeStatus: () => {
      if (!provider.describeStatus) throw new TypeError("Copilot status inspection is unavailable");
      return run(provider.describeStatus());
    },
  };
  // Existing lifecycle suites inspect the real admission registry and owned tasks.
  Object.setPrototypeOf(facade, provider);
  return facade;
}

/** The existing suites' invocation seam, with native execution supplied by their host. */
export type TestCopilotProvider = ReturnType<typeof createTestCopilotProvider>;
