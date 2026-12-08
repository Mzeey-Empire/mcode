# Provider events and durability proof

Hosts: both
Layer: integrated

Use [the durability helper](../../scripts/live-durability.mjs) in an owned Electron session after its offline check. A prepared helper or offline pass does not prove the UI.

Arm terminal rejection after a certified saved prefix and before native termination: the fault rejects only the canonical completion operation. SQLite lock exhaustion is failed or incomplete evidence, not a rejection pass. Interrupted never substitutes for completed.

Run the required scenarios for Codex, Claude, and Cursor before claiming provider-neutral proof.

### Live progress and saving

Use [the durability helper](../../scripts/live-durability.mjs) when live output, terminal state, or Stop must stay responsive while saving is delayed or rejected. Run `bun .agents/skills/verify-mcode/scripts/live-durability.mjs check` first, then import the module into the owned Electron Playwright session. The helper never launches, rebuilds, restarts, or stops Mcode. Its fixture providers are `codex` and `devin` (the default). Use a fresh run per measured invocation and only this worktree's `.dev/fixture-repo`.

```js
var root = electronSession.repoRoot;
var proof = await import('file:///' + root.replaceAll('\\', '/') + '/.agents/skills/verify-mcode/scripts/live-durability.mjs');
// agent:up --desktop writes electron-agent-runtime.json; a hand-launched window writes electron-live-testing.json.
var identity = proof.readElectronRuntimeIdentity(root, electronSession.sessionFile.split(/[\\/]/).pop());
// Match identity.electronPid, serverPid, and serverStartedAt to the owned process handoff.
var run = await proof.connect({ page: electronPage, repoRoot: root,
  dbPath: identity.dbPath, runtimeIdentity: identity, provider: 'codex', label: 'saving-proof' });
try {
  await proof.configure(run);
  await proof.createThread(run); // The unmeasured native seed must finish.
  await proof.openThread(run);
  await proof.startComposer(run); // The real prompt and native PREFIX must render.
  await proof.waitDurablePrefix(run);
  await proof.healthyPrefixGate(run); // Holds 30 seconds, past the 20-second send RPC timeout.
  await proof.armFault(run, 'fail-terminal');
  proof.releaseProvider(run);
  await proof.prepareSaveRetry(run, { expectedOutcome: 'completed' });
  await proof.releaseFault(run);
  var result = await proof.retrySave(run, { via: 'ui' });
  var reloaded = await proof.reload(run);
  var durable = await proof.compareDurability(run);
} finally { await proof.cleanup(run); }
```

Record every returned condition. A Completed retry passes only with exact accepted and durable IDs and content, a drained queue, unchanged outcome and execution, one native invocation, COMPLETE once, no failed-saving notice, and no Stop button after retry and reload. Save failures stay out of the chat: the UI retry opens Thread overview and clicks Retry save. Repeat with `retrySave(run, { via: 'rpc' })` on a fresh failed run; it calls `agent.retrySave` without resending a prompt.

