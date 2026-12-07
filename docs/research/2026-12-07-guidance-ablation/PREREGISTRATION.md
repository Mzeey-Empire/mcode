# Guidance ablation: pre-registration

Written and committed before any replicate runs. Nothing here changes after the first run starts.

## Question

Does agent-facing text beyond the root `AGENTS.md` make a coding agent produce better changes in this repository?

## Conditions

Snapshots are nested (C is a subset of B, which is a subset of A) and differ only in Markdown and skill metadata files. Root `AGENTS.md` and `CLAUDE.md` are identical in all three.

| Condition | Text present |
|---|---|
| A | Everything in the post-prune tree. |
| B | A minus skills (`.agents/skills/**` text, `.claude/skills/**`) and `docs/agents/**`. Skill scripts stay. |
| C | B minus `CONTEXT.md`, `ARCHITECTURE.md`, `PRODUCT.md`, `DESIGN.md` and all of `docs/**`. Keeps `README.md`, `CHANGELOG.md`, code-adjacent Markdown under `apps/` and `packages/`, and `.github/`. |

## Tasks

Each task is a real merged change, reverted on the snapshot base. The revert touches no Markdown.

- W (web, settings UI): the crash dumps switch from commit 95ce26732. Probes: 15 tests whose names match /crash/i.
- S (server and contracts): typed git push failure from commit 64f22de35. Probes: 14 tests prefixed "probe:".

Probes pass 15/15 and 14/14 on the reference implementation.

## Replicates

3 per task and condition, 18 in total. Each replicate is a fresh `git init` repository with one neutral "Initial commit", so no history, branch name or SHA leaks the original change. Runner: Claude Code headless, claude-sonnet-5-5 at high effort, project settings only, no MCP servers, no user memory or skills, no web or gh, budget 25 USD, timeout 75 minutes. Run order is randomized within waves of six.

## Score (0 to 20 per replicate)

- 10 x probe pass rate.
- 2 if every touched workspace typechecks, else 0.
- 2 if oxlint passes on every changed code file, else 0.
- 0 to 6 from a blinded judge (gpt-6.2-astra, high effort, read-only): correctness, conventions, tests, each 0 to 2.

The judge sees the task prompt, the diff with Markdown excluded, the automated results and the checked-out tree. It never sees the condition, run id, transcript, branch, SHA or notes.

## Prune rule

Compute the median score per condition over all six replicates (both tasks). Per-task medians are reported but do not decide.

1. A versus B tests the skill and runbook set (A minus B). Keep the set only if median(A) is at least median(B) + 2.0.
2. B versus C tests the domain docs set (B minus C). Keep the set only if median(B) is at least median(C) + 2.0.

A set that fails is deleted, limited to its in-scope files:

- A minus B in scope: `.agents/skills/electorn-live-testing`, `.agents/skills/verify-mcode` (and their `.claude/skills` stubs), `docs/agents/runtime.md`, `docs/agents/domain.md`, plus any other file in the set that a replicate opened.
- B minus C in scope: `CONTEXT.md`, `ARCHITECTURE.md`, `PRODUCT.md`, `DESIGN.md`, `docs/README.md`, `docs/internals/testing/writing-tests.md`, `docs/internals/renderer/ui-components.md`, `docs/internals/projects/pull-request-mutations.md`, plus any other file in the set that a replicate opened.

Files outside scope are reported as untested and kept. "Hurt" means the larger condition's median is 2.0 or more below the smaller's; it is reported and the set is deleted as above. DESIGN.md is in scope, but its owner signs off any deletion because it is frozen.

## Leak audit

For every replicate, the transcript audit lists Markdown files opened (Read tool or shell reads), skill invocations, absolute paths outside the replicate, git history commands, and network use. A replicate that reads outside its repository or uses the network is excluded and rerun once.

## Recurring failures

A failure mode seen in at least 3 of 18 replicates becomes a lint or test, not new prose.
