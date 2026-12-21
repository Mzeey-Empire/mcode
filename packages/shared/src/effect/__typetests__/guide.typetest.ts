import { Data, Effect, ManagedRuntime } from "effect";
import { makeBoundaryRunner } from "../boundary.js";
import { EffectProbeLive, probeSurface } from "../probe.js";

/** A zod schema's parse contract, without adding a runtime dependency here. */
interface BoundarySchema<A> {
  readonly parse: (input: unknown) => A;
}

/** Invalid incoming request envelope. */
export class InvalidRequest extends Data.TaggedError("InvalidRequest")<{ readonly cause: unknown }> {}
/** Invalid incoming command parameters. */
export class InvalidParams extends Data.TaggedError("InvalidParams")<{ readonly cause: unknown }> {}
/** Invalid outgoing command result. */
export class InvalidResult extends Data.TaggedError("InvalidResult")<{ readonly cause: unknown }> {}

/** Decode with the boundary's zod schema and retain its direction-specific error. */
export function decodeRequest<A>(schema: BoundarySchema<A>, input: unknown) {
  return Effect.try({ try: () => schema.parse(input), catch: (cause) => new InvalidRequest({ cause }) });
}

/** Decode command parameters, keeping their failure distinct from the envelope. */
export function decodeParams<A>(schema: BoundarySchema<A>, input: unknown) {
  return Effect.try({ try: () => schema.parse(input), catch: (cause) => new InvalidParams({ cause }) });
}

/** Validate an outgoing result before sending it across the wire. */
export function decodeResult<A>(schema: BoundarySchema<A>, input: unknown) {
  return Effect.try({ try: () => schema.parse(input), catch: (cause) => new InvalidResult({ cause }) });
}

/** Example JSON-RPC failure; each real boundary keeps its own wire contract. */
export interface WireError {
  readonly code: number;
  readonly message: string;
}

/** Map only the typed failures this example boundary owns. */
export function mapWireErrors<A, R>(program: Effect.Effect<A, InvalidRequest | InvalidParams | InvalidResult, R>) {
  return program.pipe(Effect.catchTags({
    InvalidRequest: (): Effect.Effect<WireError> => Effect.succeed({ code: -32600, message: "Invalid request" }),
    InvalidParams: (): Effect.Effect<WireError> => Effect.succeed({ code: -32602, message: "Invalid params" }),
    InvalidResult: (): Effect.Effect<WireError> => Effect.succeed({ code: -32603, message: "Invalid result" }),
  }));
}

/** The Promise-facing result, with expected failures represented as values. */
export type ProbeReply = { readonly ok: true; readonly value: string } | { readonly ok: false; readonly surface: string };

/** Runtime setup owns the layer and its lifetime; callers receive Promise commands. */
export function makeProbeFacade() {
  const runtime = ManagedRuntime.make(EffectProbeLive);
  const boundary = makeBoundaryRunner(runtime);
  return {
    check: (surface: string): Promise<ProbeReply> => boundary.run(
      probeSurface(surface).pipe(
        Effect.map((value): ProbeReply => ({ ok: true, value })),
        Effect.catchTag("ProbeUnavailable", (error) => Effect.succeed<ProbeReply>({ ok: false, surface: error.surface })),
      ),
    ),
    dispose: () => runtime.dispose(),
  };
}

/** Thin React-facing API: its owner starts it and disposes it on unmount. */
export function makeProbeApi() {
  const listeners = new Set<(reply: ProbeReply) => void>();
  let facade: ReturnType<typeof makeProbeFacade> | undefined;
  return {
    start() {
      facade ??= makeProbeFacade();
    },
    async check(surface: string): Promise<ProbeReply> {
      if (!facade) {
        throw new Error("Start the probe API before issuing commands");
      }
      const reply = await facade.check(surface);
      for (const listener of listeners) {
        listener(reply);
      }
      return reply;
    },
    subscribe(listener: (reply: ProbeReply) => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async dispose() {
      const current = facade;
      facade = undefined;
      listeners.clear();
      await current?.dispose();
    },
  };
}
