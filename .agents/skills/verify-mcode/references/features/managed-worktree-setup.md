# Managed worktree Setup proof

Hosts: api
Layer: app

Use [runtime worktree proof](../../scripts/runtime.mjs) for idempotent creation, Setup admission, cancellation, lost-response receipts, and owned cleanup. Inspect a completed receipt rather than treating a prepared harness as proof.

Read startup progress through `thread.startup.get` and Setup execution through `workspace.environment.action.list`, as the web client does. The proof retains the first message ID across the lost-response retry, checks one saved prompt with the agent step pending, and verifies that cancellation stops the Setup process before any agent runtime starts.

Use the [feature map](README.md) to select the proof and [CLI help](../../scripts/verify-mcode.mjs) for commands and flags.