- **Terminal rejection.** `fail-terminal` rejects only the canonical `turn.completed` of this execution. Arm it after the certified prefix and before the native terminal.
- **Active failure.** `fail` is a separate interruption proof. Start with `{ pauseBeforeTerminal: true, honorCancel: true }`, require fresh native cancellation, then use `expectedOutcome: 'interrupted'`. Interrupted never substitutes for Completed.
- **Delayed writer.** `armFault(run, 'hold')`, release the provider, then capture `observe`, `captureRecovery`, and `reloadWhileHeld`. Require public Completed, visible COMPLETE and Saving, cleared Stop, an unchanged saved prefix, and a retained suffix. Release once and compare exact IDs, count, and content before and after reload. The lock lease is 120 seconds. If the server exhausts its BUSY retries while the lock is held, capture the transient failure with `prepareSaveRetry(run, { expectedOutcome: 'completed', expectedFailureKind: 'transient' })`, release, and retry. Record that exhaustion apart from automatic drain. A locked navigation query or retry exhaustion is never a permanent-rejection pass.
- **Stop with a peer.** Create and seed `connectPeer(run)` before the lock; it shares provider settings but owns its thread, socket, and audit ID. Start the owner with `pauseBeforeTerminal` and `honorCancel`, start the peer, hold saving, release the owner, `waitNative(run, 'after-tool')`, then `stopComposer(run)`. Require fresh native cancellation and a bounded public terminal state. Release the peer and check its own live frames and COMPLETE before unlocking. A global SQLite lock proves peer live publication, not independent writes. Clean the peer first, then the owner, which restores settings.
- **Long turn.** `startComposer(run, { longToolPairs: 1000, pairDelayMs: 10 })`, release the provider, call `verifyLongTurn`, reload, and compare again. The offline 1000-pair check measures fixture throughput, not UI throughput.
- **Capacity overflow.** On a fresh run with `{ longToolPairs: 5000, pairDelayMs: 1, honorCancel: true }`, certify the prefix, hold saving, release once, then call `verifyCapacityRejection(run, { logPath })` with the owned runtime log. It requires this execution's typed `retention-exhausted` reason, fresh native cancellation, and a terminal public state before the lease expires. Provider ingress overflow, an expired gate, or BUSY exhaustion is not this proof.
- **Codex child.** Pass `childMode: 'completed'` or `'paused'` with `pauseBeforeTerminal` and `honorCancel`. After the saved prefix, hold the writer and release the provider. `captureChild` reads the server-produced alias through `subagent.roster` and `conversation.tail`; never invent an alias. Require CHILD_PREFIX in the detail UI with the parent still Running. Complete with `finishChild`, or Stop with `stopChildUI(run, { detailButtonLabel, detailRegionLabel })` using the observed labels, and require the child Interrupted with the parent still Running. Then `finishProvider`, drain, reopen the detail, and compare. The fixture has no native continuation producer.
- **Restart loss.** `prepareRestart`, `disconnectForRestart`, `resumeAfterRestart`, and `verifyRestartLoss` need a coordinator-owned abrupt server restart on the same database with a fresh identity. Their existence is not crash proof.
- **Standalone web.** Pass `serverUrl` to `connect`. It must match this worktree's `.dev/ports.json` and `.dev/db/app.sqlite`. Repeat the real Composer and UI Retry and Stop paths; public RPC alone does not certify the web renderer. Keep endpoints and tokens out of receipts.

Read diagnostics through the DOM, neutral event frames, and public runtime snapshots. Importing renderer modules can create a second store and is not an authoritative read. Electron reload returns home, so the helper reopens the exact sidebar thread. Codex commentary can vanish from the final message, so certify PREFIX before the fault and require COMPLETE after completion.

Screenshots, redacted receipts, native timestamps, and saved-prefix hashes stay in `.dev/verification/live-durability/` after cleanup. Capture failures before cleanup. Use 30 to 60 second tool timeouts and script lock phases in one call. Coverage is the Codex and Devin fixtures only; Claude, Cursor, real accounts, and lost RPC responses remain separate rows. Report passed, failed, and unexecuted rows; a prepared helper or offline pass is not product proof.

### Consecutive turns and navigation

In the owned Electron app, select a real provider and model and create a direct thread under `.dev/fixture-repo`. Record its ID before you continue.

1. Send a short prompt, wait for completion, then send a second prompt in the same thread. Require both replies and a restored Send control after each turn.
2. Send a longer follow-up. After assistant text starts streaming, switch to another fixture thread and back before completion. Capture the active runtime state before leaving, while away, and after returning. The response must continue and finish once, without cancellation and without text appearing in the other thread.
3. Send another follow-up after navigation. Require a completed public runtime, no Stop control or thinking indicator, and no reactivation for 40 seconds.
4. Reload, reopen the same thread, confirm the durable replies through `conversation.page`, and send one more follow-up to completion.
5. Save a video of the mid-turn switch, settled screenshots, terminal outcomes, provider and model, and the exact owned IDs. Delete only the threads created for the proof.

