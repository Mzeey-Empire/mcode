---
name: verify-mcode
description: Prove an integrated Mcode journey that crosses processes, such as provider event to server to stored data to client reload, web and Electron on one server, or restart and reconnect. Use when bun run check:changed names verify-mcode, or for a feature map row whose Layer is integrated.
---

# Verify Mcode (integrated)

Route the branch with `bun run check:changed --since main`. It includes committed changes from the merge base with main plus local edits; use its `Verify with:` line even on a clean checkout.

Each app has its own skill: [verify-mcode-api](../verify-mcode-api/SKILL.md), [verify-mcode-web](../verify-mcode-web/SKILL.md), and [verify-mcode-desktop](../verify-mcode-desktop/SKILL.md). Run those first for app-level proof. This skill owns only journeys whose proof asserts across more than one process. A green app proof does not stand in for a journey, and a journey does not stand in for the app proofs.

1. Read the [feature index](references/features/README.md). Route affected `app` rows through the per-app skill named by `Hosts`: `api`, `web`, `desktop`, or both web and desktop for `both`. Take the affected `integrated` rows here, then read each feature file. If an affected integrated journey has no row, add its row with `Hosts` and `Layer: integrated`, document its proof in the feature file, and run it. Treat the missing row as a coverage gap until that journey is documented and proved, never as a pass. Read [multi-surface journeys](references/features/multi-surface-journeys.md) for a workflow that crosses product surfaces.
2. Launch one managed runtime in desktop mode, run the base check, then the journeys below. Provider completeness attaches to that runtime and verifies the Electron and RPC server endpoints before creating fixtures.
3. Capture the evidence each feature file names on every surface it crosses.
4. Run the documented cleanup after you inspect the evidence. Report skipped providers, unavailable models, failed proofs, and coverage gaps.
5. Update the feature map and harness only for stale instructions, harness defects, or verifier-contract mismatches. Report application and environment failures separately. Run the affected proof again after each verifier update.

## Launch

Run `bun run --shell system agent:up --desktop`, then `bun run agent:ready`. Desktop mode runs one server that Electron, the web client, and the API socket all share, so one journey can cross all three. A web-mode runtime cannot host Electron. Follow [runtime operations](../../../docs/agents/runtime.md) when startup fails.

Check automation dependencies before launch. Install Playwright only through `bun scripts/agent/drive/ensure-playwright.mjs`, after approval. Record a missing dependency as an environment blocker, not a failed application test.

## Doctor

1. `bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs runtime health`.
2. `bun .agents/skills/verify-mcode/scripts/shared-runtime-proof.mjs` is the base check. It creates a fixture thread through the API, finds it in web and Electron, captures both under `.dev/verification/shared-runtime`, and deletes the thread. A failure here means no journey result is trustworthy.

## Drive

Drive each surface as its app skill describes: `openSession({ host: "web" })`, `openSession({ host: "electron" })`, and `openRuntimeVerificationSocket`. For durable behavior, reload the same conversation and inspect the stored result.

Run `bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs --help` for areas and flags. Choose the proof from the feature map.

For live progress independent of saving, run `bun .agents/skills/verify-mcode/scripts/live-durability.mjs check`, then import that module into the Electron session. Follow the held-save, Stop, permanent-rejection and Retry, and reload recipes in [provider events and durability](references/features/provider-events-and-durability.md#live-progress-and-saving). Its offline check does not prove the UI. The coordinator owns app lifecycle; each proof cleans its exact fixture threads and faults and restores captured settings.

## Evidence

- Report each surface's proof and the focused tests separately. A missing feature-specific proof command is a coverage gap, not proof that a surface cannot be tested.
- Runtime evidence is under `.dev/verification/agent-runtime`. Thread-lifecycle evidence is under `.dev/verification/thread-lifecycle`. Shared-runtime and selected-text-comments evidence is under `.dev/verification`.
- UI captures follow the app skill that check:changed names. Anything that moves needs a video plus an end-state still; screenshots prove what one frame shows.
- Do not print `.dev/ports.json`. Read only redacted receipts and diagnostics.

## Cleanup

Cleanup removes only data that its verifier created. It does not stop a runtime, reset a database, or remove the fixture project. Stop the runtime only if this run started it: `bun run --shell system agent:down`. Evidence under `.dev/verification` stays.

Live proofs clean their owned resources before returning. `runtime cleanup` reports the retained receipts, timelines, and check logs; it preserves those files, including evidence from failed drives.

## Helpers

- [shared-runtime-proof.mjs](scripts/shared-runtime-proof.mjs): the base check.
- [verify-mcode.mjs](scripts/verify-mcode.mjs): the area CLI.
- [live-durability.mjs](scripts/live-durability.mjs): saving and Stop journeys.
- [session.mjs](../../../scripts/agent/drive/session.mjs): web and Electron clients on one runtime.
