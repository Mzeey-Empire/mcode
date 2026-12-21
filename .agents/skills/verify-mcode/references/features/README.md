# Mcode feature index

## Shared prerequisites

1. Run `bun run agent:setup`, then `bun run --shell system agent:up`, in this worktree when an area health command reports that the runtime is missing or stale.
2. Use the worktree that matches `.dev/ports.json`. Do not print its credentials.
3. Register this repository as an Mcode Workspace before a runtime live proof.
4. Log in to each provider CLI before its live proof.
5. Pass a real provider, model, and `--confirm-provider-call` to each runtime live proof.
6. Run the health command named by the affected feature file before proof collection.
7. Use each area cleanup command after you inspect its evidence.

Cursor, OpenCode, and Devin must be enabled before their model picker or `provider.listModels` can supply a live model. A disabled-provider response establishes that prerequisite only; it does not establish whether the CLI is installed, the account is authenticated, or quota is available. Record the attempted route and the missing prerequisite instead of choosing an unverified model.

## Proof and skip rules

- Drive a production UI, API, or CLI path. Do not treat a launch screen as proof.
- Capture the visual and non-visual evidence specified by the feature file.
- Record unavailable provider accounts, models, desktop controls, or cleanup failures as coverage gaps.
- A source audit, provider preflight, or partial journey does not pass a feature. Report the assertions actually proved and leave the remaining UI, reload, recovery, and provider variants unverified.
- Update this index and the affected feature file when observed behavior differs from this system. Run the affected proof again.

## Feature index

Hosts names the apps a feature runs on: `web`, `desktop`, `both`, or `api`. Layer is `integrated` when the proof asserts across more than one process, such as provider event to server to stored data to client reload, web and Electron on one server, or restart and reconnect. Otherwise it is `app`.

