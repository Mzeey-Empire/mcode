# 0037: Adopt Effect 4 for non-React code

Status: Accepted

Date: 2026-12-08

## Context

The server, the provider adapters, the Electron main process and the web
transport manage processes, sockets, timers, retries and cancellation by hand:
an ordered shutdown coordinator with a grace controller and watchdog, a
mailbox scheduler with leases and worker-loss recovery, retry timers, several
hundred `AbortController` uses, and `try/finally` cleanup. Errors cross
layers as thrown classes, result unions and serialized worker messages, and
tsyringe wires dependencies at runtime.

A `Promise<T>` does not say what it fails with, what it needs, or what it
must release. Coding agents write most of Mcode's code, and they learn about a
missed failure, a missing dependency or a leaked process only from a live run.

## Decision

Mcode adopts Effect 4 (`effect`, pinned `~4.2.1`) for all non-React code.
Effect makes failures, dependencies and resource lifetimes part of each
function's type. The type alone does not reject an unhandled failure:
`Effect.runPromise` accepts an effect with any error type and returns a
Promise that rejects. So every boundary that runs Effect code (RPC handlers,
MCP tool handlers, the provider facade, the React thin API, worker message
handlers) goes through Mcode's boundary runner, which accepts only an effect
whose error channel is `never`. Passing an effect with an unmapped failure to
it is a compile error, and a missing service is a compile error where layers
are provided. Scoped acquisition registers cleanup next to the acquisition,
but nothing stops unscoped acquisition; a CI coverage check lists raw effect
owners (child processes, workers, sockets and servers, filesystem
watchers, timers, `AbortController`, tsyringe) outside Effect code against a
reviewed allowlist.

- **Effect owns effects.** Processes, workers, sockets and servers,
  filesystem watchers, timers, retries, cancellation,
  resource scopes, service wiring and typed errors in `apps/server`,
  `packages/providers`, the `apps/desktop` main process, web lifecycle
  code (transport, browser automation host, terminal client, thread
  subscription reconciliation, hydration and save schedulers), and the
  lifecycle code in `packages/shared`.
- **Pure functions stay plain.** `packages/thread-orchestration`, failure
  classifiers, event mappers and reducers are called from Effect code
  unchanged. Rewriting them adds cost and no guarantee. `packages/agent-model`
  is pure and `packages/browser-conformance` is test-only; both stay plain.
- **zod stays for wire contracts.** `packages/contracts` keeps zod. Effect
  code wraps zod parsing at each boundary and turns a parse failure into a
  typed error, keeping each boundary's existing wire mapping per direction.
  Effect's own RPC and HTTP modules, which require Effect Schema,
  are not used for the wire layer.
- **React stays plain.** Components, hooks and Zustand stores call Effect
  services through a thin API: `start`, Promise-returning commands,
  `subscribe` returning an unsubscribe function, and `dispose`.
- **One runtime per process or worker.** The server's runtime is disposed
  inside the existing shutdown sequence. Shutdown keeps its separate
  persistence deadline and database-close reserve as well as the grace period
  and watchdog, so a hung service cannot stop accepted turn output from being
  saved. Until the provider interface is Effect-native, provider adapters run
  on a runtime the server passes in through the provider host ports, and the
  server's runtime owns and disposes them. Each Bun worker that runs Effect
  code owns its own runtime; messages between threads stay explicit data.
- **Expand, then contract.** tsyringe and Effect layers coexist, and the
  provider package keeps its Promise and event facade, until every consumer
  has moved. Then tsyringe and the facade are deleted. The provider interface
  type then moves from `packages/contracts` to the provider package, so
  contracts stays zod and free of Effect. A resource has one owner that closes
  it at any time.
- **Minor upgrades are deliberate.** The `~` range takes patch releases
  only. Effect 4 changed many v3 APIs, and models mostly know v3. The v3
  member names (`Context.Tag`, `Effect.Service`, `Layer.scoped`,
  `Effect.async`, `Effect.catchAll`) already fail the typecheck in 4.2.1, so
  an internal guide page lists them with their replacements. A lint rule in
  `packages/oxlint-plugin` targets what the typecheck misses: imports of
  `@effect/platform`, whose npm latest is still the v3 line, and of the
  packages Effect 4 merged into `effect` (such as `@effect/schema`). Old 0.x
  versions of the platform packages share import names with the v4 ones, so
  the lint rule cannot see them; pinning the version in one place covers them.
- **Tests stay on Vitest 4.1.** `@effect/vitest` 4.2.1 requires Vitest 5, so
  Effect tests use plain Vitest with a small Mcode helper.

## Consequences

- Behaviour does not change. Each migration slice keeps the app working and
  the tests green. Quit keeps its packaged and dev split: the packaged app
  leaves its server running for a fast relaunch, dev quit stops it, and
  provider processes stop when the server stops.
- The first slice must prove Effect through tsc-rs, Vitest under Bun, the Vite
  web build, the CommonJS Electron main bundle, the SWC-compiled server and
  the compiled Bun binary, and run Effect code in each shipped surface, before
  product code depends on it.
- A slice that touches a hot path runs the repo's heavy stream save, SQLite
  profile or app startup harness on its own merge-base and on its head, on the
  same machine in the same session, and compares that pair on the metrics the
  harness reports (startup p50 and p90, SQLite medians, heavy stream lag p50
  and p95). Higher time is worse. A calibration step before any migration measures
  run-to-run variation and sets each harness's run count to stay under 5%, or
  records a larger bound a harness can support. On each compared metric the
  head may be at most 5% slower than the merge-base, unless calibration
  recorded a larger bound for that harness, in which case that bound replaces
  5% for that harness.
- The migration is complete when the coverage check reports no unlisted
  effect owner.
- During the migration the codebase has two styles and two dependency
  systems. The tracking epic lists the slices and their order.
