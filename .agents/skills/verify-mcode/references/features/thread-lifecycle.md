# Thread lifecycle proof

Hosts: api
Layer: integrated

Codex Stop preserves the app-server for reuse. Prove reuse with the same native PID rather than the SDK session identifier.

Narrative remains inline; Browse, Summary, Previous, and Next are not narrative navigation controls. A provider that finishes before Stop arrives supplies failed Stop evidence, even if its final state looks healthy.

See [runtime proof](../../scripts/runtime.mjs).

Use the [feature map](README.md) to select the proof and [CLI help](../../scripts/verify-mcode.mjs) for commands and flags.
