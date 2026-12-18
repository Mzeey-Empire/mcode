# Scripted provider recordings

These four recordings came from scripted prompts in the throwaway fixture repository.
They preserve real provider prose, model identity, usage and cost. Stderr is removed.
Replay substitutes the process only: the provider adapter, orchestration and canonical writer run normally.

| Recording | Scenario |
| --- | --- |
| 8ce40024 | Claude text turn |
| 7b26b391 | Claude Write/Read and approval |
| 78c32fe8 | Claude MCP child, background work and continuation |
| 9e23047c | Codex command and approval |

The prompts, models and permission settings live in `scenarios.json`. The child
prompt explicitly requests `Bash` with `run_in_background:true`, then `CHILD DONE`
only after completion wakes it. This preserves both child turns as well as the
parent's background work and continuation.

To author a fixture, stop the local app and use new output paths:

```sh
bun run agent:setup
bun scripts/provider-recording-fixtures.ts record claude-child .dev/capture-child
bun scripts/provider-recording-fixtures.ts sanitize .dev/capture-child/recording.mcrec.jsonl OUTPUT.mcrec.jsonl
bun scripts/provider-recording-fixtures.ts expect .dev/capture-child/live-rows.json OUTPUT.expected.json
bun scripts/provider-recording-fixtures.ts check fixtures/provider-recordings
bun run test:files apps/server/src/features/replay/__tests__/recording-fixtures.test.ts
```

Recording spends provider tokens once. It refuses stale bundles and uses disposable
auth-only profiles without personal settings, hooks, skills or MCP servers. Profiles
are deleted on exit. The disposable runtime database is reset before launch so
sessions from earlier captures cannot resume into the new recording. Reuse the
capture for all subsequent sanitization and replay.
Approval scenarios remove their previous output file before launch: Claude refuses
an unread existing Write target before asking permission. The recorder requires
both a native approval request and an acknowledged recorded decision.
The `expect` command projects canonical rows from that live run, independently of
playback. Keep each wire file and expected file under the same recording id.

Review the complete sanitized diff before committing. The checker rejects unknown
wire metadata, private tool metadata, paths, network endpoints, credentials and
stderr, including nested JSON and reassembled stream fragments. Project and other
absolute-path placeholders are remapped on playback; user and host placeholders
remain literal in prose. The picker prefers these
fixtures over a local recording with the same id.

The expected JSON files project the earlier live comparisons onto visible rows,
tool summaries and turn accounting. They are independent of the adapter mapping.
Tests replay at zero delay with the real protocol and canonical-write gates.
