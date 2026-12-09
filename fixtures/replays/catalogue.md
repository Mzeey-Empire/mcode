| File | Version | Synthetic title | Provider / model | Threads | Events | Delegated tasks | Coverage |
| --- | --- | --- | --- | --- | --- | --- | --- |
| codex-luna-repo-scan.json | 1 | Parallel repository inspection | Codex / allowlisted | 4 | 1,327 | 3 | Parallel tool calls, failed command, three overlapping delegated threads, saved interrupted children and paused root |

Absolute timestamps are shifted together to a synthetic epoch. Delegated task creation and state changes use offsets from the same event origin. Equal timestamps use fixture-local thread order, then execution and accepted sequence. The snapshot does not contain the original order between independent streams at the same time. Provider identities are replaced. Delegation providers, models and reasoning use allowlisted literals. Prose and command arguments use deterministic readable filler; paths are synthetic relative paths. Saved thread statuses are retained separately from canonical turn endings; no completion is fabricated.

## Add a recording

When a UI check needs a new recorded thread family:

1. Run `bun run replay:capture <snapshot.sqlite> <threadId> <name>` to capture into the git-ignored `.dev/replay-raw/<name>.json`.
2. Run `bun run replay:obfuscate .dev/replay-raw/<name>.json <name>` to write `fixtures/replays/<name>.json`. Obfuscation fails closed when its scan rejects the output.
3. Review the obfuscated output for private data and useful coverage. Keep raw captures in `.dev/replay-raw/`.
4. Add a row to the table above, then commit the reviewed fixture and catalogue.

Use `bun run agent:replay list` to find the committed recording in the running dev app.
