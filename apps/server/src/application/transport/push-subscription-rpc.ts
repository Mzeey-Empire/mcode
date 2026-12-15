import type { z } from "zod";
import type { WS_METHODS, WsMethodName, SetThreadSubscriptionsInput } from "@mcode/contracts/ws/methods";
import type { CanonicalAgentProgressRecovery } from "@mcode/contracts/models/canonical-agent-progress";
import type { WebSocket } from "ws";
import type { CanonicalAgentBoundary } from "../../features/agents/index.js";
import type { CanonicalAcceptedProgress } from "../../features/agents/canonical/canonical-accepted-progress.js";
import {
  setClientThreadSubscriptions,
  subscribeClientToThread,
  unsubscribeClientFromThread,
} from "./push.js";

type PushSubscriptionMethod =
  | "push.subscribeThread"
  | "push.unsubscribeThread"
  | "push.setThreadSubscriptions";

/** Defines dependencies required to route connection-owned push subscription RPC calls. */
export interface PushSubscriptionRouterDeps {
  replay?: import("../../features/replay/replay-runtime.js").ReplayRuntime;
  canonicalSink: CanonicalAgentBoundary;
  canonicalProgress?: Pick<CanonicalAcceptedProgress, "recover">;
}

type PushSubscriptionParamsByMethod = {
  [Method in PushSubscriptionMethod]: z.output<ReturnType<typeof WS_METHODS>[Method]["params"]>;
};

type PushSubscriptionHandlerMap = {
  [Method in PushSubscriptionMethod]: (deps: PushSubscriptionRouterDeps, params: PushSubscriptionParamsByMethod[Method], client: WebSocket | undefined) => unknown;
};

const pushSubscriptionHandlers: PushSubscriptionHandlerMap = {
  "push.subscribeThread": (_deps, params, client) => {
    if (client) subscribeClientToThread(client, params.threadId);
  },
  "push.unsubscribeThread": (_deps, params, client) => {
    if (client) unsubscribeClientFromThread(client, params.threadId);
  },
  "push.setThreadSubscriptions": (deps, params, client) => {
    if (!client) return { canonicalRecoveries: [] };
    setClientThreadSubscriptions(client, params.threadIds);
    const canonicalRecoveries = recoverSubscriptions(deps, params);
    return { canonicalRecoveries };
  },
};

function recoverReplay(deps: PushSubscriptionRouterDeps, threadId: string): CanonicalAgentProgressRecovery | undefined {
  const engine = deps.replay?.engine;
  const replay = engine?.generationForThread(threadId);
  if (!replay || !engine) return undefined;
  const through = engine.positionForThread(threadId);
  return { phase: "recovery", threadId, replay, epoch: `replay:${replay.fixtureId}:${replay.generation}`,
    acceptedThrough: through, savedThrough: through,
    durable: deps.canonicalSink.recoverThread(threadId, { conversationRevision: Number.MAX_SAFE_INTEGER, rosterRevision: 0 }),
    retained: [], loss: "none" };
}

function recoverSubscriptions(deps: PushSubscriptionRouterDeps, params: SetThreadSubscriptionsInput): CanonicalAgentProgressRecovery[] {
  return params.threadIds.map((threadId) => {
    const replay = recoverReplay(deps, threadId);
    if (replay) return replay;
    const revision = params.revisions?.[threadId] ?? { conversationRevision: 0, rosterRevision: 0 };
    if (deps.canonicalProgress) return deps.canonicalProgress.recover(threadId, revision, params.progressCursors?.[threadId]);
    return { phase: "recovery", threadId, epoch: `durable:${threadId}`, acceptedThrough: 0, savedThrough: 0,
      durable: deps.canonicalSink.recoverThread(threadId, revision), retained: [], loss: "none" };
  });
}

/** Checks whether a method belongs to the connection-owned push subscription RPC family. */
export function isPushSubscriptionRpcMethod(method: WsMethodName): method is PushSubscriptionMethod {
  return Object.hasOwn(pushSubscriptionHandlers, method);
}

/** Routes validated connection-owned push subscription RPC parameters. */
export function routePushSubscriptionRpc<Method extends PushSubscriptionMethod>(
  method: Method,
  params: PushSubscriptionParamsByMethod[Method],
  deps: PushSubscriptionRouterDeps,
  client: WebSocket | undefined,
): unknown {
  if (!isPushSubscriptionRpcMethod(method)) {
    throw new Error(`Unsupported push subscription method: ${method}`);
  }
  return pushSubscriptionHandlers[method](deps, params, client);
}
