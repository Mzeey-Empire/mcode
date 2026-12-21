# ACP narrative proof

Hosts: both
Layer: integrated

Observe tool invocation order while calls are still running, merged input before completion, final text, nested sub-agent resolution, and the same order after reload. Completion order must not replace invocation order.

Restore the prior provider CLI path before cleaning the fixture. See [the fixture](../../scripts/acp-narrative.mjs) for emitted traffic and setup.

Run `bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs desktop acp-narrative setup`, temporarily set the Devin CLI path to the returned wrapper and enable Devin, then send a prompt containing `subagent` with model `fixture-model` in the fixture workspace. This uses the checked-in fixture without a provider account or model call. The variant emits two nested child tools and resolves them when the child agent completes. Restore the captured CLI path and enabled setting before `desktop acp-narrative cleanup --confirm-cleanup`.

Use the [feature map](README.md) to select the proof and [CLI help](../../scripts/verify-mcode.mjs) for commands and flags.
