| File | Version | Synthetic title | Provider / model | Threads | Events | Delegated tasks | Coverage |
| --- | --- | --- | --- | --- | --- | --- | --- |
| codex-luna-repo-scan.json | 1 | Parallel repository inspection | Codex / allowlisted | 4 | 1,327 | 3 | Parallel tool calls, failed command, three overlapping delegated threads, saved interrupted children and paused root |

Absolute timestamps are shifted together to a synthetic epoch. Delegated task creation and state changes use offsets from the same event origin. Equal timestamps use fixture-local thread order, then execution and accepted sequence. The snapshot does not contain the original order between independent streams at the same time. Provider identities are replaced. Delegation providers, models and reasoning use allowlisted literals. Prose and command arguments use deterministic readable filler; paths are synthetic relative paths. Saved thread statuses are retained separately from canonical turn endings; no completion is fabricated.

Regenerate from the repository root with `bun run replay:capture <snapshot.sqlite> <root-thread-id> codex-luna-repo-scan`, then `bun run replay:obfuscate .dev/replay-raw/codex-luna-repo-scan.json codex-luna-repo-scan`. Raw captures and the local obfuscation key remain under `.dev/replay-raw/`.
