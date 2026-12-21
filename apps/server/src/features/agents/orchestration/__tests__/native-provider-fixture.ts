import type { ScriptedCodexProvider } from "./scripted-provider.js";
import { isApprovalReviewCapable, isChildTurnCancellable, isCompletionCapable, isGoalCapable, isSessionEvictable, type ScriptedProviderRegistry } from "./scripted-provider.js";
import { ProviderOperationFailed, type NativeProviderEvents } from "@mcode/providers";
import { Effect } from "effect";

/** Adapt legacy test doubles at their invocation seam while their assertions remain unchanged. */
export function nativeProviderFixture(registry: ScriptedProviderRegistry) {
  const resolve = (id: Parameters<ScriptedProviderRegistry["resolve"]>[0]) => {
      const provider = registry.resolve(id);
      const canonical = hasCanonicalCommands(provider) ? provider : undefined;
      const lifecycle = lifecycleCommands(provider);
      const native = {
        ...providerMetadata(provider),
        ...completionCommand(provider),
        ...approvalCommands(provider),
        ...childTurnCommands(provider),
        ...lifecycle,
        ...planPreparationCommand(provider),
        ...goalCommands(provider),
        ...nativeGoalMirrors(provider),
        ...nativeGoalCommand(provider),
        ...memoryPressureCommands(provider),
        ...canonicalFailureHandler(provider),
        listModels: () => Effect.tryPromise({
          try: () => provider.listModels(),
          catch: (cause) => new ProviderOperationFailed({ provider: id, operation: "listModels", cause }),
        }),
        clearCliVersionCache: () => provider.clearCliVersionCache?.(),
        bindPlanQuestions: provider.bindPlanQuestions?.bind(provider),
        ...(provider.supportsNativePlanQuestions ? { supportsNativePlanQuestions: () => Effect.tryPromise({
          try: () => provider.supportsNativePlanQuestions!(),
          catch: (cause) => new ProviderOperationFailed({ provider: id, operation: "supportsNativePlanQuestions", cause }),
        }) } : {}),
        ...(provider.respondToPlanQuestions ? { respondToPlanQuestions: (...args: Parameters<NonNullable<typeof provider.respondToPlanQuestions>>) => Effect.tryPromise({
          try: () => provider.respondToPlanQuestions!(...args),
          catch: (cause) => new ProviderOperationFailed({ provider: id, operation: "respondToPlanQuestions", cause }),
        }) } : {}),
        ...(provider.describeStatus ? { describeStatus: () => Effect.tryPromise({
          try: () => provider.describeStatus!(),
          catch: (cause) => new ProviderOperationFailed({ provider: id, operation: "describeStatus", cause }),
        }) } : {}),
        ...(provider.getUsage ? { getUsage: () => Effect.tryPromise({
          try: () => provider.getUsage!(),
          catch: (cause) => new ProviderOperationFailed({ provider: id, operation: "getUsage", cause }),
        }) } : {}),
        ...(provider.listModes ? { listModes: () => Effect.tryPromise({
          try: () => provider.listModes!(),
          catch: (cause) => new ProviderOperationFailed({ provider: id, operation: "listModes", cause }),
        }) } : {}),
        sendTurn: (request: Parameters<typeof provider.sendTurn>[0]) => Effect.tryPromise({
          try: () => provider.sendTurn(request),
          catch: (cause) => new ProviderOperationFailed({ provider: id, operation: "sendTurn", cause }),
        }),
        ...(provider.steerTurn ? { steerTurn: (input: Parameters<NonNullable<typeof provider.steerTurn>>[0]) => Effect.tryPromise({
          try: () => provider.steerTurn!(input),
          catch: (cause) => new ProviderOperationFailed({ provider: id, operation: "steerTurn", cause }),
        }) } : {}),
        stopSession: (sessionId: string) => Effect.tryPromise({
          try: () => Promise.resolve(provider.stopSession(sessionId)),
          catch: (cause) => new ProviderOperationFailed({ provider: id, operation: "stopSession", cause }),
        }),
        ...(canonical ? {
          setCanonicalTurnDeliveryFailureHandler: canonical.setCanonicalTurnDeliveryFailureHandler.bind(canonical),
          fenceCanonicalTurnEvents: (...args: Parameters<ScriptedCodexProvider["fenceCanonicalTurnEvents"]>) => Effect.tryPromise({
            try: () => canonical.fenceCanonicalTurnEvents(...args),
            catch: (cause) => new ProviderOperationFailed({ provider: id, operation: "fenceCanonicalTurnEvents", cause }),
          }),
          retireCanonicalTurnEvents: (...args: Parameters<ScriptedCodexProvider["retireCanonicalTurnEvents"]>) => Effect.tryPromise({
            try: () => canonical.retireCanonicalTurnEvents(...args),
            catch: (cause) => new ProviderOperationFailed({ provider: id, operation: "retireCanonicalTurnEvents", cause }),
          }),
        } : {}),
      };
      Object.defineProperties(native, Object.getOwnPropertyDescriptors(lifecycle));
      return native;
    };
  return { resolve, resolveAll: () => registry.resolveAll().map(provider => resolve(provider.id)) };
}

