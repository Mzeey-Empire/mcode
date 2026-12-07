# Provider Architecture Convention

Providers keep their transport warm across turns. Most adapters own a persistent
process per Mcode session. OpenCode shares a pooled `opencode serve` process
across sessions in the same working directory and uses HTTP and SSE.

When all clients disconnect, a regular Mcode server waits for its shutdown grace
period. Active agent turns defer shutdown. Open terminals and idle provider
sessions do not. Graceful shutdown closes those remaining resources. Supervised
agent runtimes stay alive until their supervisor stops them.

Shutdown closes terminal process scopes concurrently through the PTY host. The
host has 25 seconds for graceful cleanup. The server watchdog allows 35 seconds
for the full shutdown. The desktop waits 40 seconds before forced cleanup of its
owned server. Startup, heartbeat, and normal operation deadlines do not change.

The last 5 seconds before the watchdog belong to persistence. It writes every
accepted save still queued, in order, because clients have already shown that
output. A save that already used up its retries gets a fresh attempt, since the
text queued behind it is lost otherwise. No save attempt starts in the final
second, which is kept for closing the databases; anything still unwritten is
logged with a count. Persistence starts when the other phases finish or 30
seconds after shutdown began, whichever comes first, so a hung provider,
terminal, snapshot pin, or status save cannot use up its time. Shutdown does not write turn outcomes: a turn left `Running` is
settled `Interrupted` with its saved text by `TurnRecoveryService` on the next
start, before the server listens. See `apps/server/src/runtime/lifecycle/shutdown-phases.ts`.

## Shared lifecycle: SessionRuntime + ProtocolAdapter

The shared lifecycle for per-session process adapters lives privately in
`packages/providers`. These adapters hold their own `SessionRuntime<TState>`
and implement or supply `ProtocolAdapter<TState>` through composition.
The runtime owns the session pool, the lazy 60s idle-eviction timer with a `lastUsedAt + isBusy`
guard, Windows `JobObject` attachment, the `EnvService` env snapshot, and the
graceful interruption and process retirement, acting on the child PIDs
the adapter's `spawn` surfaces. The adapter supplies only `spawn`, `isBusy`,
`interrupt`, `close`, and `isStale`.

For a per-session process adapter, supply the `ProtocolAdapter` operations and
construct a `SessionRuntime`. The runtime handles pooling, eviction,
JobObject attachment, and process retirement. Do not hand-roll a session map or an
eviction timer. If the SDK hides the subprocess PID, return an empty `pids`
array from `spawn`. The runtime then cannot end that Provider's processes one
session at a time, so document that limitation. They still end with the server,
because on Windows the server joins its own JobObject before it starts any
process.

OpenCode uses
[`OpenCodeServerPool`](../../../packages/providers/src/private/opencode/opencode-server-pool.ts)
instead. Its pool key includes the executable, working directory, and hostname.
Sessions in one worktree share a server, while another worktree gets a separate
server. Reference counting and idle eviction belong to that pool, so it does
not also create a `SessionRuntime` for each session.
When `provider.opencode.serveUrl` is set, the provider attaches to that
external server and bypasses the pool, because the app must never close or
idle-evict a server it did not start. One serve process hosts many
directories, so every request carries a `directory` query parameter; without
it, sessions run in the server's own working directory.

Both the Claude and Codex providers were originally built with per-turn process spawning
(via their respective SDKs). Both suffered the same reliability issues: stdin pipe timing
failures on Windows, abort signal races, and opaque error messages from stderr status lines
masking the real failure. Both were rewritten to use persistent processes.

For a new per-session CLI adapter, follow these process rules:

- Spawn one long-lived child process per session
- Communicate via stdin/stdout (JSON-RPC, NDJSON, or equivalent streaming protocol)
- Use graceful interruption (RPC call like `turn/interrupt`) before hard process kill
- On Windows, use `taskkill /T /F /PID <pid>` via execFile (not exec) for process tree
  cleanup - Node's `child.kill()` does not kill grandchildren on Windows
- Never pass `AbortSignal` directly to `spawn()` - manage cancellation via protocol-level
  interruption, not OS signals
- Guarantee `ended` event emission in every exit path (clean completion, error, crash, timeout)
- Filter stderr: classify lines as benign (debug log) or fatal (session teardown), never
  surface raw stderr as user-facing error messages

