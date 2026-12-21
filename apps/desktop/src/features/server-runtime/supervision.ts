import { Context, Effect, Layer, type Scope } from "effect";

/** Lifetime shared by desktop server recovery and power resources. */
export class DesktopServerSupervision extends Context.Service<
  DesktopServerSupervision,
  { readonly scope: Scope.Scope }
>()("@mcode/desktop/ServerSupervision") {}

/** Joins supervision to the existing Electron main runtime. */
export const DesktopServerSupervisionLive = Layer.effect(DesktopServerSupervision)(
  Effect.map(Effect.scope, (scope) => ({ scope })),
);
