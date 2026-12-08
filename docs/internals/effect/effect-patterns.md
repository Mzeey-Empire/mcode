# Effect patterns

Use the root catalog's Effect 4 pin. Keep Effect inside services and expose a
small Promise API to code that has not migrated. Examples below are excerpts
from the linked, typechecked source, not a second implementation.

## Services and layers

From [probe.ts](../../../../packages/shared/src/effect/probe.ts):

```ts
export class EffectProbe extends Context.Service<
  EffectProbe,
  {
    readonly check: (surface: string) => Effect.Effect<string, ProbeUnavailable>;
  }
>()("@mcode/shared/effect/EffectProbe") {}
```

Yield the service inside `Effect.gen`; provide its implementation with a layer.
`makeEffectProbeLayer` uses `Layer.effect(EffectProbe)(Effect.gen(...))`.
The layer owns construction; consumers depend on the service, not that factory.

## Scoped resources

Every acquisition of a process, socket, worker or timer is scoped. Register its
release with `Effect.acquireRelease`; use `Layer.effect` for a service resource
or `Effect.scoped` for a local lifetime. Do not launch detached work with no owner.

The acquisition in [probe.ts](../../../../packages/shared/src/effect/probe.ts)
has this matching release:

```ts
yield* Effect.acquireRelease(
  Effect.sync(() => {
    counts.acquired += 1;
    return counts;
  }),
  (resource) =>
    Effect.sync(() => {
      resource.released += 1;
    }),
);
```

This excerpt is inside `Effect.gen` in that source. Its finalizer runs on
success, failure and interruption.
For a managed runtime, the owner must call `dispose()` to close its layer scope.

## Tagged errors

From [probe.ts](../../../../packages/shared/src/effect/probe.ts):

```ts
export class ProbeUnavailable extends Data.TaggedError("ProbeUnavailable")<{
  readonly surface: string;
}> {}
```

Expected failures use the typed error channel. Recover with `Effect.catchTag`
or `Effect.catchTags` at the boundary that knows the response. Do not convert
every failure into a defect to satisfy the runner's type.

## Zod at the boundary

Pass the owning boundary's zod schema to `decodeRequest`, `decodeParams` or
`decodeResult` from
[guide.typetest.ts](../../../../packages/shared/src/effect/__typetests__/guide.typetest.ts).
Their structural `BoundarySchema<A>` accepts zod's `parse` method without adding
a zod runtime dependency to shared. Each turns a thrown parse failure into its
own tagged error, retaining the cause:

```ts
export function decodeParams<A>(schema: BoundarySchema<A>, input: unknown) {
  return Effect.try({ try: () => schema.parse(input), catch: (cause) => new InvalidParams({ cause }) });
}
```

The same file's `mapWireErrors` is an example JSON-RPC boundary: invalid request
envelopes map to `-32600`, invalid incoming params to `-32602`, and invalid outgoing
results to `-32603`. Keep each boundary's existing wire mapping per direction.
There is no single decode error shared across those directions. Validate external
input before service logic and outgoing values before transport serialization.

## Boundary runner

Effect run functions are called only inside the boundary runner and runtime
setup. Tests have the dedicated `runWithLayer` helper. Production callers use
`makeBoundaryRunner` for a managed runtime or `runBoundary` for service-free code.

From [boundary.ts](../../../../packages/shared/src/effect/boundary.ts):

```ts
export interface BoundaryRunner<R> {
  /** Runs `effect` on the runtime's services. Defects and interruptions still reject; typed failures cannot reach the Promise. */
  readonly run: <A>(effect: Effect.Effect<A, never, R>) => Promise<A>;
}
```

Map typed failures first and provide all services. Layer construction failures
must also be mapped before creating a runtime accepted by `makeBoundaryRunner`.
Defects and interruption can still reject. The negative compile examples in
[boundary.typetest.ts](../../../../packages/shared/src/effect/__typetests__/boundary.typetest.ts)
guard against unmapped failures and missing services.

