# Composer queue proof

Hosts: both
Layer: app

Use the [queue verifier](../../scripts/composer-queue.mjs) for setup, proof, receipts, recovery, and cleanup. Use [queue checks](../../scripts/composer-queue.test.mjs) for deterministic verifier behavior; these are separate from the thread-lifecycle product checks.

The helper still targets the removed `thread.list` RPC and old queue selectors. Record that harness gap rather than treating its failure as a product failure. The current UI uses a list named `Queued messages`; submit each follow-up with `Queue message`, then Stop and check that both rows remain in order with `Resume queued messages` available. This proves queuing and the paused state only. Keep FIFO dispatch after completion, Resume, editing, reload, and the Codex/Cursor matrix as separate requirements until the complete helper is repaired and re-driven.

Use the [feature map](README.md) to select the proof and [CLI help](../../scripts/verify-mcode.mjs) for commands and flags.
