---
name: verify-mcode-api
description: Prove Mcode server behavior through its public WebSocket RPC and the verify-mcode runtime commands, without a UI. Use when bun run check:changed names verify-mcode-api, for a change in apps/server or the shared packages, or to check what a UI action stored.
---

# Verify Mcode API

Route the branch with `bun run check:changed --since main`. It includes committed changes from the merge base with main plus local edits; use its `Verify with:` line even on a clean checkout.

The server owns threads, provider sessions, turns, and persistence. Clients reach it only through the public RPC socket, so an API proof drives that socket the way the web and desktop apps do. It proves server behavior only: a rendered result needs [verify-mcode-web](../verify-mcode-web/SKILL.md) or [verify-mcode-desktop](../verify-mcode-desktop/SKILL.md).

## Launch

1. Run `bun run --shell system agent:up`, then `bun run agent:ready`. Use `--server` instead when no UI check follows in this run.
2. A desktop-mode runtime works too: Electron's server publishes its port to `.dev/ports.json`.
3. A runtime live proof needs this repository registered as an Mcode Workspace, the provider CLI logged in, and a real provider and model. See the [shared prerequisites](../verify-mcode/references/features/README.md#shared-prerequisites).

## Doctor

Run `bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs runtime health`. It validates `.dev/ports.json` and calls `GET /health`; it never starts a runtime. Run `runtime inspect` next when a later step looks wrong.

## Drive

Run `bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs --help` for the areas, then `<area> <command> --help` for flags and proof limits. The commands that need no UI:

- `runtime check`: focused AgentService, provider-event, and turn-runtime checks. Add `--phase <runtime|provider|acp|contract|ui>` to select areas.
- `runtime live --provider <id> --model <id> --scenario <completion|stop|subagent|opencode-resume|opencode-attach|devin-permission> --confirm-provider-call`: a real provider turn through the public API, with a receipt.
- `runtime worktree-setup --confirm-cleanup`: managed-worktree creation, Setup admission, and cancellation.
- `runtime console-audit --tree all`: snapshot visible Windows console windows attributed to the recorded runtime trees. Run `--watch <seconds>` alongside an owned action and retain its start and finish times. PID files are sampled once, so pass Doctor and start a fresh audit after restart. Inspect `trees`, `missingPidFiles`, `findings`, and `consoleWindowSightings`; uncorrelated session-wide sightings remain coverage gaps. See [Windows console hygiene](../verify-mcode/references/features/windows-console-hygiene.md).
- `runtime cleanup`: reports retained receipts, timelines, and check logs without deleting them. Live proofs clean their owned resources before returning; use `runtime worktree-setup-cleanup --confirm-cleanup` to recover an interrupted Setup proof.

For a check no command covers, open the socket in a Node or Bun script:

```js
import { openRuntimeVerificationSocket } from "./.agents/skills/verify-mcode/scripts/runtime.mjs";
const socket = await openRuntimeVerificationSocket(process.cwd());
const workspaces = await socket.rpc("workspace.list", {});
```

[shared-runtime-proof.mjs](../verify-mcode/scripts/shared-runtime-proof.mjs) shows a full example: it finds the `.dev/fixture-repo` workspace and calls `thread.create`. Other RPCs used by the verifiers include `thread.listAll`, `thread.delete`, `agent.createAndSend`, `conversation.page`, and `message.list`.

Features: read the [feature index](../verify-mcode/references/features/README.md) and take the rows whose Hosts is `api` and Layer is `app`. Server checks for other rows also use this socket; assertions across processes belong to [verify-mcode](../verify-mcode/SKILL.md), including rows whose Hosts is `api` and Layer is `integrated`.

## Evidence

- Keep the command's receipt. Runtime evidence is under `.dev/verification/agent-runtime`; thread-lifecycle evidence is under `.dev/verification/thread-lifecycle`.
- Assert the durable result, not only the response: read the thread, message, or turn state back after the call.
- Read only redacted receipts and diagnostics. Never print `.dev/ports.json` or tokens.
- Record an unavailable provider account or model as a coverage gap, not a pass.

## Cleanup

- Run the area's `cleanup` command after you inspect its evidence. It removes only data its verifier created.
- Delete threads a hand-written script created by exact id through `thread.delete`.
- Close the socket. Stop the runtime only if this run started it: `bun run --shell system agent:down`.

## Helpers

- [verify-mcode.mjs](../verify-mcode/scripts/verify-mcode.mjs): the area CLI.
- [runtime.mjs](../verify-mcode/scripts/runtime.mjs): `openRuntimeVerificationSocket`, `openVerificationSocketUrl`.
