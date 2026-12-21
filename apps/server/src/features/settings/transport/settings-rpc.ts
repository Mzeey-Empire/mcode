import type { z } from "zod";
import type { WS_METHODS, WsMethodName } from "@mcode/contracts/ws/methods";
import { SettingsSchema, type Settings } from "@mcode/contracts/models/settings";
import { type BoundaryRunner } from "@mcode/shared/effect";
import { Effect } from "effect";
import type { SettingsService, SettingsUpdateError } from "../settings-service.js";

type SettingsMethod = "settings.get" | "settings.update";

/** Defines dependencies required to route validated Settings RPC calls. */
export interface SettingsRouterDeps {
  settingsService: SettingsService;
  effectRunner: BoundaryRunner<never>;
}

type SettingsParamsByMethod = {
  [Method in SettingsMethod]: z.output<ReturnType<typeof WS_METHODS>[Method]["params"]>;
};

type SettingsHandlerMap = {
  [Method in SettingsMethod]: (deps: SettingsRouterDeps, params: SettingsParamsByMethod[Method]) => Promise<unknown> | unknown;
};

const settingsHandlers: SettingsHandlerMap = {
  "settings.get": (deps) => runSettings(deps, deps.settingsService.getEffect),
  "settings.update": (deps, params) => runSettings(deps, deps.settingsService.updateEffect(params)),
};

function internalError(error: SettingsUpdateError) {
  return Effect.succeed({ error: new Error(error.message) });
}

async function runSettings(deps: SettingsRouterDeps, program: Effect.Effect<Settings, SettingsUpdateError>) {
  const reply = await deps.effectRunner.run(program.pipe(
    Effect.map((value) => {
      const result = SettingsSchema().safeParse(value);
      return result.success ? { result: result.data } : { error: new Error(result.error.message) };
    }),
    Effect.catchTags({
      InvalidSettings: internalError,
      EveryProviderDisabled: internalError,
      SettingsWriteFailed: internalError,
      SettingsWritesBlocked: internalError,
    }),
    Effect.catchDefect((cause) => Effect.succeed({ error: cause instanceof Error ? cause : new Error(String(cause)) })),
  ));
  if ("error" in reply) throw reply.error;
  return reply.result;
}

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