`stopSession` must settle quickly. The turn runtime bounds the wait
(`PROVIDER_STOP_SETTLE_TIMEOUT_MS` in `turn-runtime-controller.ts`); when a
provider does not settle, the turn still finalizes as cancelled and the pooled
session is evicted so the next turn respawns fresh. A wedged `stopSession` must
never leave a thread parked in the "stopping" reservation, because that
reservation suppresses every later terminal event. A wedged stop was how a
finished turn kept the composer and thread list running.

## Session recovery and active-turn liveness

Persisted-session recovery and active-turn liveness have different bounds.
The shared
[`AcpSessionRuntime`](../../../packages/providers/src/private/protocols/acp/acp-session-runtime.ts)
prefers advertised `session/resume` support, then `session/load`. Its recovery
timer measures inactivity, and matching session updates reset it. Updates for
other sessions do not enter the recovery callback. Cursor allows 20 seconds of
recovery inactivity; Devin uses the shared 10-second default. Continuous replay
can therefore take longer than those intervals.

The generic runtime defaults to `fallback-to-new` after failed recovery.
[Cursor](../../../packages/providers/src/private/cursor/runtime/cursor-acp-process-spawner.ts)
and [Devin](../../../packages/providers/src/private/devin/devin-provider.ts) choose
`fail-without-replacement`: a failed or unavailable recovery closes the
transport and fails the turn rather than silently creating a new logical
session. Replay visibility remains adapter-specific. Devin absorbs loaded
history without publishing it as live output. The
[Cursor bridge](../../../packages/providers/src/private/cursor/acp/cursor-acp-client-bridge.ts)
maps matching replay into a separate replay state and publishes those mapped
events, while withholding native turn diffs until recovery completes.

That recovery timer does not supervise an active ACP prompt. A connected
transport or a successful load does not prove that an active Cursor or Devin
turn still makes progress.

[Codex](../../../packages/providers/src/private/codex/codex-provider.ts) waits
for the owning native turn's completion or an explicit process failure. It
does not infer completion from silence or a responsive app-server. Client
WebSocket heartbeats supervise the client connection separately from provider
turn progress.

## Event boundary

### Activity labels

Providers use the existing canonical events for the live activity label. No provider-specific UI branch is required.
Shell tools always read `Running <command>` from `toolInput.command`, so every provider words the same action alike.
For other tools, Read, Edit and Write name the file; otherwise set `toolInput.description` on `ToolUse` to supply a short action label. Keep credentials out of this description.
Without either, the UI uses the tool category. `ToolResult` ends that action.
Non-final `TextDelta` events can supply a Markdown summary heading, such as `**Inspecting layout**`.
The tool label sits inside the status precedence in `deriveRunStatus`; a complete heading from the current open narration segment, then `Thinking`, is the fallback.
Completed tools, child tools, closed thought segments, and reasoning blocks do not supply the label. Plain narration does not become an inferred activity.
Codex already forwards non-final summary deltas. Claude and Cursor use the same tool and narration events; adapters can add descriptions without a wire-schema change.

A provider emits a `ProviderRuntimeEvent`. Its `event` is provider-neutral data
that may reach the renderer. Its optional extension contains provider-native
evidence that must not reach the renderer.

An admitted worker-owned execution sends its canonical provider drafts to the
execution's ordered mailbox. One of a fixed number of workers owns that task
for the execution lifetime. It reduces parent events and file observations.
Accepted progress publishes before its retained save completes, so a blocked
SQLite save does not block live narration or provider completion. The shared
application database writer commits the event, turn state, and publication
receipt together. The server advances saved progress after that receipt and
only publishes the committed event through `TurnEventPipeline`. Stop,
terminalization, and late events use the same execution fence. The mailbox has
bounded capacity and schedules tasks fairly when they share a worker. Every
admitted execution uses this route, whichever provider runs it and whether the
user or the provider started it. A batch for an execution with no worker owner
is rejected.

Every provider preserves ordered stream events when canonical saving falls
behind. Pullable sources stop reading at 256 pending saves per thread and
resume below 128. Claude gates CLI stdout before the SDK's eager reader as well
as its iterator; Codex stops reading stdout; OpenCode holds its HTTP SSE reader;
Cursor and Devin ACP hold reads before their
stdout-backed Web stream reaches the protocol decoder. Provider quirks remain
in adapters; Claude, Cursor, Devin, Copilot and OpenCode share the canonical save queue.

Copilot's SDK callback dispatcher does not await handlers and exposes no
pause API. Its queue therefore has no event-count limit and permits up to
64 MiB of serialized drafts per execution. Exceeding that byte budget logs
an explicit error and fails the execution through its normal delivery-failure
path. No adapter silently discards output to make room for newer output.

