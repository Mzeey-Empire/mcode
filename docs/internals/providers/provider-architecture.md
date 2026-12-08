# Provider boundaries

Use the shared session runtime and protocol adapter for persistent sessions rather than hand-rolling a session map or eviction timer. Provider adapters own protocol differences; AgentService imports no concrete provider or adapter implementation.

Cancel through protocol interruption, not an AbortSignal passed to spawn. On Windows kill captured process trees through execFile rather than a shell. See [provider implementations](../../../packages/providers/src/private/).

Shutdown never writes turn outcomes. Recovery settles an unprovable running execution as interrupted on the next startup. Codex never infers completion from silence, and no adapter silently discards output to make room.

When an approval scope description is too long, omit that scope choice without removing the deny choice. See [provider conformance](../../../packages/providers/src/conformance/) for required lifecycle behavior.