function memoryPressureCommands(provider: ReturnType<ScriptedProviderRegistry["resolve"]>) {
  const setOutputTruncationMode = "setOutputTruncationMode" in provider && typeof provider.setOutputTruncationMode === "function"
    ? provider.setOutputTruncationMode.bind(provider) : undefined;
  const shedMemoryPressure = "shedMemoryPressure" in provider && typeof provider.shedMemoryPressure === "function"
    ? provider.shedMemoryPressure.bind(provider) : undefined;
  return {
    ...(setOutputTruncationMode ? { setOutputTruncationMode: (enabled: boolean) => { setOutputTruncationMode(enabled); } } : {}),
    ...(shedMemoryPressure ? { shedMemoryPressure: (level: "normal" | "warning" | "critical", isThreadProtected: (threadId: string) => boolean) => Effect.tryPromise({
      try: async () => { await shedMemoryPressure(level, isThreadProtected); },
      catch: cause => new ProviderOperationFailed({ provider: provider.id, operation: "shedMemoryPressure", cause }),
    }) } : {}),
  };
}

function canonicalFailureHandler(provider: ReturnType<ScriptedProviderRegistry["resolve"]>) {
  if (!("setCanonicalTurnDeliveryFailureHandler" in provider && typeof provider.setCanonicalTurnDeliveryFailureHandler === "function")) return {};
  const bind = provider.setCanonicalTurnDeliveryFailureHandler.bind(provider);
  return { setCanonicalTurnDeliveryFailureHandler: (handler: Parameters<ScriptedCodexProvider["setCanonicalTurnDeliveryFailureHandler"]>[0]) => { bind(handler); } };
}

function completionCommand(provider: ReturnType<ScriptedProviderRegistry["resolve"]>) {
  if (!isCompletionCapable(provider)) return {};
  return { complete: (...args: Parameters<typeof provider.complete>) => Effect.tryPromise({
    try: () => provider.complete(...args),
    catch: cause => new ProviderOperationFailed({ provider: provider.id, operation: "complete", cause }),
  }) };
}

function goalCommands(provider: ReturnType<ScriptedProviderRegistry["resolve"]>) {
  if (!isGoalCapable(provider)) return {};
  const lookup = provider.getGoalLookup?.bind(provider);
  return {
    setGoal: (...args: Parameters<typeof provider.setGoal>) => Effect.tryPromise({
      try: () => Promise.resolve(provider.setGoal(...args)),
      catch: cause => new ProviderOperationFailed({ provider: provider.id, operation: "setGoal", cause }),
    }),
    clearGoal: (sessionId: string) => Effect.tryPromise({
      try: () => Promise.resolve(provider.clearGoal(sessionId)),
      catch: cause => new ProviderOperationFailed({ provider: provider.id, operation: "clearGoal", cause }),
    }),
    getGoal: (sessionId: string) => Effect.tryPromise({
      try: () => Promise.resolve(provider.getGoal(sessionId)),
      catch: cause => new ProviderOperationFailed({ provider: provider.id, operation: "getGoal", cause }),
    }),
    ...(lookup ? { getGoalLookup: (sessionId: string) => Effect.tryPromise({
      try: () => Promise.resolve(lookup(sessionId)),
      catch: cause => new ProviderOperationFailed({ provider: provider.id, operation: "getGoalLookup", cause }),
    }) } : {}),
  };
}

function nativeGoalMirrors(provider: ReturnType<ScriptedProviderRegistry["resolve"]>) {
  if (!("hasNativeGoalCommand" in provider && typeof provider.hasNativeGoalCommand === "function"
    && "setNativeGoalMirror" in provider && typeof provider.setNativeGoalMirror === "function"
    && "clearNativeGoalMirror" in provider && typeof provider.clearNativeGoalMirror === "function")) return {};
  return { hasNativeGoalCommand: provider.hasNativeGoalCommand.bind(provider),
    setNativeGoalMirror: provider.setNativeGoalMirror.bind(provider), clearNativeGoalMirror: provider.clearNativeGoalMirror.bind(provider) };
}

function nativeGoalCommand(provider: ReturnType<ScriptedProviderRegistry["resolve"]>) {
  if (!("runNativeGoalCommand" in provider && typeof provider.runNativeGoalCommand === "function")) return {};
  const run = provider.runNativeGoalCommand.bind(provider);
  return { runNativeGoalCommand: (sessionId: string, command: "/goal" | "/goal off") => Effect.tryPromise({
    try: () => Promise.resolve(run(sessionId, command)),
    catch: cause => new ProviderOperationFailed({ provider: provider.id, operation: "runNativeGoalCommand", cause }),
  }) };
}

