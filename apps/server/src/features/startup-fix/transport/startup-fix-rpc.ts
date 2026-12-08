import type { StartupFixStartInput } from "@mcode/contracts/startup-fix";
import type { WsMethodName } from "@mcode/contracts/ws/methods";
import type { StartupFixService } from "../startup-fix-service.js";

type Params = {
  "startupFix.start": StartupFixStartInput;
  "startupFix.stop": { threadId: string };
  "startupFix.list": { threadId: string };
};

/** Dependencies for the validated fix RPC family. */
export interface StartupFixRouterDeps {
  startupFixService: Pick<StartupFixService, "start" | "stop" | "list">;
}

type HandlerMap = { [Method in keyof Params]: (deps: StartupFixRouterDeps, params: Params[Method]) => unknown };
const handlers: HandlerMap = {
  "startupFix.start": (deps, params) => deps.startupFixService.start(params),
  "startupFix.stop": (deps, params) => deps.startupFixService.stop(params.threadId, "user"),
  "startupFix.list": (deps, params) => deps.startupFixService.list(params.threadId),
};

/** Recognize the startup fix RPC family. */
export function isStartupFixRpcMethod(method: WsMethodName): method is keyof Params {
  return Object.hasOwn(handlers, method);
}

/** Route validated repair requests to the relationship owner. */
export function routeStartupFixRpc<Method extends keyof Params>(method: Method, params: Params[Method], deps: StartupFixRouterDeps): unknown {
  return handlers[method](deps, params);
}
