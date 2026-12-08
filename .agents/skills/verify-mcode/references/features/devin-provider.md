# Devin proof boundary

Hosts: api
Layer: app

Windows provides no OS sandbox for Devin; Full maps to unsandboxed Bypass. Treat that as a permission boundary when choosing a proof.

Use the [Devin adapter](../../../../..//packages/providers/src/private/devin/devin-provider.ts) for authentication, model, and mode behavior.

Use the [feature map](README.md) to select the proof and [CLI help](../../scripts/verify-mcode.mjs) for commands and flags.
