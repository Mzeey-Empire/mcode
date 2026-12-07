# Mcode docs

Start with [AGENTS.md](../AGENTS.md), [CONTEXT.md](../CONTEXT.md), and [ARCHITECTURE.md](../ARCHITECTURE.md).

Most code changes do not need a documentation update. Follow the
[documentation rules](../AGENTS.md#documentation) before adding or updating a page.

## Internals

Architectural decisions and their reasons, cross-component constraints, and
implementation traps that are hard to discover from the source.

Internal guides are grouped in topic subfolders. Use this index to find a guide.

### Conversation

- [Narrative pipeline](internals/conversation/narrative-pipeline.md): timeline derivation and event traps
- [Chat fork handoff](internals/conversation/chat-fork-handoff.md)
- [Composer drafts](internals/conversation/composer-drafts.md): draft ownership, attachment transfer, and dispatch restoration
- [Composer overlays](internals/conversation/composer-overlays.md)
- [Plan records](internals/conversation/plan-records.md): writer ownership and durable versions

### Providers

- [Provider architecture](internals/providers/provider-architecture.md): adapter contract and SessionRuntime convention
- [Codex app-server trace](internals/providers/codex-app-server-trace.md): observed Codex protocol evidence
- [Codex narrative spec](internals/providers/codex-narrative-spec.md): Codex event-to-narrative mapping
- [Cursor SDK migration handoff](internals/providers/cursor-sdk-migration.md): deferred migration context
- [Mcode runtime agent instructions](internals/providers/mcode-agent-instructions.md)

### Projects

- [Project environments](internals/projects/environment.md): Setup admission, command approval, and Action lifecycle
- [Completed-thread worktree cleanup](internals/projects/thread-cleanup.md)
- [Sidebar threads](internals/projects/sidebar-threads.md): activity time, linked PRs, held completion, auto-complete, and the client-derived model

### Review

- [Pull request mutations](internals/review/pull-request-mutations.md)
- [Pull request review worktrees](internals/review/pull-request-review-worktrees.md)
- [Pull request saved copies](internals/review/pull-request-saved-copies.md)
- [Turn changes](internals/review/turn-diff-review.md)

### Renderer

- [UI component registry](internals/renderer/ui-components.md): component rules and live verification
- [Shiki in the web worker](internals/renderer/shiki-worker.md)

### Runtime

- [Terminal lifecycle](internals/runtime/terminal-lifecycle.md): shell ownership, host recovery, and packaged runtime constraints
- [Browser v2 operations](internals/runtime/browser-v2-rollout.md): automation lifecycle and guest security boundaries
- [Agent workflow](internals/runtime/agent-workflow.md): implementation and focused-check workflow

### Performance

- [Performance audit checklist](internals/performance/performance-audit.md)
- [Terminal workload corpus](internals/performance/terminal-workload-corpus.md)
- [SQLite performance profile](internals/performance/sqlite-performance-profile.md)

### CI

- [Pull request CI](internals/ci/pull-request-ci.md): runner choice, serial tests, and cache and sandbox traps

### Testing

- [Writing tests](internals/testing/writing-tests.md): what a test must catch, banned patterns, and per-file cost

### Persistence and settings

- [Database migrations](internals/persistence/db-migrations.md)
- [Settings schema conventions](internals/persistence/settings-schema.md)

## Architecture decision records

Point-in-time decisions. New ADRs take the next free number below. Numbers
0018 and 0020 are each used twice historically; start new ADRs at 0029.

- [0001: Provider CLI discovery is per-provider; version policy is the one provider-blind seam](adr/0001-per-provider-cli-discovery-shared-version-policy.md)
- [0002: Preview tab discard policy](adr/0002-preview-tab-discard-policy.md)
- [0003: No in-app multi-engine browser preview](adr/0003-no-in-app-multi-engine-browser-preview.md)
- [0004: Right panel state split and singleton tabs](adr/0004-workspace-global-right-panel-singleton-tabs.md)
- [0005: Two-tier default open-in app](adr/0005-two-tier-default-open-in-app.md)
- [0006: External terminal launch does not share ShellEnvResolver](adr/0006-external-terminal-launch-no-shell-resolver-sharing.md)
- [0007: Branch comparison defaults upstream-first with three-dot range](adr/0007-branch-comparison-default-and-range.md)
- [0008: Backend memory policy](adr/0008-backend-memory-policy.md)
- [0009: Goals are thread state with transcript receipts](adr/0009-goals-are-thread-state-with-transcript-receipts.md)
- [0010: Terminal views detach; shell sessions persist](adr/0010-terminal-view-detach-shell-session-persists.md)
- [0011: Review default view per thread](adr/0011-review-default-view-per-thread.md)
- [0012: Right-panel container state per thread](adr/0012-right-panel-state-per-thread.md)
- [0013: Thread recap generation and caching](adr/0013-thread-recap-generation-and-caching.md)
- [0014: Persist typed mention metadata](adr/0014-persist-typed-mention-metadata.md)
- [0015: Branchless worktrees for new isolated threads](adr/0015-branchless-worktrees-for-new-isolated-threads.md)
- [0016: Preview rendering host switch](adr/0016-preview-rendering-host-switch.md)
- [0017: Separate maintained tests from disposable verification](adr/0017-separate-maintained-tests-from-disposable-verification.md)
- [0018: Codex app-server owns capability catalogs](adr/0018-codex-app-server-owns-capability-catalogs.md)
- [0018: Use the visible preview for agent browser automation](adr/0018-use-the-visible-preview-for-agent-browser-automation.md)
- [0019: Thread conversation residency ownership](adr/0019-thread-conversation-residency-ownership.md)
- [0020: Delete superseded nightly releases](adr/0020-delete-superseded-nightly-releases.md)
- [0020: Repeatable terminal tabs in right-panel order](adr/0020-repeatable-terminal-tabs-in-right-panel-order.md)
- [0021: Thread control authority and lifecycle](adr/0021-thread-control-authority-and-lifecycle.md)
- [0022: Server-owned streaming durability and provider-native recovery](adr/0022-server-owned-streaming-durability-and-provider-native-recovery.md)
- [0023: Durable plan versions](adr/0023-durable-plan-versions.md)
- [0024: One browser profile per project](adr/0024-one-browser-profile-per-project.md)
- [0025: Reasoning keeps the narrative persistence path](adr/0025-reasoning-keeps-the-narrative-persistence-path.md)
- [0026: The rail lists tools; terminals and Browser pages are row-1 tabs](adr/0026-rail-lists-tools-terminals-and-pages-are-row-1-tabs.md)
- [0027: Turn revert restores pre-turn content](adr/0027-turn-revert-restores-pre-turn-content.md)
- [0028: Branch compares a picked compare ref against a picked base](adr/0028-branch-operands-both-sides.md)
- [0029: Browser control stays with the user until Hand back](adr/0029-browser-control-stays-with-the-user-until-hand-back.md)
- [0030: One shared database, guarded by the ledger and a compatibility floor](adr/0030-shared-database-with-ledger-guard-and-compatibility-floor.md)
- [0031: Handoff v2, one budgeted transcript selection for switch, fork, and recovery](adr/0031-handoff-v2-budgeted-transcript-selection.md)
- [0032: Delegation wakes the Coordinator and stays within its Permission mode](adr/0032-delegation-wakes-the-coordinator-within-its-permission-mode.md)
- [0033: Delegated threads are sub-agents](adr/0033-delegated-threads-are-sub-agents.md)
- [0034: Ask me gates writes, network, and commands outside the project](adr/0034-ask-me-gates-writes-network-and-outside-commands.md)
- [0035: A No project thread lives in a hidden workspace](adr/0035-no-project-thread-lives-in-a-hidden-workspace.md)
- [0036: Move a No project thread into a project](adr/0036-move-a-no-project-thread-into-a-project.md)

## Agent runbooks

Procedures for agents operating this repository.

- [Runtime](agents/runtime.md): startup commands, environment variables, artifacts, write boundaries
- [Domain](agents/domain.md): domain docs for agent consumption
- [Issue tracker](agents/issue-tracker.md): GitHub issue workflows
- [Triage labels](agents/triage-labels.md)
- [CI failures](agents/ci-failures.md): find the failing test in a CI job without downloading its whole log
- [Diagnostics](agents/diagnostics.md): read a stuck thread's recording with `bun run diag` instead of reproducing it

## User docs

`docs/user/` holds task-oriented guides in the product's voice. Not yet
populated; see the [documentation rules](../AGENTS.md#documentation) before
adding pages.

## References and working material

- [Settings reference](settings/reference.md): per-setting reference for `settings.json`
- `design/`, `performance/`, `plans/`, `research/`, and
  `security/` hold point-in-time working material. They are not maintained
  documentation; move durable knowledge into `docs/internals/` or an ADR.
