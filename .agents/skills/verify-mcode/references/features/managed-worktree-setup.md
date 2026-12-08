# Managed worktree Setup proof

Hosts: api
Layer: app

Use [runtime worktree proof](../../scripts/runtime.mjs) for idempotent creation, Setup admission, cancellation, lost-response receipts, and owned cleanup. Inspect a completed receipt rather than treating a prepared harness as proof.

Use the [feature map](README.md) to select the proof and [CLI help](../../scripts/verify-mcode.mjs) for commands and flags.
