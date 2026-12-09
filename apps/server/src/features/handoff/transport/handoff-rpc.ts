import type { z } from "zod";
import type { WS_METHODS, WsMethodName } from "@mcode/contracts/ws/methods";
import type { HandoffStorage } from "../index.js";

type HandoffMethod = "handoff.readLatest";

/** Defines dependencies required to route validated Handoff RPC calls. */
export interface HandoffRouterDeps {
  handoffStorage: HandoffStorage;
}

type HandoffParamsByMethod = {
  [Method in HandoffMethod]: z.output<ReturnType<typeof WS_METHODS>[Method]["params"]>;
};

type HandoffHandlerMap = {
  [Method in HandoffMethod]: (deps: HandoffRouterDeps, params: HandoffParamsByMethod[Method]) => Promise<unknown> | unknown;
};

const handoffHandlers: HandoffHandlerMap = {
  "handoff.readLatest": (deps, params) => deps.handoffStorage.readLatest(params.threadId),
};

/** Checks whether a method belongs to the Handoff RPC family. */
export function isHandoffRpcMethod(method: WsMethodName): method is HandoffMethod {
  return Object.hasOwn(handoffHandlers, method);
}

/** Routes validated Handoff RPC parameters. */
export async function routeHandoffRpc<Method extends HandoffMethod>(
  method: Method,
  params: HandoffParamsByMethod[Method],
  deps: HandoffRouterDeps,
): Promise<unknown> {
  if (!isHandoffRpcMethod(method)) throw new Error(`Unsupported Handoff method: ${method}`);
  return await handoffHandlers[method](deps, params);
}