function providerMetadata(provider: ReturnType<ScriptedProviderRegistry["resolve"]>) {
  if (provider.id === "gemini") throw new Error("Gemini has no native provider adapter");
  return { id: provider.id, descriptor: provider.descriptor, subagentReporting: provider.subagentReporting ?? null,
    supportsCompletion: provider.supportsCompletion, maxInputCharactersPerTurn: provider.maxInputCharactersPerTurn };
}

function planPreparationCommand(provider: ReturnType<ScriptedProviderRegistry["resolve"]>) {
  const prepare = provider.prepareImplement?.bind(provider);
  return prepare ? { prepareImplement: (input: Parameters<typeof prepare>[0]) => Effect.tryPromise({
    try: () => prepare(input),
    catch: (cause) => new ProviderOperationFailed({ provider: provider.id, operation: "prepareImplement", cause }),
  }) } : {};
}

function lifecycleCommands(provider: ReturnType<ScriptedProviderRegistry["resolve"]>) {
  const waitForSessionExit = "waitForSessionExit" in provider && typeof provider.waitForSessionExit === "function"
    ? provider.waitForSessionExit.bind(provider) : undefined;
  const commands = {
    shutdown: () => Effect.tryPromise({
      try: () => Promise.resolve(provider.shutdown()),
      catch: (cause) => new ProviderOperationFailed({ provider: provider.id, operation: "shutdown", cause }),
    }),
    discardSession: (sessionId: string) => Effect.tryPromise({
      try: () => {
        if (!isSessionEvictable(provider)) throw new Error("Test provider cannot discard sessions");
        return Promise.resolve(provider.discardSession(sessionId));
      },
      catch: (cause) => new ProviderOperationFailed({ provider: provider.id, operation: "discardSession", cause }),
    }),
    ...(waitForSessionExit ? { waitForSessionExit: (sessionId: string, timeoutMs?: number) => Effect.tryPromise({
      try: () => Promise.resolve(waitForSessionExit(sessionId, timeoutMs)),
      catch: (cause) => new ProviderOperationFailed({ provider: provider.id, operation: "waitForSessionExit", cause }),
    }) } : {}),
  };
  const discardSession = commands.discardSession;
  // Some harnesses cache this object before a test adds eviction support to its scripted provider.
  Object.defineProperty(commands, "discardSession", {
    enumerable: true,
    get: () => isSessionEvictable(provider) ? discardSession : undefined,
  });
  return commands;
}

function childTurnCommands(provider: ReturnType<ScriptedProviderRegistry["resolve"]>) {
  if (!isChildTurnCancellable(provider)) return {};
  return { interruptChildTurn: (...args: Parameters<typeof provider.interruptChildTurn>) => Effect.tryPromise({
    try: () => provider.interruptChildTurn(...args),
    catch: (cause) => new ProviderOperationFailed({ provider: provider.id, operation: "interruptChildTurn", cause }),
  }) };
}

function approvalCommands(provider: ReturnType<ScriptedProviderRegistry["resolve"]>) {
  const resolveApproval = provider.resolveApproval?.bind(provider);
  return {
    ...(isApprovalReviewCapable(provider) ? { getApprovalReviewSupport: (...args: Parameters<typeof provider.getApprovalReviewSupport>) => Effect.tryPromise({
      try: () => provider.getApprovalReviewSupport(...args),
      catch: (cause) => new ProviderOperationFailed({ provider: provider.id, operation: "getApprovalReviewSupport", cause }),
    }) } : {}),
    on: <Event extends keyof NativeProviderEvents>(event: Event, handler: (payload: NativeProviderEvents[Event]) => void) => {
      Reflect.apply(provider.on, provider, [event, handler]);
      return () => {
        if ("off" in provider && typeof provider.off === "function") Reflect.apply(provider.off, provider, [event, handler]);
      };
    },
    listPendingApprovals: provider.listPendingApprovals?.bind(provider),
    ...(resolveApproval ? { resolveApproval: (...args: Parameters<typeof resolveApproval>) => Effect.tryPromise({
      try: () => resolveApproval(...args),
      catch: (cause) => new ProviderOperationFailed({ provider: provider.id, operation: "resolveApproval", cause }),
    }) } : {}),
  };
}

function hasCanonicalCommands(provider: ReturnType<ScriptedProviderRegistry["resolve"]>): provider is ReturnType<ScriptedProviderRegistry["resolve"]> & Pick<ScriptedCodexProvider,
  "setCanonicalTurnDeliveryFailureHandler" | "fenceCanonicalTurnEvents" | "retireCanonicalTurnEvents"> {
  return "setCanonicalTurnDeliveryFailureHandler" in provider && typeof provider.setCanonicalTurnDeliveryFailureHandler === "function"
    && "fenceCanonicalTurnEvents" in provider && typeof provider.fenceCanonicalTurnEvents === "function"
    && "retireCanonicalTurnEvents" in provider && typeof provider.retireCanonicalTurnEvents === "function";
}
