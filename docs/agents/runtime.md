# Mcode agent runtime

Use the [runtime scripts](../../scripts/agent/) for command behavior and [state paths](../../scripts/state-paths.mjs) for artifact locations.

Run dependencies before setup. With the runtime stopped, `bun run agent:setup` creates an empty database, validates the fixture repository, and builds bundles. `bun run db:seed` makes the filtered history copy; reset it before screenshots or recordings because it contains real conversations.

Use `bun run --shell system agent:up` for detached startup, then `bun run agent:ready`. Select desktop or server mode when the task needs it. Use `bun run --shell system` so Windows preserves the startup contract. Stop before changing runtime modes or rebuilding bundled server and desktop code.

Start with `bun run --shell system agent:up --replay` to play committed provider recordings through the real adapters without launching a provider. Select a recording in the picker, or list and play recordings with `bun run agent:replay [recording-id]`. Local recordings live in `.dev/replays/recordings`; replay databases are isolated under `.dev/replays/run`.

Read the runtime contract from `.dev/ports.json` rather than recomputing ports. Treat seeded credentials and instance tokens as secrets; never print the whole contract.

Write runtime state only in this worktree. Mutate only the fixture project in product tests. Stop via `bun run --shell system agent:down`; kill only captured PIDs or port owners confirmed to belong to this worktree. Edit environment files only when the task requires it.

Renderer crash dumps may contain private conversation data. Inspect them locally and redact evidence before sharing. A Windows renderer exit code of -2147483645 can indicate a breakpoint trap rather than a JavaScript exception.