Compare desktop state with the public runtime of that desktop's own server; its database can differ from the worktree server. Report which providers you actually exercised.

A first-turn server receipt does not cover this journey. For that receipt, run `runtime health`, then:

```sh
bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs runtime live --provider codex --model <id> --scenario completion --confirm-provider-call
```

The harness reads provider events from the `publication.recorded` payloads of `agent.canonical` frames and records each event ID once. It passes on `turnComplete`, or on `ended` with a completed outcome. It fails as soon as the target thread emits `error`, an `ended` outcome other than completed, or an `errored`, `cancelled`, `interrupted`, or `paused` status. It then polls `conversation.page` and `message.list` until both return a durable assistant message. The receipt omits assistant text and provider-private payloads.

### Codex notice triggers and desktop proof

Use [verify-mcode-desktop](../../../verify-mcode-desktop/SKILL.md) for the desktop chat, Composer, and reload. These notices come from Codex's app-server protocol; Mcode has no button that triggers them. The table states what the code expects, not completed live proof.

| Native notification | Trigger evidence to capture | Expected desktop surface |
| --- | --- | --- |
| `warning` | Codex reports a warning | No chat row or Composer notice |
| `guardianWarning` | Codex reports a security warning | A Security warning above Composer |
| `windows/worldWritableWarning` | Codex reports writable paths or an incomplete scan | Expand the Security warning for bounded path samples |
| `configWarning` | Codex reports a configuration diagnostic | No chat row or Composer notice |
| `deprecationNotice` | Codex reports a deprecation diagnostic | No chat row or Composer notice |
| `model/rerouted` | Codex supplies the source model, destination model, and `highRiskCyberActivity` reason | One Composer notice without a duplicate toast |
| `modelProvider/authRecoveryCompleted` | Codex confirms provider authentication recovery | No chat row or Composer notice |

1. Start an owned Codex thread from the desktop Composer. Record the provider condition and notification method, without credentials or raw payloads.
2. Assert the expected notice text and expand its details. Capture a desktop screenshot with the notice visible. Routine occurrence counts must not appear.
3. Reload the same conversation. Assert that the durable notice remains without duplicates, and inspect the public conversation result from the desktop's runtime.
4. Click Dismiss notice. It hides every current notice for the thread without resolving them, and Review notices does not bring them back. A repeated delivery stays hidden; a distinct notice can appear. Slash and mention pickers take precedence and preserve the draft; Escape closes the picker without resolving the notice. Check the 20-notice bound, and replacement when a new provider session starts, including a new session that emits no notices.
5. Remove only owned fixture state and close only the owned desktop process.

For a controlled run on Windows, check and set up the fixture:

```sh
bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs desktop codex-protocol-notices check
bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs desktop codex-protocol-notices setup
```

`setup` writes an owned `.cmd` wrapper and prints its path. Set that path as the Codex CLI path of the owned Electron runtime only, start a fresh direct Codex thread, and send one message; one fixture process supports one turn. The fixture drives the native app-server boundary and emits duplicate configuration and reroute deliveries, plus one guardian security warning, plain warning, authentication-recovery notice, token usage update, and terminal answer. The duplicates exercise deduplication. The fixture does not recreate a real upstream condition and does not cover deprecation notices or Windows writable-path scans. Restore the prior CLI path, then run `desktop codex-protocol-notices cleanup --confirm-cleanup`. Injecting notices through the DOM, client store, or database does not prove the provider-to-desktop path.

### Controlled Electron proof

Observed in the production Electron app, PID 16396 on app port 41112, with the
native Codex CLI fixture. Cold thread selection and reload both showed Security
warning above Composer before a history scroll. Session diagnostics did not
duplicate authentication recovery.

- `conversation.tail` with limit 2 returned configuration, security, warning,
  model-rerouted, and authentication-recovered notices.
- Expanding and cycling notices revealed guardian, warning, reroute, and
  configuration-location details. In this historical observation, Close hid
  the whole surface and Review notices reopened it.