| User-visible area | Feature file | Hosts | Layer | Primary proof |
| --- | --- | --- | --- | --- |
| Thread cache restores the reading position and mounts only a transcript window | [Thread transcript](thread-transcript.md) | both | app | Electron scroll and cache proof, active turn, and reload |
| External local edits refresh Files, autocomplete, Mcode Browser Preview, and live Review without changing Last turn attribution | [Local workspace file invalidation](workspace-file-invalidation.md) | both | app | Runtime health and check, Mcode Browser journey, and focused watcher tests |
| Turn shows native agent changes, settles durably, and identifies Git fallback | [Turn native diff](turn-diff-review.md) | both | integrated | Codex composer and Review Electron proof, plus focused Git/RPC and migration checks |
| A thread starts, runs, stops, clears active state, and retains a cancelled reconnect snapshot | [Thread lifecycle](thread-lifecycle.md) | api | integrated | `runtime live --scenario stop` |
| Provider events become durable assistant conversation data | [Provider events and durability](provider-events-and-durability.md) | both | integrated | `runtime live --scenario completion` |
| Progress and terminal state update while saves wait; Retry save preserves event identities and does not rerun the provider | [Live progress and saving](provider-events-and-durability.md#live-progress-and-saving) | both | integrated | Native fixture Electron/web journeys and `live-durability.mjs check` |
| Consecutive replies settle while switching away and back during streaming | [Provider events and durability](provider-events-and-durability.md#consecutive-turns-and-navigation) | both | integrated | Real-provider Electron follow-ups, mid-turn navigation, idle observation, and reload |
| Seven active tasks keep event order while model and terminal controls settle | [Multi-surface journeys](multi-surface-journeys.md#seven-active-tasks-and-controls) | both | integrated | Fixture-owned seven-task public RPC run, then Electron controls and reload |
| Codex reroutes, warnings, diagnostics, and authentication recovery remain bounded, durable, and thread-scoped | [Provider events and durability](provider-events-and-durability.md) | both | integrated | Composer notice journey and `runtime health` |
| Approval review offers only valid access modes, waits for a real permission request, and keeps Full Access review-free | [Provider events and durability](provider-events-and-durability.md) | both | integrated | Approval review journey and focused policy and mapper tests |
| Provider-complete Review preserves native or fallback evidence, review safety, and local file refreshes across web and Electron | [Multi-surface journeys](multi-surface-journeys.md#provider-completeness) | both | integrated | Provider-completeness matrix, public state, web and Electron evidence, and owned-resource cleanup |
| Codex subagents retain task, state, transcript, navigation, and provider icon across both protocol shapes | [Codex subagent view](codex-subagent-view.md) | both | integrated | `runtime check`, `runtime live --provider codex --model <available-id> --scenario subagent --confirm-provider-call`, and Electron UI proof |
| Thread deletion and provider-session cleanup retain runtime ownership | [Resource lifecycle](resource-lifecycle.md) | api | integrated | `runtime check` and controlled thread cleanup |
| Pointer-selected assistant text opens a compact comment editor and retains native copy actions | [Selected text comments](selected-text-comments.md) | desktop | app | Electron public UI proof |
| A lost New-worktree create response can be retried with one startup ID; checkout completes before automatic Setup and held Setup can be cancelled safely | [Managed-worktree Setup readiness](managed-worktree-setup.md) | api | app | `runtime worktree-setup --confirm-cleanup` and `runtime check` |
| Local, managed-worktree, and PR-created threads show truthful startup progress and remove it after success | [Thread startup progress](thread-startup-progress.md) | both | app | Electron public UI proof and focused StartupStepsTrail tests |
| A user completes a worktree thread and the app schedules its cleanup | [Completed-thread cleanup](completed-thread-cleanup.md) | both | app | `thread-lifecycle proof --confirm-cleanup` and `thread-lifecycle check` |
| Queued composer messages continue in FIFO order after completion and stay paused after Stop | [Composer queue](composer-queue.md) | both | app | `composer-queue proof --cursor-model <id> --allow-enable-cursor --confirm-provider-calls --confirm-cleanup` |
| Enter submits the Composer and accepts a follow-up Enter while a prior send is still in flight | [Composer Enter to send](composer-enter-send.md) | both | app | Electron live-testing Enter proof plus focused Composer submit tests |
| The `/`, `@` and `#` Composer menus find rows by typo, initials or part of a name, best match first, with the matched letters in bold | [Composer menus](composer-menus.md) | both | app | Web UI proof of typed queries plus the focused matcher and menu tests |
| An OpenCode thread streams a pooled-serve turn to completion, stops to aborted, shares one server per worktree, routes supervised permission and question cards through the shared request flow, renders canonical notices once, and attaches to an external serve URL that it never closes | [OpenCode pooled serve](opencode-pooled-serve.md) | api | integrated | `runtime live --provider opencode --model <provider/model-id> --scenario completion` and `--scenario stop`; `runtime live --provider opencode --scenario opencode-attach --confirm-provider-call` |
| Thread Overview docks when the right panel is closed and the chat canvas has room; narrower canvases and an open panel use an overlay, while a maximized panel hides Overview | [Thread Overview and right panel](thread-overview-right-panel.md) | both | app | Web and Electron public UI proof of docking, overlay, maximize, restore, and visibility after navigation |
| An existing thread title is renamed or cancelled from the Project tree | [Thread-list inline rename](thread-list-inline-rename.md) | both | app | Electron public UI proof with the stable live-testing interface |
| A thread workspace opens in each detected external editor without showing a Windows console window | [Open in editor](open-in-editor.md) | desktop | app | Electron Open in menu proof and focused Windows launch tests |
| A Devin thread authenticates headlessly, streams a turn over local ACP, resumes via session/load, and reports tokens without cost | [Devin provider over local ACP](devin-provider.md) | api | app | `runtime live --provider devin --model <id> --scenario completion --confirm-provider-call --allow-enable-devin` |
| ACP reasoning renders as thought segments and tool cards hold invocation order through out-of-order completions | [ACP narrative ordering](acp-narrative.md) | both | integrated | `desktop acp-narrative` fixture through owned Electron proof, plus `runtime check --phase acp` |
| Server startup, provider children, and cleanup tasks never open a visible Windows console window | [Windows console hygiene](windows-console-hygiene.md) | api | app | `runtime console-audit` snapshot and `--watch` alongside an owned action; fresh audit after restart |

Read [Multi-surface journeys](multi-surface-journeys.md) for a workflow that crosses the server, web or Electron UI, provider adapters, persistence, or managed worktrees.

## Broad regression order

1. Run `runtime health`, then `runtime inspect`.
2. For a provider-completeness change, run the Provider completeness journey before individual completion or stop proofs.
3. Run `runtime check`, then the affected completion or stop provider proofs.
4. Run the selected-text-comments workflow when its desktop surface changed.
5. Run the Codex subagent workflow when collaboration mapping or the Subagents UI changed.
6. Run `runtime worktree-setup --confirm-cleanup` when managed-worktree checkout, automatic Setup, or Setup cancellation changed.
7. Run the thread startup progress journey when thread creation, checkout, Setup, or PR fork UI changed.
8. Run `thread-lifecycle health`, `thread-lifecycle check`, and the completed-thread proof when thread completion or worktree cleanup changed.
9. Run the Thread Overview and right-panel workflow when shared workspace navigation or panel layout changed.
10. Run the thread-list inline rename workflow when Project-tree thread naming changed.
11. Run the Open in editor workflow when external-editor discovery or launch changes.
12. Run `runtime check --phase acp` and the ACP narrative Electron proof when ACP mapping, narrative projection, or tool-call ordering changed.
13. Run `runtime console-audit` (snapshot, then `--watch` across a restart) when any child-process spawn, startup path, or process cleanup changed on Windows.
14. Run the applicable multi-surface journey last, inspect receipts, then run cleanup.

## Coverage gaps

- The live completion and stop matrix remains incomplete for Codex, Claude, and Cursor.
- Provider completeness requires a registered verifier-owned workspace, live web and Electron controls, and an authenticated model for each provider. Record every unavailable prerequisite, its surface, and its affected matrix row in the retained receipt. Do not use another client or provider as a substitute.
- OpenCode live completion, stop, resume, permission, and question proof is blocked for #1624 because the available OpenCode quota is exhausted. An authenticated account and quota are required before the primary public-path proof can run. Focused tests support component behavior only.
- Provider discovery does not prove provider account login.
- The public subscription RPC cannot prove a pre-create subscription without a caller-supplied thread ID or workspace subscription.
- The selected-text-comments proof cannot show native operating-system menu rendering.
- The selected-text-comments live proof covers rendered source cards. It does not load a source that is absent from the current transcript window.
- Saved-comment edit, delete, and focus return need the card and marker entry points planned for #1557 and #1558.
- Thread retention has a minimum of one day. The live proof shows the scheduled deletion, while focused integration checks show later worktree cleanup.
- If `thread.create` creates a managed-worktree thread but its response is lost before the ID arrives, the lifecycle verifier has no safe cleanup identifier. Record this as a coverage gap. Do not delete threads by heuristic.
- The ACP narrative fixture emits nested subagents when the prompt contains `subagent`. It does not emit permission prompts, plans, or usage updates; those paths still need live provider coverage or focused tests.
- The Composer queue helper still needs its removed `thread.list` calls and old region, reorder, and Resume selectors migrated. The current public surface is a `Queued messages` list with `Queue message` and `Resume queued messages` actions. A manual queue-and-Stop check does not establish FIFO dispatch, Resume, editing, reload, or the provider matrix.
- The Windows console audit cannot attribute Windows Terminal-hosted console windows to a process tree; watch-mode sightings need manual correlation, and an uncorrelated sighting is a gap rather than a pass or defect.