Accepted drafts always drain after admission fails. Only output beyond Copilot's
budget is refused, and the execution ends errored with that reason. SDK 0.2.2's
`session.getMessages()` returns a whole event array without pagination; ephemeral
stream deltas are not a durable replay contract. `cliUrl` connects to an external
TCP server, but the SDK owns its private socket and JSON-RPC reader. Pausing it
requires a proxy plus external CLI startup, authentication and shutdown ownership;
that is not a small transport substitution. Mcode uses the default stdio transport,
whose `StreamMessageReader` reads child stdout. Reaching that pipe requires the
TypeScript-private `cliProcess` and an unsafe cast, which this repository forbids.
Keep the explicit budget until a bounded, complete replay or supported transport pause exists.

A Codex app-server created for an already paused thread starts paused. During
exit drain, Codex emits `provider_lost` only if no real native ending was read.
Stop fences Codex before interrupting: requests reach a paused process, but their
replies queue behind unread stdout.
Cursor's unused stream-json turn runner has no production caller and is not part
of this flow; deleting it is separate work.

Stop and teardown release held reads before sending an interrupt or waiting
for native shutdown. ACP Stop releases the current held read, then gates subsequent reads again.
A process exit releases the pause and drains stdout
before reporting the exit; ACP and Codex cap this drain at two seconds because
a descendant can inherit an open pipe. Final native outcomes precede synthetic
exit failures. Event routes belong to the session that spawned the source and
must remain usable during its drain, after removal from the pool. A user Stop
fences the execution on the server before interrupting it; app shutdown is
unfenced so the remaining text and real end still save.

A provider adapter may forward a generic event, consume private native
evidence, or reject malformed evidence with a diagnostic. Only a forwarded
`AgentEvent` reaches the renderer.

Codex collaboration evidence uses a Codex adapter. Claude, Cursor, and Copilot
send generic runtime events and do not invoke that adapter. A new provider adds
an adapter only when it has private native evidence that requires server-side
projection.

The worker-owned receipt covers the parent event and its turn effects
together. It does not prove the renderer displayed the event.

`AgentService` owns provider selection and narrow parent-turn durability. It
does not import a concrete provider, a provider adapter, or a canonical
implementation.

## Codex notices

Codex warnings, security notices, configuration notices, and deprecation
notices appear above the Composer. Configuration notices retain the file path
and one-based line and column range. Reconnect restores the current session;
a new provider session clears the previous notices.

Model reroutes show one current notice in the affected thread and a toast only
when that thread is active. Repeated delivery updates the existing notice. The
upstream `highRiskCyberActivity` reason is a safety reroute, so it does not imply
model unavailability. Authentication recovery produces a notice after Codex
reports recovery.

The Codex adapter validates native notice payloads before projection. Unknown
or malformed notifications produce bounded diagnostics and logs without
copying raw payloads. Its dispatch receipt distinguishes mapped events,
internal state updates, diagnostics, and intentionally ignored methods with a
stable reason. Known child-thread notices retain child attribution. A notice
from an unlinked native thread is logged rather than shown in the chat.

## Devin (ACP)

Devin runs over the local `devin acp` binary behind the shared
`AcpSessionRuntime` (`packages/providers/src/private/devin/`). It is a beta
provider, enabled through `provider.enabled.devin`; `provider.cli.devin`
covers off-PATH installs.

- **Headless auth only.** Mcode never opens a browser and stores no Devin
  secret. Each spawned process authenticates via ACP `authenticate`
  (`methodId: "windsurf-api-key"`, `_meta.headless`, `_meta.api_key`) from
  `WINDSURF_API_KEY` / `DEVIN_API_KEY` / `windsurf_api_key` env vars or Devin's
  own `credentials.toml`. A failed authenticate kills that spawn and fails the
  turn; the next turn retries.
- **Model and mode are session config, not spawn flags.** Both go through
  `session/set_config_option` (`configId: "model"` / `"mode"`) so neither
  change respawns the process. Devin's flattened mode axis
  (normal / accept-edits / smart / bypass / plan) renders inside the shared
  Access Mode control and persists as `threads.devin_mode`; the coarse
  `permissionMode` fallback maps `supervised` -> `normal` and `full` ->
  `bypass`. Classified plan turns send `plan`; the next non-plan turn restores
  the thread's access mode. The adapter tracks the `mode`
  select each session advertises, skips unadvertised values, and surfaces
  them through `provider.listModes` so the picker drops account-gated modes.
- **File access is scoped.** The mandatory `fs/read_text_file` and
  `fs/write_text_file` client callbacks allow the session cwd plus Devin's
  canonical `~/.devin/plans/` directory (where `write_plan` lands); everything
  else outside cwd is refused.
