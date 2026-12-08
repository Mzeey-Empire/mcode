---
name: verify-mcode
description: Prove an Mcode feature end to end with its recorded proof harness, across the desktop app and the public server API. Use to prove a feature listed in the feature map, a provider event change, a subagent flow, or a managed-worktree workflow.
---

# Verify Mcode

Use this skill for requested live proof and for changes that cross an Electron UI, persistence, provider adapter, or managed-worktree boundary. Select focused checks with [the repository verification rules](../../../AGENTS.md#verifying); do not use a verifier area check as a repository-wide gate.

1. Read `references/features/README.md`. Read each affected feature file. Read `multi-surface-journeys.md` when a workflow crosses product surfaces.
2. Select the proof surface below. Run the health command for each area that needs live proof before proof collection.
3. Run the area `check` command. Drive the documented public UI, API, or CLI path. Capture the required visual and non-visual evidence.
4. Run the documented cleanup command after you finish with harness evidence. Report skipped providers, unavailable models, failed proofs, and coverage gaps.
5. Update this feature map and harness only for stale instructions, harness defects, or verifier-contract mismatches. Report application and environment failures separately. Run the affected proof again after each verifier update.

## Select the proof surface

For Mcode UI changes or a request to show how a feature renders, use the
[Electron live-testing skill](../electorn-live-testing/SKILL.md). It controls an
owned desktop process. Mcode's Preview controls embedded web pages, not the
desktop app's chat and Composer. A public server RPC proves server behavior only.

Run `runtime health` first. If the worktree runtime is missing or stale, follow
`docs/agents/runtime.md` to build and start it, then repeat health. Read the
runtime URL from `.dev/ports.json` without printing credentials. Do not ask the
user for a URL that the worktree runtime supplies.

Check desktop automation dependencies before launch. Use an existing Playwright
installation; request approval before installing a missing tool. Record a
missing dependency as an environment blocker, not a failed application test.

Capture the trigger, an Electron UI assertion, and a screenshot. For durable
behavior, reload the same desktop conversation and inspect the persisted result.
Report desktop proof, server proof, and focused tests separately. A missing
feature-specific proof command is a coverage gap, not proof that the desktop
cannot be tested.

PRs with UI changes need before and after evidence — screenshots, or a short
video when the change is a transition or flow. The Electron live-testing skill
captures both for the PR body.

## Commands

Run `node .agents/skills/verify-mcode/scripts/verify-mcode.mjs --help` for commands and flags. Choose the proof from the feature map.

For live progress independent of saving, run `bun .agents/skills/verify-mcode/scripts/live-durability.mjs check`, then import that module in the existing owned Playwright session. Follow the held-save, Stop, permanent-rejection/Retry, and reload recipes in [provider events and durability](references/features/provider-events-and-durability.md#live-progress-and-saving). The module validates the explicit runtime/database identity and emits native ACP Devin or Codex fixture traffic. Its offline check does not prove the UI. The coordinator owns app lifecycle; each proof cleans its exact fixture threads/faults and restores captured settings.

## Evidence and cleanup

Runtime evidence is under `.dev/verification/agent-runtime`. Thread-lifecycle evidence is under `.dev/verification/thread-lifecycle`. Selected-text-comments evidence is under `.dev/verification`.

Do not print `.dev/ports.json`. Read only redacted receipts and diagnostics. Cleanup removes only data that its verifier created. It does not stop a runtime, reset a database, or remove the fixture project.