- Real `/` and `@` pickers hid the notice surface. Escape restored it and kept
  the exact draft.

The initial reload helper timed out after six seconds. It is not a passing
reload proof. A later fresh inspection confirmed navigation had completed, then
the cold reload UI proof passed. Evidence:
`.dev/verification/codex-notices/option-b-cold.png`,
`.dev/verification/codex-notices/option-b-receipt.json`.

`option-b-expanded.png` exposed a child-button hover discontinuity. Retain it
as the defect record, not as visual proof. Follow-up proof used production
Electron PID 20560 and native fixture thread
`6c5efdc4-6dec-4179-bd54-93ae50cf53a0`; Security warning appeared in seven
seconds. The final expanded light and dark screenshots are
`option-b-hover-light-expanded.png` and `option-b-hover-dark-expanded.png`.
In both themes, the expanded title had `aria-expanded="true"`, the title and
Close child backgrounds were `rgba(0, 0, 0, 0)`, and the header background was
`oklab(0.955 -0.000868241 -0.00492404 / 0.6)` in light or
`oklab(0.22 -0.000868241 -0.00492404 / 0.6)` in dark. Dark collapsed state
also had a transparent child background, without a separate capture. Theme was
restored to System through the UI. The Codex CLI path was restored empty,
fixture threads were deleted, the socket and Playwright disconnected, PID 20560
stopped, and fixture cleanup removed the wrapper.

Coverage remains limited to the controlled Codex fixture. It did not include
auth-required Sign in metadata, a deprecation notice, or a Windows native
writable-path trigger.


### Approval review journey

Verify approval review through the public Composer and public conversation APIs.

1. Register a verifier-owned workspace. In both Composer layouts, select a provider without Auto and capture Manual and Full access with Auto absent. Switch to a supported provider and capture all three choices, then switch back and confirm Auto disappears.
2. Select Auto and send one verifier-owned Codex turn. Record the public dispatch receipt and the review tool-call narration when the native app-server emits it.
3. When strict review routing arrives, capture its manual-required notice. Confirm that no waiting state or permission control appears.
4. When the provider emits a real permission request, capture the card and `permission.listPending`.
5. Complete `permission.respond` through the public control. Confirm that `permission.listPending` removes the request.
6. Confirm one settled review result only. Check the public canonical turn includes the resolved `approvalReviewMode` and its stable reason. Repeat with Full access and confirm that no review label or lifecycle appears.
7. Reopen the thread or reconnect the public socket. Read the same canonical turn and confirm the review result does not duplicate.
8. Persist Auto, switch to an unsupported provider before dispatch, and confirm the dispatch resolves to Manual with a provider-unavailable reason. For a managed-required provider, confirm Full access and incompatible review modes are blocked before dispatch. Public Codex does not report `required`. Record focused server dispatch proof for this case. It does not prove a live Codex response.
9. Stop, fail, and time out an Auto turn where the provider exposes each path. Confirm each active review has one terminal result. If the provider can deterministically trigger a retry, replay stale review and diff events and confirm they cannot affect the replacement attempt. Otherwise record the native retry trigger as a coverage gap; the focused retry gates prove dispatch freezing and stale-event rejection.
10. Delete only the verifier-owned workspace and thread after recording screenshots and the public receipt.

Store approval-review screenshots and the redacted receipt under
`.dev/verification/approval-review/`. Do not commit these artifacts.

Run the Composer selection and durable footer check in both the web client and
Electron when both surfaces are available. Record an unavailable surface as a
verification gap rather than using the other surface as its substitute.

An unavailable native review capability, permission request, terminal path, or managed policy is a verification gap. Do not record ordinary turn completion as approval-review proof.

Focused web and Codex tests cover the strict-review notice, the real request card, and provider settlement removal. The live verifier stays blocked until a native `PermissionRequest` can drive the public handoff.
That handoff uses `permission.listPending` and `permission.respond`.
