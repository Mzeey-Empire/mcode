# Codex narrative constraints

Codex work should remain visible as an ordered trail, with reasoning separate from narration and the final reply. Child work belongs under the correct sub-agent; differences in provider protocols must not fork core orchestration.

Closing an assistant item does not end the turn. Stop and running indicators follow the owning execution's terminal state even when the final text already looks complete.

Protocol ordering can make nesting unknowable. Without child identity, omit guessed nesting when multiple parent collabs are open. A provisional spawn is not a finished child; wait for native child completion or wait-state evidence. Missing reasoning traffic is a coverage limitation, not a reason to invent text.

A delayed Stop failure must not restore a completed or superseded execution's running state. Prove narrative persistence after reload without duplicating final text as reasoning.

See [the mapper](../../../packages/providers/src/private/codex/) for native event translation and [the shared narrative traps](../conversation/narrative-pipeline.md) for renderer nesting. Historical evidence is in [the trace record](../../research/codex-app-server-trace.md).
