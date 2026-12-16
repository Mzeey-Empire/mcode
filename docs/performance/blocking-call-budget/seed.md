# Blocking-call budget seed (#2906)

Status: provisional audit, NOT approved allowances or a final zero claim. No production, CI or policy changes. All raw counts retain proposed exemptions; tracing and provenance gaps remain.

## Source universe and method

Run `bun docs/performance/blocking-call-budget/audit.ts --json`. TypeScript 5.9.3 parses source without executing the app. Invocation expressions carry distinct line/column locations; compiler symbols and local initializer bindings resolve supported calls. Six entries are read from `scripts/build-server-dev-bundle.mjs` entryPoints. Runtime edges include literal imports, re-exports, dynamic imports, requires and import-equals; type-only edges are excluded. Module URLs discover child source but never connect a child to its parent execution. Every file records its reaching entries. Server only is serving unless caller evidence proves startup; worker/child only is worker or child; both is mixed; no entry is serving (unreachable production module, counted). Labels never come from names or a Sync suffix.

- Include non-declaration TS/JS in apps/server/src selected by apps/server/tsconfig.json, including unreachable modules. Its src roots exclude node_modules, dist and src/**/__tests__/**; .swcrc excludes __tests__. testing/, reliability and performance modules remain counted.
- Follow runtime first-party package dependencies: packages/agent-model/src, packages/contracts/src, packages/providers/src, packages/shared/src, packages/thread-orchestration/src.
- Exclude node_modules, dist, declarations, web and Electron. Test/spec/bench suffixes and __fixtures__ are additional audit exclusions whose full build derivation remains G5. Other fixture-named production modules are not exempt.
- Literal module URL candidates discover child source separately. PTY ./pty-host.cjs maps to pty-host-entry.ts for discovery only. Nonliteral selection remains G5.

Scanned files: 903. Discovery diagnostics: 0. Exact files, reaching entries and zero counts are in [seed.json](seed.json). No execution exemptions subtracted.

## Four independent families

| Family | Total |
|---|---:|
| filesystem | 262 |
| process | 18 |
| helpers | 35 |
| sqliteImports | 215 |

Families overlap; their sum is not unique operations. SQLite counts declarations/literal import/require expressions, including type-only, for bun/node SQLite, better-sqlite3/sqlite3 and supported Drizzle SQLite entries. Imports do not prove SQL execution ownership.

| Context | Rows |
|---|---:|
| serving | 125 |
| mixed | 107 |
| worker or child | 6 |
| serving (unreachable production module, counted) | 34 |
| startup | 8 |

## Helper registry and callers

Helper invocations: **674 -> 35**. Remove one installServerDiagnostics invocation, three asynchronous tracker application invocations and 638 logger invocations; add three markFailed invocations that can synchronously write failure markers. Shared Winston logger methods are not registered helpers: ordinary writes stream, and occasional synchronous rotation runs inside an excluded dependency (G8). First-use directory creation remains recorded at resolveLogDir. First-party synchronous logging and diagnostic append/flush helpers stay registered. This counts potential blocking, not measured disk writes.

- `packages/shared/src/logging/index.ts#appendLogSync`: logging/index.ts:17-21 creates the directory synchronously in resolveLogDir; appendLogSync:65-70 appends synchronously; getLogPath:74-75 creates the directory; getRecentLogs:82-105 creates/reads/stats synchronously. First transport attachment's directory creation is recorded against resolveLogDir at :32. Callers: none resolved in this source universe.
- `packages/shared/src/logging/index.ts#getRecentLogs`: logging/index.ts:17-21 creates the directory synchronously in resolveLogDir; appendLogSync:65-70 appends synchronously; getLogPath:74-75 creates the directory; getRecentLogs:82-105 creates/reads/stats synchronously. First transport attachment's directory creation is recorded against resolveLogDir at :32. Callers: none resolved in this source universe.
- `packages/shared/src/logging/index.ts#getLogPath`: logging/index.ts:17-21 creates the directory synchronously in resolveLogDir; appendLogSync:65-70 appends synchronously; getLogPath:74-75 creates the directory; getRecentLogs:82-105 creates/reads/stats synchronously. First transport attachment's directory creation is recorded against resolveLogDir at :32. Callers: none resolved in this source universe.
- `packages/shared/src/logging/index.ts#resolveLogDir`: logging/index.ts:17-21 creates the directory synchronously in resolveLogDir; appendLogSync:65-70 appends synchronously; getLogPath:74-75 creates the directory; getRecentLogs:82-105 creates/reads/stats synchronously. First transport attachment's directory creation is recorded against resolveLogDir at :32. Callers: `packages/shared/src/logging/index.ts:32:18` (module/callback), `packages/shared/src/logging/index.ts:70:39` (appendLogSync), `packages/shared/src/logging/index.ts:75:10` (getLogPath), `packages/shared/src/logging/index.ts:83:18` (getRecentLogs).
- `packages/shared/src/diagnostics/recorder.ts#flushSync`: recorder.ts:148-149 directly calls Sink.flushSync, including from stop:190. Pending data can be written synchronously; empty or disabled recording can do no I/O. Callers: `apps/server/src/runtime/diagnostics/server-diagnostics.ts:178:5` (installServerDiagnostics), `apps/server/src/runtime/reliability-harness/control.ts:166:7` (executeReliabilityControl), `packages/shared/src/diagnostics/recorder.ts:190:5` (stop).
- `packages/shared/src/diagnostics/internal/sink.ts#flushSync`: sink.ts:123-127 flushSync calls rewriteUnconfirmedSync:204-215 and writeQueuedSync:218-231, which reach appendLinesSync:285-294. markFailed:243-255 calls writeLastMarkersSync:258-268 immediately, including from asynchronous flush failures. sizeOfSync:314-328 creates/stats uncached files; rotateIfPresentSync:353 onward renames segments. All can block on that call when their data/cache/failure/rotation condition holds. Ordinary write:103-118 queues; appendLines:278-283 awaits filesystem APIs. Callers: `packages/shared/src/diagnostics/recorder.ts:149:5` (flushSync).
- `packages/shared/src/diagnostics/internal/sink.ts#rewriteUnconfirmedSync`: sink.ts:123-127 flushSync calls rewriteUnconfirmedSync:204-215 and writeQueuedSync:218-231, which reach appendLinesSync:285-294. markFailed:243-255 calls writeLastMarkersSync:258-268 immediately, including from asynchronous flush failures. sizeOfSync:314-328 creates/stats uncached files; rotateIfPresentSync:353 onward renames segments. All can block on that call when their data/cache/failure/rotation condition holds. Ordinary write:103-118 queues; appendLines:278-283 awaits filesystem APIs. Callers: `packages/shared/src/diagnostics/internal/sink.ts:125:5` (flushSync).
- `packages/shared/src/diagnostics/internal/sink.ts#writeQueuedSync`: sink.ts:123-127 flushSync calls rewriteUnconfirmedSync:204-215 and writeQueuedSync:218-231, which reach appendLinesSync:285-294. markFailed:243-255 calls writeLastMarkersSync:258-268 immediately, including from asynchronous flush failures. sizeOfSync:314-328 creates/stats uncached files; rotateIfPresentSync:353 onward renames segments. All can block on that call when their data/cache/failure/rotation condition holds. Ordinary write:103-118 queues; appendLines:278-283 awaits filesystem APIs. Callers: `packages/shared/src/diagnostics/internal/sink.ts:126:5` (flushSync), `packages/shared/src/diagnostics/internal/sink.ts:127:29` (flushSync).
- `packages/shared/src/diagnostics/internal/sink.ts#markFailed`: sink.ts:123-127 flushSync calls rewriteUnconfirmedSync:204-215 and writeQueuedSync:218-231, which reach appendLinesSync:285-294. markFailed:243-255 calls writeLastMarkersSync:258-268 immediately, including from asynchronous flush failures. sizeOfSync:314-328 creates/stats uncached files; rotateIfPresentSync:353 onward renames segments. All can block on that call when their data/cache/failure/rotation condition holds. Ordinary write:103-118 queues; appendLines:278-283 awaits filesystem APIs. Callers: `packages/shared/src/diagnostics/internal/sink.ts:184:7` (flushAsync), `packages/shared/src/diagnostics/internal/sink.ts:213:7` (rewriteUnconfirmedSync), `packages/shared/src/diagnostics/internal/sink.ts:227:7` (writeQueuedSync).
- `packages/shared/src/diagnostics/internal/sink.ts#writeLastMarkersSync`: sink.ts:123-127 flushSync calls rewriteUnconfirmedSync:204-215 and writeQueuedSync:218-231, which reach appendLinesSync:285-294. markFailed:243-255 calls writeLastMarkersSync:258-268 immediately, including from asynchronous flush failures. sizeOfSync:314-328 creates/stats uncached files; rotateIfPresentSync:353 onward renames segments. All can block on that call when their data/cache/failure/rotation condition holds. Ordinary write:103-118 queues; appendLines:278-283 awaits filesystem APIs. Callers: `packages/shared/src/diagnostics/internal/sink.ts:254:5` (markFailed).
- `packages/shared/src/diagnostics/internal/sink.ts#appendLinesSync`: sink.ts:123-127 flushSync calls rewriteUnconfirmedSync:204-215 and writeQueuedSync:218-231, which reach appendLinesSync:285-294. markFailed:243-255 calls writeLastMarkersSync:258-268 immediately, including from asynchronous flush failures. sizeOfSync:314-328 creates/stats uncached files; rotateIfPresentSync:353 onward renames segments. All can block on that call when their data/cache/failure/rotation condition holds. Ordinary write:103-118 queues; appendLines:278-283 awaits filesystem APIs. Callers: `packages/shared/src/diagnostics/internal/sink.ts:209:9` (rewriteUnconfirmedSync), `packages/shared/src/diagnostics/internal/sink.ts:222:9` (writeQueuedSync), `packages/shared/src/diagnostics/internal/sink.ts:263:9` (writeLastMarkersSync).
- `packages/shared/src/diagnostics/internal/sink.ts#sizeOfSync`: sink.ts:123-127 flushSync calls rewriteUnconfirmedSync:204-215 and writeQueuedSync:218-231, which reach appendLinesSync:285-294. markFailed:243-255 calls writeLastMarkersSync:258-268 immediately, including from asynchronous flush failures. sizeOfSync:314-328 creates/stats uncached files; rotateIfPresentSync:353 onward renames segments. All can block on that call when their data/cache/failure/rotation condition holds. Ordinary write:103-118 queues; appendLines:278-283 awaits filesystem APIs. Callers: `packages/shared/src/diagnostics/internal/sink.ts:287:16` (appendLinesSync).
- `packages/shared/src/diagnostics/internal/sink.ts#rotateIfPresentSync`: sink.ts:123-127 flushSync calls rewriteUnconfirmedSync:204-215 and writeQueuedSync:218-231, which reach appendLinesSync:285-294. markFailed:243-255 calls writeLastMarkersSync:258-268 immediately, including from asynchronous flush failures. sizeOfSync:314-328 creates/stats uncached files; rotateIfPresentSync:353 onward renames segments. All can block on that call when their data/cache/failure/rotation condition holds. Ordinary write:103-118 queues; appendLines:278-283 awaits filesystem APIs. Callers: `packages/shared/src/diagnostics/internal/sink.ts:289:7` (appendLinesSync).
- `apps/server/src/runtime/diagnostics/server-diagnostics.ts#appendDailyLogSync`: server-diagnostics.ts:36-40 mkdirSync/appendFileSync; appendDailyLogSync:47-48 and recordFatalError:74-88 call it synchronously. installServerDiagnostics:151-186 installs callbacks and a lag watch; the installation call is excluded and callback writes remain counted. Callers: `apps/server/src/runtime/diagnostics/server-diagnostics.ts:104:7` (startEventLoopLagWatch), `apps/server/src/runtime/diagnostics/server-diagnostics.ts:179:5` (installServerDiagnostics).
- `apps/server/src/runtime/diagnostics/server-diagnostics.ts#appendJsonlSync`: server-diagnostics.ts:36-40 mkdirSync/appendFileSync; appendDailyLogSync:47-48 and recordFatalError:74-88 call it synchronously. installServerDiagnostics:151-186 installs callbacks and a lag watch; the installation call is excluded and callback writes remain counted. Callers: `apps/server/src/runtime/diagnostics/server-diagnostics.ts:48:3` (appendDailyLogSync), `apps/server/src/runtime/diagnostics/server-diagnostics.ts:87:3` (recordFatalError), `apps/server/src/runtime/diagnostics/server-diagnostics.ts:88:3` (recordFatalError).
- `apps/server/src/runtime/diagnostics/server-diagnostics.ts#recordFatalError`: server-diagnostics.ts:36-40 mkdirSync/appendFileSync; appendDailyLogSync:47-48 and recordFatalError:74-88 call it synchronously. installServerDiagnostics:151-186 installs callbacks and a lag watch; the installation call is excluded and callback writes remain counted. Callers: `apps/server/src/runtime/diagnostics/server-diagnostics.ts:160:5` (installServerDiagnostics), `apps/server/src/runtime/diagnostics/server-diagnostics.ts:166:5` (installServerDiagnostics).
- `apps/server/src/runtime/persistence/sqlite/bounded-write-batches.ts#runBoundedWriteBatchesSync`: bounded-write-batches.ts:50-70 single batch, :74-119 async batches and :123-160 sync batches execute synchronous SQLite transactions on nonempty input. The async variant commits before its first yield, so it stays registered. Callers: `apps/server/src/features/agents/canonical/canonical-agent-store.ts:2043:5` (recordParentNarrativeRecovery).
- `apps/server/src/runtime/persistence/sqlite/bounded-write-batches.ts#runBoundedWriteBatch`: bounded-write-batches.ts:50-70 single batch, :74-119 async batches and :123-160 sync batches execute synchronous SQLite transactions on nonempty input. The async variant commits before its first yield, so it stays registered. Callers: none resolved in this source universe.
- `apps/server/src/runtime/persistence/sqlite/bounded-write-batches.ts#runBoundedWriteBatches`: bounded-write-batches.ts:50-70 single batch, :74-119 async batches and :123-160 sync batches execute synchronous SQLite transactions on nonempty input. The async variant commits before its first yield, so it stays registered. Callers: `apps/server/src/features/agents/canonical/canonical-agent-store.ts:2059:11` (recordParentNarrativeRecoveryYielding), `apps/server/src/features/agents/canonical/canonical-agent-store.ts:2300:32` (writeParentTerminalBatches).
- `apps/server/src/features/agents/turns/turn-file-tracker.ts#beginTurn`: turn-file-tracker.ts:166-199 begins turns with realpathSync, including handoff validation through canonicalWorkingRoot:819-821; :235-247 captures synchronous observations; :399-417 dispatches through observeCandidateSynchronously:875 to synchronous path/read helpers:901-1026. These can block on this call. observeCapturedToolUse:258-276 and observeToolResult:279-304 enqueue Promise work with awaited filesystem reads at candidatePaths:453-475; both are excluded. Callers: none resolved in this source universe.
- `apps/server/src/features/agents/turns/turn-file-tracker.ts#beginExecutionTurn`: turn-file-tracker.ts:166-199 begins turns with realpathSync, including handoff validation through canonicalWorkingRoot:819-821; :235-247 captures synchronous observations; :399-417 dispatches through observeCandidateSynchronously:875 to synchronous path/read helpers:901-1026. These can block on this call. observeCapturedToolUse:258-276 and observeToolResult:279-304 enqueue Promise work with awaited filesystem reads at candidatePaths:453-475; both are excluded. Callers: `apps/server/src/features/agents/execution/execution-file-evidence-coordinator.ts:62:21` (begin).
- `apps/server/src/features/agents/turns/turn-file-tracker.ts#beginTurnFromHandoff`: turn-file-tracker.ts:166-199 begins turns with realpathSync, including handoff validation through canonicalWorkingRoot:819-821; :235-247 captures synchronous observations; :399-417 dispatches through observeCandidateSynchronously:875 to synchronous path/read helpers:901-1026. These can block on this call. observeCapturedToolUse:258-276 and observeToolResult:279-304 enqueue Promise work with awaited filesystem reads at candidatePaths:453-475; both are excluded. Callers: `apps/server/src/features/agents/execution/execution-worker-file-evidence.ts:55:10` (begin).
- `apps/server/src/features/agents/turns/turn-file-tracker.ts#captureToolUseObservation`: turn-file-tracker.ts:166-199 begins turns with realpathSync, including handoff validation through canonicalWorkingRoot:819-821; :235-247 captures synchronous observations; :399-417 dispatches through observeCandidateSynchronously:875 to synchronous path/read helpers:901-1026. These can block on this call. observeCapturedToolUse:258-276 and observeToolResult:279-304 enqueue Promise work with awaited filesystem reads at candidatePaths:453-475; both are excluded. Callers: `apps/server/src/features/agents/execution/execution-file-observation-handoff.ts:46:22` (capture).
- `apps/server/src/features/agents/turns/turn-file-tracker.ts#synchronousObservations`: turn-file-tracker.ts:166-199 begins turns with realpathSync, including handoff validation through canonicalWorkingRoot:819-821; :235-247 captures synchronous observations; :399-417 dispatches through observeCandidateSynchronously:875 to synchronous path/read helpers:901-1026. These can block on this call. observeCapturedToolUse:258-276 and observeToolResult:279-304 enqueue Promise work with awaited filesystem reads at candidatePaths:453-475; both are excluded. Callers: `apps/server/src/features/agents/turns/turn-file-tracker.ts:247:26` (captureToolUseObservation).
- `apps/server/src/features/agents/turns/turn-file-tracker.ts#synchronousObservation`: turn-file-tracker.ts:166-199 begins turns with realpathSync, including handoff validation through canonicalWorkingRoot:819-821; :235-247 captures synchronous observations; :399-417 dispatches through observeCandidateSynchronously:875 to synchronous path/read helpers:901-1026. These can block on this call. observeCapturedToolUse:258-276 and observeToolResult:279-304 enqueue Promise work with awaited filesystem reads at candidatePaths:453-475; both are excluded. Callers: `apps/server/src/features/agents/turns/turn-file-tracker.ts:407:42` (synchronousObservations).

Excluded helpers:
- `HandoffCheckoutService.syncCheckoutFromHead`: async checkout synchronization
- `GitWatcherService.publishCheckoutSync`: async publication awaiting checkout synchronization
- `installServerDiagnostics`: server-diagnostics.ts:151-186 registers callbacks; actual callback writes are counted at their invocation sites.
- `TurnFileTracker.observeCapturedToolUse`: turn-file-tracker.ts:258-276 enqueues asynchronous capture; candidatePaths:453-475 awaits filesystem work.
- `TurnFileTracker.observeToolResult`: turn-file-tracker.ts:279-304 enqueues asynchronous capture/recompute; no synchronous filesystem work on that call.

## Reviewed SQLite import boundary proposal

- `apps/server/src/runtime/persistence/sqlite/database.ts`: SQLite connection creation and migration engine; import exemption only.
- `apps/server/src/runtime/persistence/sqlite/read-only-database.ts`: Physically read-only connection factory; import exemption does not exempt its synchronous PRAGMAs.
- `apps/server/src/runtime/persistence/sqlite/bootstrap-drizzle.ts`: Drizzle migration bookkeeping; its filesystem calls remain counted.
- `apps/server/src/runtime/persistence/sqlite/schema.ts`: Drizzle SQLite schema declaration; no directory exemption.

Type-only SQLite imports outside this boundary, with no execution-location claim:
- `apps/server/src/application/bootstrap/server-bootstrap.ts:209` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/application/composition/container.ts:8` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/agent-storage-write-handlers.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/approvals/approval-receipt-store.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/background/background-command-store.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/canonical/accepted-feature-write.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/canonical/canonical-accepted-write.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/canonical/canonical-agent-boundary.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/canonical/canonical-agent-event-store.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/canonical/canonical-agent-read-repository.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/canonical/canonical-agent-store.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/canonical/canonical-agent-writer-receipts.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/canonical/canonical-codex-collaboration-coordinator.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/canonical/canonical-codex-system-error-projection.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/canonical/canonical-context-compaction-projection.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/canonical/canonical-conversation-projection-reader.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/canonical/canonical-execution-semantic-writer.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/canonical/canonical-item-content-tail.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/canonical/canonical-parent-turn-lifecycle.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/canonical/canonical-parent-turn-write.ts:6` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/canonical/canonical-provider-projection.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/canonical/canonical-runtime-write-handlers.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/collaboration/subagent-roster-service.ts:15` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/commands/goal-command-write-operations.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/conversation/migrations/conversation-conversion-write-handlers.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/conversation/migrations/conversation-display-materialization-store.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/conversation/migrations/legacy-conversation-migration-store.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/conversation/narrative/narrative-store.ts:41` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/conversation/narrative/persistence/thought-segment-repo.ts:5` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/conversation/narrative/persistence/thought-segment-store.ts:8` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/conversation/persistence/message-repo.ts:5` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/conversation/persistence/message-store.ts:8` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/events/persistence/hook-execution-repo.ts:5` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/events/persistence/hook-execution-store.ts:8` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/execution/turn-file-evidence-ledger.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/orchestration/persistence/task-repo.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/orchestration/persistence/task-store.ts:6` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/planning/persistence/plan-comment-store.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/planning/persistence/plan-implement-store.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/planning/persistence/plan-question-answers-repo.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/planning/persistence/plan-question-answers-store.ts:11` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/planning/persistence/plan-repo.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/planning/persistence/plan-store.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/planning/persistence/plan-write-availability.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/recovery/turn-resume-schedule-store.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/steering/persistence/turn-steer-repo.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/steering/persistence/turn-steer-store.ts:6` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/steering/persistence/turn-steer-write-operations.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/tools/persistence/tool-call-record-repo.ts:5` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/tools/persistence/tool-call-record-store.ts:8` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/turns/parent-assistant-text-checkpoint-service.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/turns/parent-assistant-text-checkpoint-store.ts:4` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/turns/parent-assistant-text-write-handlers.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/turns/persistence/turn-diff-repo.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/turns/persistence/turn-diff-store.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/turns/persistence/turn-file-evidence-store.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/turns/persistence/turn-revert-store.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/turns/persistence/turn-revert-write-operations.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/turns/persistence/turn-snapshot-repo.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/turns/persistence/turn-snapshot-store.ts:7` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/agents/turns/turn-conversation-write-operations.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/projects/diffs/revert/turn-revert-context.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/projects/diffs/snapshots/snapshot-ref-pins.ts:3` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/projects/diffs/snapshots/snapshot-store-identity.ts:3` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/projects/diffs/snapshots/turn-snapshot-range.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/projects/environment/persistence/project-action-run-repo.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/projects/environment/persistence/project-action-run-store.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/projects/environment/persistence/project-action-run-write-operations.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/projects/environment/persistence/workspace-environment-configuration-repo.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/projects/environment/persistence/workspace-environment-configuration-store.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/projects/environment/persistence/workspace-environment-configuration-write-operations.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/projects/environment/workspace-environment-automatic-repository.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/projects/environment/workspace-environment-automatic-store.ts:5` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/projects/environment/workspace-environment-automatic-write-operations.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/projects/environment/workspace-environment-service.ts:15` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/projects/git/commits/persistence/git-commit-request-repo.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/projects/git/commits/persistence/git-commit-request-store.ts:5` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/projects/git/commits/persistence/git-commit-request-write-operations.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/projects/lifecycle/project-lifecycle-store.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/projects/lifecycle/project-lifecycle-write-operations.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/projects/persistence/workspace-move-store.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/projects/persistence/workspace-repo.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/projects/persistence/workspace-store.ts:8` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/projects/persistence/worktree-repo.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/projects/persistence/worktree-store.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/projects/persistence/worktree-write-operations.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/projects/testing/owned-test-database.ts:4` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/providers/catalog/persistence/provider-catalog-snapshot-repo.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/providers/catalog/persistence/provider-catalog-snapshot-store.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/providers/catalog/persistence/provider-catalog-snapshot-write-operations.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/providers/models/persistence/model-cache-repo.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/providers/models/persistence/model-cache-store.ts:7` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/providers/models/persistence/model-cache-write-operations.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/providers/status/model-sightings-repo.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/providers/status/model-sightings-store.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/providers/status/model-sightings-write-operations.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/pull-requests/links/pull-request-link-funnel.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/pull-requests/links/pull-request-link-repair.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/pull-requests/reviews/persistence/pull-request-review-link-repo.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/pull-requests/reviews/persistence/pull-request-review-link-store.ts:6` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/pull-requests/reviews/persistence/review-write-handlers.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/pull-requests/status/pull-request-wake-service.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/pull-requests/status/pull-request-wake-store.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/pull-requests/status/pull-request-watch-service.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/pull-requests/status/pull-request-watch-store.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/terminal/cleanup/terminal-cleanup-ledger-store.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/terminal/cleanup/terminal-cleanup-ledger-write-operations.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/terminal/cleanup/terminal-cleanup-ledger.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/terminal/preferences/workspace-terminal-preferences-service.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/terminal/preferences/workspace-terminal-preferences-store.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/terminal/preferences/workspace-terminal-preferences-write-operations.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/thread-control/attention/plan-waiting-source.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/thread-control/attention/thread-attention-service.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/thread-control/authority/persistence/thread-control-approval-repo.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/thread-control/authority/persistence/thread-control-approval-store.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/thread-control/authority/persistence/thread-control-approval-write-handlers.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/thread-control/authority/persistence/thread-control-audit-store.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/thread-control/authority/persistence/thread-control-audit-write-handlers.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/thread-control/cleanup/persistence/cleanup-job-repo.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/thread-control/cleanup/persistence/cleanup-job-store.ts:9` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/thread-control/cleanup/persistence/cleanup-job-write-handlers.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/thread-control/delegation/delegated-task-repo.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/thread-control/delegation/delegated-task-store.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/thread-control/delegation/delegated-task-write-operations.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/thread-control/external/external-thread-control-pairing-service.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/thread-control/external/external-thread-control-pairing-store.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/thread-control/external/external-thread-control-pairing-write-handlers.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/thread-control/persistence/thread-activity.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/thread-control/persistence/thread-provider-session-repo.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/thread-control/persistence/thread-provider-session-store.ts:9` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/thread-control/persistence/thread-provider-session-write-operations.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/thread-control/persistence/thread-repo.ts:3` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/thread-control/persistence/thread-store.ts:20` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/thread-control/persistence/thread-write-handlers.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/thread-control/testing/thread-persistence-test-runtime.ts:5` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/thread-startup/persistence/thread-startup-repo.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/thread-startup/persistence/thread-startup-store.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/features/thread-startup/thread-startup-state-write-operations.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/runtime/diagnostics/reader/canonical-db.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/runtime/memory/memory-pressure-service.ts:11` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/runtime/persistence/sqlite/application-database-handlers.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/runtime/persistence/sqlite/bounded-write-batches.ts:2` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/runtime/persistence/sqlite/drizzle-changes.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/runtime/persistence/sqlite/owned-database-command.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/runtime/persistence/sqlite/performance/sqlite-profile-write-operations.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/runtime/persistence/sqlite/performance/sqlite-profile.ts:5` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/runtime/persistence/sqlite/sqlite-connection-policy.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/runtime/persistence/sqlite/sqlite-maintenance-write-operation.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/runtime/persistence/sqlite/testing/migrate-test-database.ts:1` (`bun:sqlite:type-only`), **type-only**.
- `apps/server/src/runtime/persistence/sqlite/testing/migrated-test-database.ts:2` (`bun:sqlite:type-only`), **type-only**.

## Proposed execution exemptions

- `apps/server/src/features/pull-requests/links/pull-request-link-repair.ts` (worker or child), only bun.spawnSync: Worker-owned bootstrap remote listing; no conversion ticket. Only production repairPullRequestLinks caller: canonical-agent-writer.worker.ts:2,45-49 -> openBootstrapDatabase({repairPullRequestLinks}) -> database.ts:206-217 synchronous migration callback. application-database-writer.ts:358-365 creates the canonical writer Worker; build-server-dev-bundle.mjs:465 bundles its separate entry. repositoryForFolder at :26 runs git -C <folder> remote -v. No serving main-thread caller found. Entries: apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts.
- `apps/server/src/runtime/process/orphan-cleanup.ts` (startup), only child_process.execSync, fs.readFileSync, process.kill, fs.existsSync: #3011 requests only orphan-cleanup.ts primitive locations 40:19, 49:14, 114:56, 115:48, 330:56, 331:48, 340:8 and 341:27 through the two startup invocations; no file, directory or name-based exemption. Verified at 82e97a690fb155d5ce14124e080b5ee782d2fbda: server-bootstrap.ts:1258 calls killOrphanedServer and :1263 calls reapOrphanedPtys synchronously, before bootstrapServer is invoked at :1366. IPC binds at :1356; HTTP follows at :1363 -> startServerAndSubscribe:1232 -> listen:1164 -> listenWithPortRetry. Both cleanup functions return void and finish their synchronous call trees before either bind; this proves call completion, not OS process-exit acknowledgement. No other production invocation found. Callback forwarding remains G3; see ledger.md orphan startup request for scope and exclusions. Entries: apps/server/src/index.ts.
- `apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts` (worker or child), only fs.existsSync: Worker entry openDatabase path check. createDatabaseWriterWorker in application-database-writer.ts:358-365 instantiates this separate entry; build-server-dev-bundle.mjs:465 explicitly bundles it. Entries: apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts.
- `apps/server/src/features/terminal/io/terminal-io.worker.ts` (worker or child), only process.kill: checkHostLiveness(pid,0) in terminal data worker. Separate Worker entry bundled by build-server-dev-bundle.mjs:480; terminal-io.worker.ts owns terminal data sockets and host IPC. Main-side containment is explicitly separate and stays counted. Entries: apps/server/src/features/terminal/io/terminal-io.worker.ts.
- `apps/server/src/application/bootstrap/startup-progress.ts` (worker or child), only fs.mkdirSync, fs.writeFileSync, fs.renameSync: Three newly resolved worker-only primitive rows. startup-progress.ts:13-15; runtime import graph reaches this module only from the canonical writer entry. Entries: apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts.

All 11 proved round 1 startup/worker rows agree with the graph (worker wording becomes worker or child). Three startup-progress.ts rows newly resolve to canonical writer worker only. No proved-context disagreement and no shutdown-only exemption.

## Mixed paths retained as counted

Both server index and worker entries reach these modules. Exact entries are in seed.json; no directory exemption applies.
- `apps/server/src/application/bootstrap/startup-failure.ts`
- `apps/server/src/features/agents/turns/parent-assistant-text-checkpoint-store.ts`
- `apps/server/src/features/agents/turns/turn-file-tracker.ts`
- `apps/server/src/features/projects/diffs/snapshots/snapshot-store-identity.ts`
- `apps/server/src/features/projects/git/git-ref-targets.ts`
- `apps/server/src/features/terminal/host/posix-process-scope.ts`
- `apps/server/src/runtime/persistence/sqlite/bootstrap-drizzle.ts`
- `apps/server/src/runtime/persistence/sqlite/database.ts`
- `apps/server/src/runtime/persistence/sqlite/ledger-guard.ts`
- `apps/server/src/runtime/persistence/sqlite/migration-backup.ts`
- `apps/server/src/runtime/persistence/sqlite/migration-catalogue.ts`
- `apps/server/src/runtime/persistence/sqlite/migration-history-repair.ts`
- `apps/server/src/runtime/process/containment/process-kill.ts`
- `apps/server/src/runtime/process/process-start-worker-client.ts`
- `apps/server/src/shared/filesystem/path-identity.ts`
- `packages/providers/src/bounded-tool-output.ts`
- `packages/providers/src/private/claude/claude-executable.ts`
- `packages/providers/src/private/codex/codex-version.ts`
- `packages/providers/src/private/copilot/copilot-helpers.ts`
- `packages/providers/src/private/cursor/acp/cursor-acp-client-bridge.ts`
- `packages/providers/src/private/cursor/instructions/cursor-acp-prompt.ts`
- `packages/providers/src/private/cursor/instructions/cursor-agent-guidance.ts`
- `packages/providers/src/private/cursor/instructions/cursor-prompt.ts`
- `packages/providers/src/private/devin/devin-credentials.ts`
- `packages/providers/src/private/devin/devin-provider.ts`
- `packages/providers/src/private/session-runtime.ts`
- `packages/shared/src/diagnostics/internal/sink.ts`
- `packages/shared/src/logging/index.ts`

## Wrapper and package evidence

`TurnFileTracker.captureToolUseObservation` is reached from `execution-file-observation-handoff.ts:46`, and beginExecutionTurn from `execution-file-evidence-coordinator.ts:62`. Worker observation application is asynchronous and excluded from helpers; synchronous capture stays counted. #3004 owns ordering before #3005 conversion. `parent-assistant-text-checkpoint-store.ts` stays mixed; #3002 separates contexts before #3003. `shared/filesystem/path-identity.ts:29` counts realpathSync.native once; #2985/#2986/#2987/#3015 own migration. Diagnostics flush from server-diagnostics.ts:178 and reliability-harness/control.ts:166 reaches recorder flush -> sink flush -> synchronous writes; active serving callbacks prevent a blanket shutdown exemption. #2921 owns sink failure markers, #2922 fatal/exit writes, and serving stall-warning writes remain G7. Provider bounded-tool-output artifacts/pruning stay #2996/#3010. Caller locations and import edges are in seed.json; complete interprocedural serving chains remain G4.

## Per-file and per-operation counts

Method: audit command above. Every positive operation inherits its file's serving-dependency reason and entries. Zero rows remain in seed.json.

### `apps/server/src/application/bootstrap/agent-runtime-contract.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.writeFileSync` | 2 |
| filesystem | `fs.lstatSync` | 1 |
| filesystem | `fs.readFileSync` | 1 |
| filesystem | `fs.rmSync` | 2 |
| filesystem | `fs.renameSync` | 1 |

### `apps/server/src/application/bootstrap/server-bootstrap.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 4 |
| filesystem | `fs.readFileSync` | 2 |
| filesystem | `fs.mkdirSync` | 1 |
| filesystem | `fs.writeFileSync` | 2 |
| filesystem | `fs.unlinkSync` | 3 |
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/application/bootstrap/startup-failure.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.mkdirSync` | 1 |
| filesystem | `fs.writeFileSync` | 1 |
| filesystem | `fs.renameSync` | 1 |

### `apps/server/src/application/bootstrap/startup-progress.ts`

Serving-dependency reason: Runtime imports from apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.mkdirSync` | 1 |
| filesystem | `fs.writeFileSync` | 1 |
| filesystem | `fs.renameSync` | 1 |

### `apps/server/src/application/composition/container.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |





### `apps/server/src/application/transport/ws-server.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 1 |

### `apps/server/src/features/agents/agent-storage-write-handlers.ts`

Serving-dependency reason: Runtime imports from apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/agents/approvals/approval-receipt-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |


### `apps/server/src/features/agents/background/background-command-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/agents/canonical/accepted-feature-write.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |


### `apps/server/src/features/agents/canonical/canonical-accepted-write.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/agents/canonical/canonical-agent-boundary.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/agents/canonical/canonical-agent-event-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/agents/canonical/canonical-agent-read-repository.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/agents/canonical/canonical-agent-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| helpers | `apps/server/src/runtime/persistence/sqlite/bounded-write-batches.ts#runBoundedWriteBatchesSync` | 1 |
| helpers | `apps/server/src/runtime/persistence/sqlite/bounded-write-batches.ts#runBoundedWriteBatches` | 2 |
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |


### `apps/server/src/features/agents/canonical/canonical-agent-writer-receipts.ts`

Serving-dependency reason: Runtime imports from apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts`

Serving-dependency reason: Runtime imports from apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 1 |
| sqliteImports | `bun:sqlite:value` | 1 |

### `apps/server/src/features/agents/canonical/canonical-codex-collaboration-coordinator.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/agents/canonical/canonical-codex-system-error-projection.ts`

Serving-dependency reason: Runtime imports from apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/agents/canonical/canonical-context-compaction-projection.ts`

Serving-dependency reason: Runtime imports from apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/agents/canonical/canonical-conversation-projection-reader.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/agents/canonical/canonical-execution-semantic-writer.ts`

Serving-dependency reason: Runtime imports from apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |


### `apps/server/src/features/agents/canonical/canonical-item-content-tail.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/agents/canonical/canonical-parent-turn-lifecycle.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/agents/canonical/canonical-parent-turn-write.ts`

Serving-dependency reason: Runtime imports from apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/agents/canonical/canonical-provider-projection.ts`

Serving-dependency reason: Runtime imports from apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/agents/canonical/canonical-runtime-write-handlers.ts`

Serving-dependency reason: Runtime imports from apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |



### `apps/server/src/features/agents/collaboration/subagent-roster-service.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/agents/commands/goal-command-write-operations.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/agents/conversation/migrations/conversation-conversion-write-handlers.ts`

Serving-dependency reason: Runtime imports from apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/agents/conversation/migrations/conversation-display-materialization-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/agents/conversation/migrations/legacy-conversation-migration-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/agents/conversation/narrative/narrative-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |


### `apps/server/src/features/agents/conversation/narrative/persistence/thought-segment-repo.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/agents/conversation/narrative/persistence/thought-segment-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/agents/conversation/persistence/message-repo.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/agents/conversation/persistence/message-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |


### `apps/server/src/features/agents/events/persistence/hook-execution-repo.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/agents/events/persistence/hook-execution-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/agents/execution/execution-file-evidence-coordinator.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/execution/execution.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| helpers | `apps/server/src/features/agents/turns/turn-file-tracker.ts#beginExecutionTurn` | 1 |

### `apps/server/src/features/agents/execution/execution-file-observation-handoff.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/execution/execution.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| helpers | `apps/server/src/features/agents/turns/turn-file-tracker.ts#captureToolUseObservation` | 1 |

### `apps/server/src/features/agents/execution/execution-worker-file-evidence.ts`

Serving-dependency reason: Runtime imports from apps/server/src/features/agents/execution/execution.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| helpers | `apps/server/src/features/agents/turns/turn-file-tracker.ts#beginTurnFromHandoff` | 1 |


### `apps/server/src/features/agents/execution/turn-file-evidence-ledger.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |



### `apps/server/src/features/agents/orchestration/persistence/task-repo.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/agents/orchestration/persistence/task-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |


### `apps/server/src/features/agents/planning/persistence/plan-comment-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/agents/planning/persistence/plan-implement-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/agents/planning/persistence/plan-question-answers-repo.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/agents/planning/persistence/plan-question-answers-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/agents/planning/persistence/plan-repo.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/agents/planning/persistence/plan-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/agents/planning/persistence/plan-write-availability.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |





### `apps/server/src/features/agents/recovery/planned-restart/planned-restart-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.readFileSync` | 1 |
| filesystem | `fs.unlinkSync` | 1 |
| filesystem | `fs.writeFileSync` | 1 |
| filesystem | `fs.renameSync` | 1 |
| process | `Atomics.wait` | 1 |


### `apps/server/src/features/agents/recovery/turn-resume-schedule-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |



### `apps/server/src/features/agents/skills/catalog/skill-watcher-service.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 2 |

### `apps/server/src/features/agents/steering/persistence/turn-steer-repo.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/agents/steering/persistence/turn-steer-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/agents/steering/persistence/turn-steer-write-operations.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |



### `apps/server/src/features/agents/tools/persistence/tool-call-record-repo.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/agents/tools/persistence/tool-call-record-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |




### `apps/server/src/features/agents/turns/parent-assistant-text-checkpoint-service.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/agents/turns/parent-assistant-text-checkpoint-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.mkdirSync` | 1 |
| filesystem | `fs.openSync` | 1 |
| filesystem | `fs.writeSync` | 1 |
| filesystem | `fs.fsyncSync` | 1 |
| filesystem | `fs.closeSync` | 1 |
| filesystem | `fs.existsSync` | 5 |
| filesystem | `fs.unlinkSync` | 3 |
| filesystem | `fs.readdirSync` | 2 |
| filesystem | `fs.statSync` | 1 |
| filesystem | `fs.readFileSync` | 1 |
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/agents/turns/parent-assistant-text-write-handlers.ts`

Serving-dependency reason: Runtime imports from apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/agents/turns/persistence/turn-diff-repo.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/agents/turns/persistence/turn-diff-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/agents/turns/persistence/turn-file-evidence-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/agents/turns/persistence/turn-revert-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/agents/turns/persistence/turn-revert-write-operations.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/agents/turns/persistence/turn-snapshot-repo.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/agents/turns/persistence/turn-snapshot-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |



### `apps/server/src/features/agents/turns/turn-admission-dispatch-coordinator.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 1 |
| filesystem | `fs.statSync` | 1 |

### `apps/server/src/features/agents/turns/turn-conversation-write-operations.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/agents/turns/turn-file-tracker.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/execution/execution.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.realpathSync.native` | 3 |
| filesystem | `fs.lstatSync` | 1 |
| filesystem | `fs.readFileSync` | 1 |
| helpers | `apps/server/src/features/agents/turns/turn-file-tracker.ts#synchronousObservations` | 1 |
| helpers | `apps/server/src/features/agents/turns/turn-file-tracker.ts#synchronousObservation` | 1 |

### `apps/server/src/features/attachments/storage/attachment-service.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 8 |
| filesystem | `fs.readdirSync` | 2 |
| filesystem | `fs.lstatSync` | 1 |
| filesystem | `fs.statSync` | 4 |
| filesystem | `fs.unlinkSync` | 1 |
| filesystem | `fs.mkdirSync` | 1 |
| filesystem | `fs.copyFileSync` | 1 |
| filesystem | `fs.rmSync` | 1 |

### `apps/server/src/features/handoff/persistence/handoff-storage.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 3 |

### `apps/server/src/features/projects/diffs/revert/turn-revert-context.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/projects/diffs/snapshots/snapshot-ref-pins.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/projects/diffs/snapshots/snapshot-store-identity.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts, apps/server/src/features/agents/execution/execution.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.realpathSync.native` | 1 |
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/projects/diffs/snapshots/turn-snapshot-range.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/projects/environment/persistence/project-action-run-repo.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/projects/environment/persistence/project-action-run-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/projects/environment/persistence/project-action-run-write-operations.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/projects/environment/persistence/workspace-environment-configuration-repo.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/projects/environment/persistence/workspace-environment-configuration-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/projects/environment/persistence/workspace-environment-configuration-write-operations.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |




### `apps/server/src/features/projects/environment/workspace-environment-automatic-repository.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/projects/environment/workspace-environment-automatic-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/projects/environment/workspace-environment-automatic-write-operations.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/projects/environment/workspace-environment-service.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/projects/files/file-service.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 3 |
| filesystem | `fs.statSync` | 2 |
| filesystem | `fs.readdirSync` | 1 |

### `apps/server/src/features/projects/files/workspace-file-access.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.realpathSync` | 2 |
| filesystem | `fs.statSync` | 1 |


### `apps/server/src/features/projects/git/commits/persistence/git-commit-request-repo.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/projects/git/commits/persistence/git-commit-request-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/projects/git/commits/persistence/git-commit-request-write-operations.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |



### `apps/server/src/features/projects/git/git-ref-targets.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.realpathSync.native` | 1 |


### `apps/server/src/features/projects/git/git-watcher-service.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 1 |

### `apps/server/src/features/projects/git/git-worktree-service.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 5 |
| filesystem | `fs.realpathSync.native` | 2 |

### `apps/server/src/features/projects/git/managed-worktree-paths.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.mkdirSync` | 1 |

### `apps/server/src/features/projects/git/pull-request-review-git-service.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 4 |
| filesystem | `fs.realpathSync` | 1 |
| filesystem | `fs.mkdirSync` | 1 |

### `apps/server/src/features/projects/git/review-comparison-errors.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 1 |


### `apps/server/src/features/projects/git/worktree-safety-service.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 1 |

### `apps/server/src/features/projects/icons/project-icon-service.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.statSync` | 1 |

### `apps/server/src/features/projects/lifecycle/filesystem-browser.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 1 |

### `apps/server/src/features/projects/lifecycle/project-lifecycle-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/projects/lifecycle/project-lifecycle-write-operations.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |



### `apps/server/src/features/projects/lifecycle/workspace-move-gate.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.realpathSync.native` | 1 |


### `apps/server/src/features/projects/lifecycle/workspace-service.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 1 |

### `apps/server/src/features/projects/persistence/workspace-move-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/projects/persistence/workspace-repo.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/projects/persistence/workspace-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/projects/persistence/worktree-repo.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/projects/persistence/worktree-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/projects/persistence/worktree-write-operations.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/projects/testing/owned-test-database.ts`

Serving-dependency reason: Unreachable from all six production entries; included by the production server source rule and counted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.mkdtempSync` | 1 |
| filesystem | `fs.rmSync` | 1 |
| sqliteImports | `bun:sqlite:type-only` | 1 |


### `apps/server/src/features/projects/worktrees/sandbox-worktree-cleanup-policy.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.lstatSync` | 1 |

### `apps/server/src/features/projects/worktrees/worktree-directory-remover.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 1 |
| process | `process.kill` | 1 |

### `apps/server/src/features/providers/adapters/copilot/copilot-cli-resolver.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 1 |
| filesystem | `fs.readFileSync` | 1 |







### `apps/server/src/features/providers/catalog/persistence/provider-catalog-snapshot-repo.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/providers/catalog/persistence/provider-catalog-snapshot-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/providers/catalog/persistence/provider-catalog-snapshot-write-operations.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |


### `apps/server/src/features/providers/composition/copilot-launch.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 1 |


### `apps/server/src/features/providers/configuration/config-service.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 5 |


### `apps/server/src/features/providers/models/persistence/model-cache-repo.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/providers/models/persistence/model-cache-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/providers/models/persistence/model-cache-write-operations.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/providers/status/model-sightings-repo.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/providers/status/model-sightings-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/providers/status/model-sightings-write-operations.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |




### `apps/server/src/features/pull-requests/drafts/pr-draft-service.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 1 |
| filesystem | `fs.statSync` | 1 |
| filesystem | `fs.readFileSync` | 1 |



### `apps/server/src/features/pull-requests/links/pull-request-link-funnel.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/pull-requests/links/pull-request-link-repair.ts`

Serving-dependency reason: Runtime imports from apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| process | `bun.spawnSync` | 1 |
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/pull-requests/reviews/persistence/pull-request-review-link-repo.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/pull-requests/reviews/persistence/pull-request-review-link-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/pull-requests/reviews/persistence/review-write-handlers.ts`

Serving-dependency reason: Runtime imports from apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |



### `apps/server/src/features/pull-requests/status/pull-request-wake-service.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/pull-requests/status/pull-request-wake-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/pull-requests/status/pull-request-watch-service.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/pull-requests/status/pull-request-watch-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |


### `apps/server/src/features/settings/settings-service.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.readFileSync` | 1 |
| filesystem | `fs.existsSync` | 5 |
| filesystem | `fs.copyFileSync` | 1 |
| filesystem | `fs.mkdirSync` | 1 |
| filesystem | `fs.writeFileSync` | 1 |
| filesystem | `fs.renameSync` | 1 |
| filesystem | `fs.unlinkSync` | 1 |


### `apps/server/src/features/terminal/backends/legacy/terminal-service.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 1 |
| filesystem | `fs.statSync` | 1 |

### `apps/server/src/features/terminal/cleanup/terminal-cleanup-ledger-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/terminal/cleanup/terminal-cleanup-ledger-write-operations.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/terminal/cleanup/terminal-cleanup-ledger.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/terminal/host/posix-process-scope.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/terminal/host/pty-host-entry.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| process | `process.kill` | 1 |

### `apps/server/src/features/terminal/host/pty-host-child.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| process | `process.kill` | 1 |

### `apps/server/src/features/terminal/host/pty-host-supervisor.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| process | `process.kill` | 1 |

### `apps/server/src/features/terminal/host/pty-pid-registry.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.readFileSync` | 1 |
| filesystem | `fs.unlinkSync` | 2 |
| filesystem | `fs.writeFileSync` | 1 |
| filesystem | `fs.renameSync` | 1 |

### `apps/server/src/features/terminal/io/terminal-io.worker.ts`

Serving-dependency reason: Runtime imports from apps/server/src/features/terminal/io/terminal-io.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| process | `process.kill` | 1 |

### `apps/server/src/features/terminal/io/worker-pty-host-child.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| process | `process.kill` | 1 |

### `apps/server/src/features/terminal/preferences/workspace-terminal-preferences-service.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/terminal/preferences/workspace-terminal-preferences-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/terminal/preferences/workspace-terminal-preferences-write-operations.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/terminal/profiles/terminal-profile-service.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.statSync` | 2 |

### `apps/server/src/features/terminal/sessions/terminal-scope.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 1 |
| filesystem | `fs.statSync` | 1 |

### `apps/server/src/features/thread-control/attention/plan-waiting-source.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/thread-control/attention/thread-attention-service.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/thread-control/authority/persistence/thread-control-approval-repo.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/thread-control/authority/persistence/thread-control-approval-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/thread-control/authority/persistence/thread-control-approval-write-handlers.ts`

Serving-dependency reason: Runtime imports from apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/thread-control/authority/persistence/thread-control-audit-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/thread-control/authority/persistence/thread-control-audit-write-handlers.ts`

Serving-dependency reason: Runtime imports from apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |





### `apps/server/src/features/thread-control/cleanup/persistence/cleanup-job-repo.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/thread-control/cleanup/persistence/cleanup-job-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/thread-control/cleanup/persistence/cleanup-job-write-handlers.ts`

Serving-dependency reason: Runtime imports from apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |


### `apps/server/src/features/thread-control/delegation/delegated-task-repo.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/thread-control/delegation/delegated-task-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/thread-control/delegation/delegated-task-write-operations.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/thread-control/external/external-thread-control-pairing-service.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/thread-control/external/external-thread-control-pairing-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/thread-control/external/external-thread-control-pairing-write-handlers.ts`

Serving-dependency reason: Runtime imports from apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |






### `apps/server/src/features/thread-control/persistence/thread-activity.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/thread-control/persistence/thread-provider-session-repo.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/thread-control/persistence/thread-provider-session-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/thread-control/persistence/thread-provider-session-write-operations.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/thread-control/persistence/thread-repo.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/thread-control/persistence/thread-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |

### `apps/server/src/features/thread-control/persistence/thread-write-handlers.ts`

Serving-dependency reason: Runtime imports from apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/thread-control/testing/thread-persistence-test-runtime.ts`

Serving-dependency reason: Unreachable from all six production entries; included by the production server source rule and counted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.mkdtempSync` | 1 |
| filesystem | `fs.rmSync` | 1 |
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/thread-startup/persistence/thread-startup-repo.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/features/thread-startup/persistence/thread-startup-store.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |
| sqliteImports | `drizzle-orm/bun-sqlite:value` | 1 |


### `apps/server/src/features/thread-startup/thread-startup-state-write-operations.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/runtime/diagnostics/reader/canonical-db.ts`

Serving-dependency reason: Unreachable from all six production entries; included by the production server source rule and counted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 1 |
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/runtime/diagnostics/reader/cli.ts`

Serving-dependency reason: Unreachable from all six production entries; included by the production server source rule and counted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 1 |

### `apps/server/src/runtime/diagnostics/reader/recordings.ts`

Serving-dependency reason: Unreachable from all six production entries; included by the production server source rule and counted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 2 |
| filesystem | `fs.readdirSync` | 1 |
| filesystem | `fs.statSync` | 1 |
| filesystem | `fs.readFileSync` | 1 |

### `apps/server/src/runtime/diagnostics/server-diagnostics.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.mkdirSync` | 1 |
| filesystem | `fs.appendFileSync` | 1 |
| helpers | `apps/server/src/runtime/diagnostics/server-diagnostics.ts#appendJsonlSync` | 3 |
| helpers | `apps/server/src/runtime/diagnostics/server-diagnostics.ts#appendDailyLogSync` | 2 |
| helpers | `apps/server/src/runtime/diagnostics/server-diagnostics.ts#recordFatalError` | 2 |
| helpers | `packages/shared/src/diagnostics/recorder.ts#flushSync` | 1 |


### `apps/server/src/runtime/memory/memory-pressure-service.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/runtime/persistence/sqlite/application-database-handlers.ts`

Serving-dependency reason: Runtime imports from apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/runtime/persistence/sqlite/bootstrap-drizzle.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.readFileSync` | 4 |
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/runtime/persistence/sqlite/bounded-write-batches.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts, apps/server/src/features/agents/execution/execution.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/runtime/persistence/sqlite/database.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 2 |
| filesystem | `fs.readdirSync` | 1 |
| filesystem | `fs.readFileSync` | 1 |
| filesystem | `fs.rmSync` | 1 |
| filesystem | `fs.mkdirSync` | 1 |
| process | `bun.sleepSync` | 1 |
| sqliteImports | `bun:sqlite:value` | 1 |

### `apps/server/src/runtime/persistence/sqlite/drizzle-changes.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/runtime/persistence/sqlite/ledger-guard.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 1 |
| sqliteImports | `bun:sqlite:value` | 1 |

### `apps/server/src/runtime/persistence/sqlite/migration-backup.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 6 |
| filesystem | `fs.readFileSync` | 1 |
| filesystem | `fs.readdirSync` | 1 |
| filesystem | `fs.statSync` | 3 |
| filesystem | `fs.statfsSync` | 1 |
| filesystem | `fs.rmSync` | 1 |
| filesystem | `fs.unlinkSync` | 2 |
| sqliteImports | `bun:sqlite:value` | 1 |

### `apps/server/src/runtime/persistence/sqlite/migration-catalogue-lint.ts`

Serving-dependency reason: Unreachable from all six production entries; included by the production server source rule and counted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.readFileSync` | 2 |
| filesystem | `fs.readdirSync` | 2 |
| filesystem | `fs.existsSync` | 2 |

### `apps/server/src/runtime/persistence/sqlite/migration-catalogue.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 3 |
| filesystem | `fs.readFileSync` | 4 |

### `apps/server/src/runtime/persistence/sqlite/migration-history-repair.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.readFileSync` | 3 |
| sqliteImports | `bun:sqlite:value` | 1 |

### `apps/server/src/runtime/persistence/sqlite/owned-database-command.ts`

Serving-dependency reason: Runtime imports from apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/runtime/persistence/sqlite/performance/sqlite-certification.ts`

Serving-dependency reason: Unreachable from all six production entries; included by the production server source rule and counted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.mkdirSync` | 5 |
| filesystem | `fs.readFileSync` | 3 |
| filesystem | `fs.cpSync` | 1 |
| filesystem | `fs.writeFileSync` | 4 |
| filesystem | `fs.statSync` | 1 |
| filesystem | `fs.readdirSync` | 1 |
| sqliteImports | `bun:sqlite:value` | 1 |

### `apps/server/src/runtime/persistence/sqlite/performance/sqlite-profile-write-operations.ts`

Serving-dependency reason: Runtime imports from apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/runtime/persistence/sqlite/performance/sqlite-profile.ts`

Serving-dependency reason: Unreachable from all six production entries; included by the production server source rule and counted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.statSync` | 1 |
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/runtime/persistence/sqlite/read-only-database.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:value` | 1 |

### `apps/server/src/runtime/persistence/sqlite/schema.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts, apps/server/src/features/agents/execution/execution.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `drizzle-orm/sqlite-core:value` | 1 |

### `apps/server/src/runtime/persistence/sqlite/sqlite-connection-policy.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/runtime/persistence/sqlite/sqlite-maintenance-write-operation.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/runtime/persistence/sqlite/testing/migrate-test-database.ts`

Serving-dependency reason: Unreachable from all six production entries; included by the production server source rule and counted.

| Family | Operation | Count |
|---|---|---:|
| sqliteImports | `bun:sqlite:type-only` | 1 |

### `apps/server/src/runtime/persistence/sqlite/testing/migrated-test-database.ts`

Serving-dependency reason: Unreachable from all six production entries; included by the production server source rule and counted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.writeFileSync` | 1 |
| sqliteImports | `bun:sqlite:type-only` | 1 |


### `apps/server/src/runtime/process/containment/process-kill.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/terminal/host/pty-host-entry.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| process | `process.kill` | 1 |

### `apps/server/src/runtime/process/orphan-cleanup.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.readFileSync` | 2 |
| filesystem | `fs.existsSync` | 1 |
| process | `child_process.execSync` | 3 |
| process | `process.kill` | 2 |

### `apps/server/src/runtime/process/process-start-worker-client.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/execution/execution.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| process | `process.kill` | 1 |

### `apps/server/src/runtime/reliability-harness/control.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.lstatSync` | 1 |
| filesystem | `fs.readFileSync` | 1 |
| helpers | `packages/shared/src/diagnostics/recorder.ts#flushSync` | 1 |

### `apps/server/src/runtime/startup/dev-agent-seed.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 1 |


### `apps/server/src/shared/filesystem/path-identity.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts, apps/server/src/features/agents/execution/execution.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.realpathSync.native` | 1 |

### `packages/providers/src/bounded-tool-output.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/execution/execution.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.writeFileSync` | 2 |
| filesystem | `fs.rmSync` | 3 |
| filesystem | `fs.mkdirSync` | 2 |
| filesystem | `fs.appendFileSync` | 1 |
| filesystem | `fs.existsSync` | 1 |
| filesystem | `fs.readdirSync` | 1 |
| filesystem | `fs.statSync` | 1 |




### `packages/providers/src/private/claude/claude-executable.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/execution/execution.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 2 |
| filesystem | `fs.statSync` | 1 |











### `packages/providers/src/private/codex/codex-version.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/execution/execution.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| process | `child_process.spawnSync` | 1 |


### `packages/providers/src/private/copilot/copilot-helpers.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/execution/execution.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.readFileSync` | 1 |
| filesystem | `fs.existsSync` | 1 |


### `packages/providers/src/private/cursor/acp/cursor-acp-client-bridge.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/execution/execution.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 1 |
| filesystem | `fs.readFileSync` | 1 |
| filesystem | `fs.mkdirSync` | 1 |
| filesystem | `fs.writeFileSync` | 1 |


### `packages/providers/src/private/cursor/instructions/cursor-acp-prompt.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/execution/execution.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.readFileSync` | 1 |

### `packages/providers/src/private/cursor/instructions/cursor-agent-guidance.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/execution/execution.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 1 |
| filesystem | `fs.readFileSync` | 1 |

### `packages/providers/src/private/cursor/instructions/cursor-prompt.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/execution/execution.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.existsSync` | 1 |
| filesystem | `fs.readFileSync` | 1 |





### `packages/providers/src/private/devin/devin-credentials.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/execution/execution.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.readFileSync` | 1 |

### `packages/providers/src/private/devin/devin-provider.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/execution/execution.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.readFileSync` | 1 |



### `packages/providers/src/private/session-runtime.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/execution/execution.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| process | `process.kill` | 1 |

### `packages/shared/src/diagnostics/internal/sink.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts, apps/server/src/features/agents/execution/execution.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.appendFileSync` | 1 |
| filesystem | `fs.mkdirSync` | 1 |
| filesystem | `fs.statSync` | 1 |
| filesystem | `fs.renameSync` | 1 |
| helpers | `packages/shared/src/diagnostics/internal/sink.ts#rewriteUnconfirmedSync` | 1 |
| helpers | `packages/shared/src/diagnostics/internal/sink.ts#writeQueuedSync` | 2 |
| helpers | `packages/shared/src/diagnostics/internal/sink.ts#markFailed` | 3 |
| helpers | `packages/shared/src/diagnostics/internal/sink.ts#appendLinesSync` | 3 |
| helpers | `packages/shared/src/diagnostics/internal/sink.ts#writeLastMarkersSync` | 1 |
| helpers | `packages/shared/src/diagnostics/internal/sink.ts#sizeOfSync` | 1 |
| helpers | `packages/shared/src/diagnostics/internal/sink.ts#rotateIfPresentSync` | 1 |

### `packages/shared/src/diagnostics/recorder.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts, apps/server/src/features/agents/execution/execution.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| helpers | `packages/shared/src/diagnostics/internal/sink.ts#flushSync` | 1 |
| helpers | `packages/shared/src/diagnostics/recorder.ts#flushSync` | 1 |

### `packages/shared/src/logging/index.ts`

Serving-dependency reason: Runtime imports from apps/server/src/index.ts, apps/server/src/features/terminal/host/pty-host-entry.ts, apps/server/src/features/agents/canonical/canonical-agent-writer.worker.ts, apps/server/src/features/agents/execution/execution.worker.ts. Retained and counted; no execution exemption subtracted.

| Family | Operation | Count |
|---|---|---:|
| filesystem | `fs.mkdirSync` | 1 |
| filesystem | `fs.appendFileSync` | 1 |
| filesystem | `fs.readdirSync` | 1 |
| filesystem | `fs.statSync` | 2 |
| filesystem | `fs.readFileSync` | 1 |
| helpers | `packages/shared/src/logging/index.ts#resolveLogDir` | 4 |

## Historical totals and remaining acceptance

Server 241 versus historical 148 (delta 93); combined primitives 280 versus 283 (delta -3); 79 positive primitive files versus historical 74. Invocation counting, native realpath, non-Sync calls, package reachability, conservative roots and source drift explain dimensions, not a numeric decomposition. G1 remains explicit; no further provenance search was performed. Historical 154 import-bearing lines are not comparable to 215 SQLite declaration/expression occurrences including type-only imports and never become allowances.

- **G1**: Historical provenance: #2899 identifies origin/main and 74 files, but gives neither the exact commit nor the original 148/283-call and 154-import query output. Exact added/removed/false-positive reconciliation is unproved; new totals are not allowances.
- **G2**: Every row now has a six-entry import-reachability context; eight proved orphan startup rows are retained. Mixed modules remain counted. Import reachability does not prove function-level timing; implementation symbols are not assigned people.
- **G3**: Indirect invocation completeness: callbacks, injected function fields, bind/call/apply, nonliteral computed members, reassigned aliases and interprocedural primitive forwarding are not a complete supported-binding proof. In particular orphan-cleanup execSyncFn/context.execSync forwarding is not an additional primitive count here. The future inspector must diagnose escapes rather than silently accept them.
- **G4**: Serving wrapper trace completeness: file import evidence and syntactic enclosing owners are provided, but not every helper or wrapper has a proved serving caller chain. Shared logging, diagnostics, checkpoint and provider lifecycle ownership remain counted.
- **G5**: Universe review: the compiler configuration excludes __tests__; production build configuration does not establish a blanket testing/, fixture-named module or performance/ exemption. Those server modules remain included. Nonliteral dynamic first-party module selection is not exhaustively audited.
- **G7**: Serving stall-warning writes share appendJsonlSync with fatal/exit writes. #2922 owns fatal/exit and #2921 owns sink failure markers; neither explicitly owns the serving stall-warning or shared-log read/directory conversion. Those serving paths remain an unassigned removal gap, not a #2922 completion claim.
- **G6**: Registry requires synchronous work on the invocation, including failure markers and transactions before an async yield. Injected interfaces and extracted/aliased method receivers still require complete symbol tracing. Imports do not prove SQL execution.
- **G8**: synchronous filesystem work inside dependencies (for example log rotation) is outside this inspector and not counted.