- **No OS sandbox on Windows.** Devin sandboxes only inside WSL 2, so on
  Windows `full` means unsandboxed Bypass. Outside WSL there is no
  sandboxed-autonomy tier; `autonomous` is not offered.
- **Resume without forking.** `session/load` resumes across eviction and
  restart (`threads.sdk_session_id` is the cursor); there is no
  `session/resume`/`session/close`, and teardown is `session/cancel` plus
  process kill. [Handoff v2](../conversation/chat-fork-handoff.md) supplies
  budgeted history inline for a fresh fork or recovery session. Context transfer
  does not require a provider-owned summary query.
- **Conditional cost data.** `contextEstimate` comes from `usage_update` and
  token counts from the `session/prompt` response. If Devin ever sends a
  `usage_update.cost` payload, its USD amount lands on `turnComplete.costUsd`;
  otherwise `costUsd` stays `null`.
- **Stop reasons and limits.** `_cognition.ai/agent_stopped.cause` is treated
  as authoritative over the prompt `stopReason`, so `quota_exhausted`,
  `auth_required`, `content_filter`, `output_truncated`, and friends surface
  as `turnComplete.reason` instead of a silent `end_turn`. Limit reasons
  (`max_turn_requests`, `max_tokens`, `output_truncated`) auto-continue with a
  bare "continue" prompt, matching Devin's own continue flow, up to a bound of
  eight; the final reason is still reported so the user can continue manually.
  User stops emit `ended.outcome: "cancelled"` so the footer reads "You
  stopped" rather than a silent completion. `session/load` replays the full
  history before resolving, so updates absorbed while `sessionId` is still
  unset are kept out of the live transcript instead of duplicating it.
- **Cancellation deadline.** After the `session/cancel` write settles,
  `stopSession` gives the prompt a bounded window to settle. On expiry it
  kills the child and warms a replacement `devin acp` process in the background.
  The next turn reloads the session via `session/load`. The cancel write is
  outside this window and can block teardown, so this is not an end-to-end
  cancellation deadline. See [the adapter](../../../packages/providers/src/private/devin/devin-provider.ts).

## Approvals

Choice intent describes authority, not button wording. `allow_once` permits the
current request, `allow_scoped` permits the stated scope, and `provider` preserves
a native option whose semantics Mcode must not relabel. Scope descriptions are
sent whole. If a scoped description exceeds 500 characters or cannot state every
update, omit that choice, never a deny choice.

- Claude offers a session choice only for non-empty, describable rule or directory
  suggestions. Every forwarded update targets the session, even when the SDK
  suggests persistent settings. A suggestion set that includes a mode change
  offers no session choice, because a mode change alters policy beyond the named
  scope.
- Copilot stores exact shell command identifiers only when the native request
  permits session approval. Every identifier in a later request must be granted.
  Shell requests with file-write redirection never match a grant. Copilot CLI
  1.0.25 enables its script-safety parser only in its own CLI modes, so SDK
  sessions report `canOfferSessionApproval: false` for every shell request and
  only URL and MCP grants appear in practice.
  URL grants cover the origin (scheme, host and port); MCP grants cover the server/tool
  pair. These grants never approve read, write or custom-tool requests and clear
  on permission-mode changes and session close.
- Codex retains its native session approval for the stated command or files.
  Cursor and Devin preserve native labels and option IDs, including both reject
  variants. Their `allow_always` options have provider intent, not an invented
  session lifetime. Devin hides `allow_always_global` and reflects `switch_bypass`
  in the thread's mode. An option too long for the card is dropped, not truncated,
  because one invalid choice would otherwise auto-deny the whole request. A reject
  keeps its native ID under the label "Deny".
- OpenCode's "Always allow" describes the saved grant patterns, which can be
  broader than the requested resources. These grants outlive the current session.
  In v2, an absent or empty `save` list persists nothing, so only "Allow once"
  is offered with the requested patterns. See upstream
  [permission reply handling](https://github.com/anomalyco/opencode/blob/dev/packages/core/src/permission.ts).

A deny note is offered only where the provider's native deny answer carries
text: Claude's `message` and Copilot's `feedback`. Those adapters set
`noteChoiceId` to the deny choice that carries the note, and the server rejects a
note sent with any other choice. Codex, Cursor, Devin, and OpenCode get no note
row; there the user denies and then sends a message. A non-native route (a Codex
steer or a next-turn message) would need its own acknowledgement and failure
states, so it stays out until a user need justifies them.
