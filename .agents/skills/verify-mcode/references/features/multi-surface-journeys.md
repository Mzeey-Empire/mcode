# Multi-surface journeys

Hosts: both
Layer: integrated

Read this file when a change crosses product surfaces. Use the linked feature files for selectors and surface-specific proof.

## Seven active tasks and controls

Run `runtime health` in this worktree. Then run the controlled workload:

```sh
bun scripts/perf/seven-thread-live-harness.mjs --run --confirm-run --label after
```

The harness uses seven direct tasks in `.dev/fixture-repo` and a checked-in Codex
fixture. It does not call an upstream model. Inspect its receipt under
`.dev/verification/performance/seven-thread-live/`. Require seven completed
tasks, every expected event once and in order, durable final conversation data,
model and terminal RPC results while tasks are active, and successful cleanup.
If cleanup is incomplete, use the receipt's exact path with
`--cleanup-receipt <receipt-path> --confirm-run` before another run. Do not
delete tasks by title or age.

For the worker-owned turn change in issue #1760, collect at least ten matched
receipts. Compare server-loop delay, public event throughput, memory, and
`metrics.workerQueue` peaks with the recorded baseline. Require model-picker
and Stop acknowledgement within 2 seconds, terminal readiness within 5 seconds,
and ordered durable events in every run. Run `--stop-one` as a separate case;
require the six peers to finish and the stopped task to remain cancelled after
reload. Trace and fix a missed budget before calling the run complete.

In the owned Electron app, create separate direct tasks in `.dev/fixture-repo`.
Open and close the model picker, open a Terminal, switch tasks, and reload.
Capture the settled controls and terminal output in a screenshot, record the
visible state after reload, and remove only those Electron-owned tasks.
Use [provider events and durability](provider-events-and-durability.md) for the
final conversation check and [verify-mcode-desktop](../../../verify-mcode-desktop/SKILL.md)
for the desktop control and capture. Report any unavailable control or missing
capture as a gap. A public RPC receipt alone does not prove the desktop path.

