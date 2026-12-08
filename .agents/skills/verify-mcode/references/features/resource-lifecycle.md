# Resource lifecycle proof

Hosts: api
Layer: integrated

Select the proof through [the feature map](README.md).

## Full shutdown proof

Use an owned server process and `.dev/fixture-repo`. Run `runtime health` before this API proof.

1. Start two Codex turns through `agent.createAndSend` with read-only wait prompts.
2. Require two active turns. Record the server PID and its descendant PIDs with their creation times.
3. Send an authenticated `POST /shutdown`. Require the `{"status":"shutting_down"}` response, server exit code zero, and no surviving owned process.
4. Restart the owned server. Require healthy startup, zero active turns, and both persisted threads in `thread.listAll`.
5. Delete only the proof threads through `thread.delete`, then stop the owned server.

Keep a redacted receipt with the request, response, process identities, exit code, and restart results, and inspect it before handoff. `packages/providers/src/__tests__/codex/codex-provider-lifecycle.test.ts` proves that interruption precedes process termination and that shutdown waits for exit. This proof does not cover the Electron Quit control. Memory-pressure integration and non-Codex teardown remain separate gaps; Codex success does not cover them.
