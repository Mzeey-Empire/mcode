# Mcode architecture

Mcode separates the Electron shell, browser-safe renderer, local server, and external provider processes. The server uses Node HTTP and WebSockets. Providers include Claude, Codex, Cursor, Gemini, OpenCode, Devin, and GitHub Copilot.

## Ownership boundaries

Transport handlers call services. Services coordinate work; repositories read data and submit named writes to the database owner. Contracts belong to their defining modules. Shared orchestration logic owns neither workers nor database connections.

The renderer imports browser-safe shared code. Review imports at that boundary.

Provider adapters translate provider protocols. They receive server authority through host ports and never own the application database. Provider-specific recovery and cancellation stay at this boundary. A failed Cursor or Devin session recovery must not silently start a replacement.

See [transport](apps/server/src/application/transport/), [orchestration](packages/thread-orchestration/), [provider adapters](packages/providers/src/), and [contracts](packages/contracts/src/).

## Admission, acceptance, and durability

A successful send acknowledges admission, not provider completion. Admission records the parent turn and user input before provider dispatch, with exact thread, turn, and execution identity.

Every admitted execution has a worker owner, lease, and mailbox. Late observations cannot act on a replacement execution. The host rejects observations without an execution owner.

Accepted progress has a server owner independent of execution workers. It validates, retains, reduces, and publishes progress before saving finishes. Accepted does not mean committed to SQLite. Only a contiguous acknowledged prefix can leave retention. Commands requiring durable state wait behind the retained suffix.

Retention survives worker loss but not a server crash. Recovery combines saved state with the retained suffix when available and reports loss rather than inventing progress. A storage failure alone must not cancel a provider; exhausted retention must stop execution explicitly.

Repositories use a physically read-only connection. One application database writer owns writes. See [accepted progress](apps/server/src/features/agents/canonical/canonical-accepted-progress.ts) and [persistence](apps/server/src/runtime/persistence/).

## Client lifetime

Reconnecting transport restores subscriptions, refreshes runtime state, and revalidates the selected conversation. It does not recreate a provider turn.

The thread store projects canonical progress. Conversation residency owns transcript activation and prefetch; the sidebar is not a second conversation cache. Browser and terminal hosts outlive panel mounts so switching panels keeps pages and shells alive.

Electron uses isolated webview guests; browser clients use iframes. Guest pages receive no Node integration and must remain behind the browser security boundary. See [browser](apps/web/src/features/preview/) and [terminal](apps/web/src/features/terminal/).

## Execution and shutdown

Thread, turn, execution attempt, and provider session have different lifetimes. Session eviction does not delete saved history. Startup recovery interrupts executions whose completion cannot be proved; retry creates a fresh execution and session.

Shutdown stops admission, settles work, stops providers, drains persistence, closes the writer, then closes transport and the read connection. Shutdown itself must not invent terminal outcomes. See [server bootstrap](apps/server/src/application/bootstrap/server-bootstrap.ts).

## Checkout and remote effects

Threads may share a worktree; a new worktree may remain branchless. Cleanup accounts for every linked thread before removing a checkout.

Preparing a pull request review task is local work. Remote mutations reread current GitHub state and preserve an unknown outcome until refresh can settle it. See [review worktrees](docs/internals/review/pull-request-review-worktrees.md) and [mutations](docs/internals/review/pull-request-mutations.md).