Also run the [consecutive-turn navigation journey](provider-events-and-durability.md#consecutive-turns-and-navigation)
with real Codex. The seven-task fixture starts one turn per task and cannot prove
successful follow-ups or renderer state while switching during streaming.

## Provider completeness

This journey attaches to the managed desktop runtime started with `bun run --shell system agent:up --desktop`. Before creating fixtures it checks that Electron and its RPC socket use the worktree runtime's server. Cleanup removes only its fixture data and disconnects its clients; it leaves the runtime running. Receipts from older separate-runtime proofs are reported and ignored during cleanup.

Use this journey when a change affects turn diffs, Review, provider events, automatic review, or workspace invalidation. Resolve the upstream Codex source with the OpenSrc command in the repository instructions before a Codex run. Record the resolved upstream commit in the receipt. The cache is read-only.

1. Run `provider-completeness health`, then `provider-completeness proof --confirm-provider-call --confirm-cleanup`. The proof creates a unique fixture workspace for each client and deletes only registrations it owns. Record the workspace ID, exact thread IDs, baseline fixture contents, provider and model, and current commit without credentials.
2. In the public web Composer, start a Codex turn that changes a marked line. While Last turn is Live, make a distinct external edit to the same file. Capture Review and the public comparison response. The rendered native patch must contain only the agent marker while disk content contains both markers.
3. Before completion, after completion, after closing and reopening Review, after client reload, and after reconnect, capture Review state and public turn state. Live must settle once; the patch, source or fidelity label, and one settled row must remain. A spinner or duplicate row after settlement fails the journey.
4. Repeat the settled Review observation for Cursor native evidence, Claude fallback, and OpenCode native evidence. For every row, record provider, model, source or fidelity label, rendered patch, disk result, and public comparison result. An unavailable provider, account, or model is a coverage gap for that row.
5. Exercise an empty effect, forced invalidation, and interruption. Confirm volatile evidence clears, the correct fallback remains when file effects remain, and the previous settled turn remains readable. Retry the turn and replay stale review and diff events; they must not change the retry decision or its settled evidence.
6. Trigger available warnings and reroutes around a Review turn. Confirm each notice is durable without erasing or duplicating the current diff. Record approved, denied, and strict-manual automatic-review outcomes and their diff state. A managed-required provider must block unavailable or incompatible access before dispatch. Full Access must never show review. A strict notice must wait for a real permission request before a permission control or waiting state appears.
7. Open Files, `@` autocomplete, local loopback Preview, and Review for the fixture workspace. Make one external change and capture the refreshed result on all four surfaces. Disconnect the client and inspect refresh behavior; do not infer filesystem-watch ownership from the socket lifetime. Reconnect and confirm one new subscription refreshes the active client.
8. Repeat the observable Review, notice, permission, and right-panel state in Electron. Do not substitute web evidence when Electron is unavailable.
9. Store redacted screenshots, public responses, trigger and stable states, provider matrix, cleanup result, coverage gaps, current application commit, upstream Codex commit, and `upstreamOpenCode` (`opencode --version`, the serve's `/global/health` version, and `sdk: "none (hand-written HTTP client)"`) in `.dev/verification/provider-completeness/`. With no attached `provider.opencode.serveUrl`, the proof reads the server version from one owned probe serve that it stops by its captured PID. Delete only recorded threads, review requests, fixture edits, subscriptions, watches, and workspace. Retain a cleanup failure in the receipt.

Use [turn-diff Review](turn-diff-review.md), [provider events and durability](provider-events-and-durability.md), and [local workspace invalidation](workspace-file-invalidation.md) for controls and focused proof limits. Focused tests support these observations; they do not replace a live client proof.

### Provider matrix

| Provider path | Required Review result | Required lifecycle and safety result |
| --- | --- | --- |
| Codex native | Agent-only same-file patch with a native source label | Live, settled, reopen, reload, and reconnect preserve one row and no spinner |
| Cursor native | Native source label and normalized Review controls | Settled evidence survives the same client lifecycle observations |
| Claude fallback | Fallback source or fidelity label with the remaining file effect | Empty, invalidated, and interrupted paths preserve the previous settled turn |
| OpenCode native | `native` source with `agent` fidelity from upstream `session.diff` snapshots | Automatic review resolves to manual because OpenCode reports it unavailable; the live Automatic route is an informational coverage gap backed by the `opencode-provider-routes` focused gate |

Record `blocked` with the missing provider, account, model, workspace, or client control instead of treating an unrun row as a pass.

## External local workspace change

1. Open the owned fixture workspace in Files and its file content view, type `@` in Composer, open its file in Mcode Browser Preview, and open Review for the same workspace scope.
2. Edit, rename, or delete the fixture file outside Mcode and inspect the resulting file state on disk.
3. Capture the stable Files catalog, file content view, autocomplete suggestions, refreshed Preview, and refreshed live Review. Confirm that Last turn still shows only the historical agent-attributed comparison.
4. Keep the client connected for the update, then close it and verify that its removed local watch cannot cause a later refresh.

Use [Local workspace file invalidation](workspace-file-invalidation.md) for the required runtime command, bounded-event checks, screenshots, and proof limits.

## Provider completion and durable conversation

1. Start a thread from the Mcode composer with a selected provider and model.
2. Let the provider adapter send canonical events to the server runtime.
3. Wait for the terminal event and the durable assistant data through the public conversation APIs.
4. Reload or reopen the conversation in web or Electron and confirm that the reply remains.

Use `runtime live --scenario completion --confirm-provider-call` for server and persistence evidence. Use the desktop testing skill for UI reload evidence.

## Approval review safety

1. In an owned Electron workspace, open both Composer access controls. Capture the unsupported provider with Manual and Full access only, then switch to a supported provider and capture Auto.
2. Dispatch an Auto turn through the public server path. A strict-review routing notice may show manual-required, but it must not create a pending permission card or a waiting-for-approval state.
3. Wait for a real provider permission request. Capture the pending permission card and its waiting state only after that request.
4. Reload the completed Auto thread and confirm one review result. Run Full access and confirm no review lifecycle or label appears. Remove only verifier-owned data.

Use the approval-review journey in [Provider events and durability](provider-events-and-durability.md#approval-review-journey). Record unavailable provider capabilities or permission requests as coverage gaps.

## Codex protocol notices and reconnect

1. Start an owned Codex thread from the Electron Composer with the [verify-mcode-desktop](../../../verify-mcode-desktop/SKILL.md).
2. Trigger each available reroute, warning, configuration, deprecation, workspace-security, or authentication-recovery notice.
3. Confirm the current warning above Composer before any history scroll. Expand its details, then type `/` and `@` in the real Composer. Each picker takes precedence. Escape restores the notice and preserves the draft.
4. Close the notice, then confirm that Review notices does not show it. Treat reload as a separate observation because dismissal is local component state. Confirm that no duplicate toast or diagnostics entry appears.
5. Capture the trigger and stable state, then remove only verifier-owned thread state.

Run `runtime health` before this journey. Use the trigger table and proof limits
in [Provider events and durability](provider-events-and-durability.md#codex-notice-triggers-and-desktop-proof).
Capture an Electron assertion and screenshot as well as public persistence
evidence. Record unavailable Codex access or notification variants as coverage
gaps. The focused mapper, server, and web tests do not prove desktop appearance.
For the controlled five-notice fixture, run `desktop codex-protocol-notices
setup`, set its returned path only in the owned Electron runtime, and use a fresh
direct thread. One fixture process supports one turn. Restore the prior path
before fixture cleanup.

## Stop and reconnect hydration

1. Start a provider-backed thread from the Mcode composer.
2. Stop the running turn from the chat controls.
3. Wait for the running indicator to clear.
4. Reconnect the client and confirm that the cancelled runtime snapshot remains available for hydration.

Use `runtime live --scenario stop --confirm-provider-call` for the public server proof. The harness requests retained event replay after it creates the thread.

For full shutdown changes, also run the [resource lifecycle proof](resource-lifecycle.md#full-shutdown-proof). It checks active Codex turns, owned process exit, and restart state.

## OpenCode restart resume and deleted upstream session

1. Create an owned temporary workspace, then start two owned direct OpenCode threads with `opencode/muse-spark-1.3-contributor-free`.
2. Restart only the current worktree runtime after both turns complete.
3. Send another message to the first thread and confirm its persisted upstream session identity remains the same.
4. Delete the second thread's upstream session with `opencode session delete`.
5. Send another message to the second thread and confirm the public `sdk_session_invalidated` event, a new persisted session identity, and the first thread's unchanged identity.

Use `runtime live --provider opencode --model opencode/muse-spark-1.3-contributor-free --scenario opencode-resume --confirm-provider-call` for the public server and persistence proof. It removes only its owned threads and temporary workspace. The focused web store test proves the event text renders. The focused OpenCode HTTP-client tests prove the exact history bound, timeout, abort, 404, and malformed-response contract. This journey does not prove the notice through Electron.

## Composer queue matrix

1. Start a direct Electron thread with the selected Codex or Cursor model.
2. While the root turn runs, queue A and B and verify their visible FIFO rows.
3. Wait for one completed root terminal, then verify that A starts once while B remains queued.
4. Queue C while A runs, Stop, and verify that B and C remain queued through a bounded stable interval with Continue visible.
5. Continue, verify that B starts once while C remains queued, then stop and remove only the owned thread and Electron process.

Use `composer-queue proof --cursor-model <id> --allow-enable-cursor --confirm-provider-calls --confirm-cleanup` when Cursor starts disabled. The command uses `gpt-5.6-luna` unless `--codex-model <id>` overrides it. The flag temporarily enables Cursor through the owned Electron-local settings RPC. The verifier records its original state and Electron runtime directory before the change, then restores that Electron-local state during each terminal path. It retains recovery metadata if that restoration fails. A successful provider proof records one redacted receipt and three composer-only screenshots. A blocked provider records its receipt only. It uses one Electron-local socket for settings, UI thread RPCs, and replayed events. It uses 5-second root waits and 10-second queued waits. Both providers require exact durable prompt identities, exact queue rows, and a running composer for A and B admission. Provider events remain redacted diagnostics. Deterministic tests cover native Codex and Cursor terminal order.

## Codex subagent detail and durable transcript

1. Start a direct Codex thread with `gpt-5.6-terra` and delegate one marked task.
2. Confirm that either Codex protocol event shape maps to one canonical child.
3. Observe Active, then Completed, in the canonical roster.
4. Open the chat row and confirm that the exact child detail shows the same provider icon.
5. Confirm that the parent task and child assistant message render in the child transcript.
6. Reload and confirm the same title, state, provider icon, and message.

Use `runtime check` for both protocol shapes. Use `runtime live --scenario subagent --provider codex --model gpt-5.6-terra --confirm-provider-call` for the live provider and persistence proof. Use the Electron steps in [Codex subagent view](codex-subagent-view.md) for click, provider icon, and reload evidence.

## Managed-worktree Setup readiness

1. Send a New-worktree first turn through the public agent API with one startup ID and discard its response.
2. From a second client, observe that the startup is bound to a thread, close the first client, and retry the exact request. The response must wait for Git checkout to finish. Confirm one durable startup, thread, worktree, queued first turn, and user prompt.
3. Keep the first turn queued while automatic Setup reads every tracked fixture file, records its PID, and writes its proof marker.
4. Cancel startup through the public API. Confirm the terminal startup state, stopped Setup process, interrupted Setup attempt, queued first turn, and no agent runtime.
5. Remove the generated thread, worktree, workspace, and fixture repository.

Use `runtime worktree-setup --confirm-cleanup` for the public server proof. The command cancels the held Setup before it removes the owned fixture. The queued turn cannot call a provider.

## Completed managed-worktree thread

1. Open an idle managed-worktree thread in Electron.
2. Select its completion control from the Project tree.
3. Confirm that persistence records the completed state and deletion schedule.
4. Use controlled cleanup tests to confirm later deletion of only the managed worktree and thread data.

Use `thread-lifecycle proof --confirm-cleanup` for the desktop action and receipt. Use `thread-lifecycle check` for the retention-worker result.

## Selected-text comment draft

1. Drag across assistant text in the Electron transcript and open the compact comment editor.
2. Load the selected thread's Claude skill catalog and select the owned project skill.
3. Load workspace files and select `README.md` as a typed mention.
4. Save two multiline comments into the active composer draft.
5. Select one source card to navigate, use its numbered marker to edit and delete, then delete another card directly.
6. Switch away from the thread and back. Confirm that saved cards and an open unsaved editor restore.
7. Drag across the text again and right-click it.

Use the selected-text-comments Electron proof for real transcript pointer input, provider catalog, file list, aggregate cards, source markers, marker deletion, and direct card actions. Use focused composer-session tests for thread-switch editor restoration. The proof does not send a provider turn. Focused server and web tests cover existing-thread text plus comments, comment-only provider input, durable user and assistant source metadata, and sent read-only chips.

## Coverage gaps

For native Last turn changes, run the [Last turn native diff](turn-diff-review.md) journey through the composer, Review, external same-file edit, completion, reopen, reconnect, and Stop. Retain rendered screenshots and exact public comparison responses. This crosses the Codex adapter, orchestration, persistence, and shared web/Electron Review UI.

- The provider workflows need an available model and a logged-in provider CLI. Record missing access as a blocked provider path.
- The public subscription begins after thread creation. It cannot show lossless events before creation.
- The completed-thread proof does not wait one day. Its focused integration checks use a controlled clock for the retention path.
- The selected-text comment proof cannot inspect the hidden `MessageMention[]` payload, provider input, or restore an off-screen source without sending a provider turn. Focused tests cover these paths and unavailable-source card state.
