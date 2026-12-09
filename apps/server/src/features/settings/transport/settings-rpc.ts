import type { z } from "zod";
import type { WS_METHODS, WsMethodName } from "@mcode/contracts/ws/methods";
import type { SettingsService } from "../settings-service.js";

type SettingsMethod = "settings.get" | "settings.update";

/** Defines dependencies required to route validated Settings RPC calls. */
export interface SettingsRouterDeps {
  settingsService: SettingsService;
}

type SettingsParamsByMethod = {
  [Method in SettingsMethod]: z.output<ReturnType<typeof WS_METHODS>[Method]["params"]>;
};

type SettingsHandlerMap = {
  [Method in SettingsMethod]: (deps: SettingsRouterDeps, params: SettingsParamsByMethod[Method]) => Promise<unknown> | unknown;
};

const settingsHandlers: SettingsHandlerMap = {
  "settings.get": (deps) => deps.settingsService.get(),
  "settings.update": (deps, params) => deps.settingsService.update(params),
};

/** Checks whether a method belongs to the Settings RPC family. */
export function isSettingsRpcMethod(method: WsMethodName): method is SettingsMethod {
  return Object.hasOwn(settingsHandlers, method);
}

/** Routes validated Settings RPC parameters. */
export async function routeSettingsRpc<Method extends SettingsMethod>(
  method: Method,
  params: SettingsParamsByMethod[Method],
  deps: SettingsRouterDeps,
): Promise<unknown> {
  if (!isSettingsRpcMethod(method)) throw new Error(`Unsupported Settings method: ${method}`);
  return await settingsHandlers[method](deps, params);
}
