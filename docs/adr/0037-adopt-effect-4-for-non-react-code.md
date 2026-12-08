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
function's type, so the typecheck reports what an agent forgot.

- **Effect owns effects.** Processes, sockets, timers, retries, cancellation,
  resource scopes, service wiring and typed errors in `apps/server`,
  `packages/providers`, the `apps/desktop` main process, and web lifecycle
  code (transport, browser automation host, terminal client, thread
  subscription reconciliation).
- **Pure functions stay plain.** `packages/thread-orchestration`, failure
  classifiers, event mappers and reducers are called from Effect code
  unchanged. Rewriting them adds cost and no guarantee.
- **zod stays for wire contracts.** `packages/contracts` keeps zod. Effect
  code wraps zod parsing at each boundary and turns a parse failure into a
  typed error. Effect's own RPC and HTTP modules, which require Effect Schema,
  are not used for the wire layer.
- **React stays plain.** Components, hooks and Zustand stores call Effect
  services through a thin API: `start`, Promise-returning commands,
  `subscribe` returning an unsubscribe function, and `dispose`.
- **One runtime per process or worker.** The server's runtime is disposed
  inside the existing shutdown sequence, under the grace period and watchdog.
  Each Bun worker that runs Effect code owns its own runtime; messages between
  threads stay explicit data.
- **Expand, then contract.** tsyringe and Effect layers coexist, and the
  provider package keeps its Promise and event facade, until every consumer
  has moved. Then tsyringe and the facade are deleted. A resource has one
  owner that closes it at any time.
- **Minor upgrades are deliberate.** The `~` range takes patch releases
  only. Effect 4 changed many v3 APIs, and models mostly know v3, so a lint
  rule in `packages/oxlint-plugin` rejects verified v3 APIs and names the v4
  replacement.

## Consequences

- Behaviour does not change. Each migration slice keeps the app working and
  the tests green.
- The first slice must prove Effect through tsc-rs, Vitest under Bun, the Vite
  web build, the CommonJS Electron main bundle, the SWC-compiled server and
  the compiled Bun binary before product code depends on it.
- Hot paths (narrative streaming, agent event publication, persistence
  batching) are measured before and after they move.
- During the migration the codebase has two styles and two dependency
  systems. The tracking epic lists the slices and their order.