## Promise facade

`makeProbeFacade` in
[guide.typetest.ts](../../../../packages/shared/src/effect/__typetests__/guide.typetest.ts)
creates the runtime once and exposes `check(surface): Promise<ProbeReply>` and
`dispose()`. It maps `ProbeUnavailable` into a typed response before calling the
runner. Its public result is:

```ts
export type ProbeReply = { readonly ok: true; readonly value: string } | { readonly ok: false; readonly surface: string };
```

Promise callers inspect `ok`; they do not need to understand Effect services.
The facade owner awaits `dispose()` when its lifetime ends.

## React thin API

`makeProbeApi` in
[guide.typetest.ts](../../../../packages/shared/src/effect/__typetests__/guide.typetest.ts)
exposes `start()`, Promise commands, `subscribe(listener)` returning an unsubscribe,
and async `dispose()`. Start it in the component's owning lifecycle, forward
responses to state, unsubscribe on cleanup and dispose the owned API. Do not run
effects from render. The API's subscription cleanup is:

```ts
subscribe(listener: (reply: ProbeReply) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
},
```

## Tests

Use plain Vitest and `runWithLayer`, not `@effect/vitest`. The installed Vitest
version does not meet that adapter's requirement. The helper in
[testing.ts](../../../../packages/shared/src/effect/testing.ts) closes the layer
scope before its Promise settles. From
[probe.test.ts](../../../../packages/shared/src/effect/__tests__/probe.test.ts):

```ts
const counts = newProbeCounts();

const during = await runWithLayer(
  probeSurface("server").pipe(Effect.map(() => ({ ...counts }))),
  makeEffectProbeLayer({ counts }),
);

expect(during).toEqual({ acquired: 1, released: 0 });
expect(counts).toEqual({ acquired: 1, released: 1 });
```

That existing suite also uses `runWithLayer` to prove release after failures and
defects. Assert results and resource cleanup, not only that a function was called.

## Effect 3 to Effect 4

Names below are checked against installed Effect 4.2.1 declarations. The lint
rule rejects package specifiers, including subpaths; it does not police member
names, which the compiler checks.

| Effect 3 | Effect 4 |
| --- | --- |
| `Context.Tag`, `Effect.Tag` | `Context.Service` |
| `Effect.Service` | `Context.Service` plus an explicit layer |
| `Layer.scoped` | `Layer.effect` (its effect runs in the layer scope) |
| `Effect.async` | `Effect.callback` |
| `Effect.catchAll` | `Effect.catch` |
| `@effect/platform` | `effect/http`, `effect/http-api`, `effect/process`, `effect/socket`, core modules such as `FileSystem` from `effect` |
| `@effect/schema` | `Schema` from `effect` |
| `@effect/rpc` | `effect/rpc` |
| `@effect/sql` | `effect/sql` |
| `@effect/cluster` | `effect/cluster` |
| `@effect/experimental` | `effect/persistence` or `effect/reactivity`, depending on the API |
| `@effect/workflow` | `effect/workflow` |
| `@effect/ai` | `effect/ai` |
| `@effect/cli` | `effect/cli` |

Evidence: the installed `effect/package.json` exports these namespaces; its
README's core modules section describes the merged packages. `Schema.d.ts`,
`FileSystem.d.ts`, the namespace `index.d.ts` files, and `Context.d.ts`,
`Layer.d.ts`, `Effect.d.ts` declare the replacements. In 4.2.1 these paths have
no `unstable` prefix. Experimental persistence exports include `PersistedQueue`
and `RateLimiter`; reactivity exports include `Reactivity`.

Old 0.x versions of `@effect/platform-bun`, `@effect/platform-node` and
`@effect/platform-browser` share import names with v4. The lint rule cannot see
their versions, so the catalog pin covers them. These packages and their
subpaths remain allowed. A matching export path does not imply an unchanged
API: inspect the v4 declarations when migrating a member.
