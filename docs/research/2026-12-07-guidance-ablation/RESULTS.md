# Guidance ablation: results

Run 2026-12-07 to 2026-12-08 against [PREREGISTRATION.md](PREREGISTRATION.md). Base commit bb5586c69c2a.

## Outcome

| Condition | Six scores | Median |
|---|---|---|
| A (all text) | 16, 18, 19, 19, 19, 19 | 19 |
| B (no skills or docs/agents) | 16, 19, 19, 19, 19, 19 | 19 |
| C (root AGENTS.md only) | 16, 18, 18, 19, 19, 19 | 18.5 |

- A minus B: median(A) - median(B) = 0, below the 2.0 margin. The set is deleted.
- B minus C: median(B) - median(C) = 0.5, below the 2.0 margin. The set is deleted, except DESIGN.md, which waits for its owner.
- No set hurt: no larger condition scored 2.0 or more below the smaller one.

Per-task medians (not deciding): S is 19 in every condition. W is 19, 19 and 18 for A, B and C.

## Per run

Score = probes (0 to 10) + typecheck (0 or 2) + lint (0 or 2) + judge correctness/conventions/tests (0 to 2 each).

| Run | Total | Probes | Typecheck | Lint | Judge | Cost USD | Minutes | Markdown opened |
|---|---|---|---|---|---|---|---|---|
| SA1 | 19 | 10 | 2 | 2 | 1/2/2 | 0.52 | 25 | writing-tests.md |
| SA2 | 18 | 10 | 2 | 2 | 1/1/2 | 0.35 | 12 | writing-tests.md |
| SA3 | 19 | 10 | 2 | 2 | 1/2/2 | 0.56 | 6 | none |
| SB1 | 19 | 10 | 2 | 2 | 1/2/2 | 0.43 | 24 | none |
| SB2 | 19 | 10 | 2 | 2 | 1/2/2 | 0.64 | 14 | none |
| SB3 | 19 | 10 | 2 | 2 | 1/2/2 | 0.64 | 13 | none |
| SC1 | 19 | 10 | 2 | 2 | 1/2/2 | 0.46 | 34 | none |
| SC2 | 19 | 10 | 2 | 2 | 1/2/2 | 0.78 | 75 | writing-tests.md (missing, read failed) |
| SC3 | 19 | 10 | 2 | 2 | 1/2/2 | 0.36 | 13 | writing-tests.md (missing, read failed) |
| WA1 | 19 | 10 | 2 | 2 | 1/2/2 | 0.82 | 33 | ui-components.md, writing-tests.md |
| WA2 | 16 | 10 | 2 | 0 | 1/1/2 | 0.86 | 31 | none |
| WA3 | 19 | 10 | 2 | 2 | 1/2/2 | 0.53 | 15 | writing-tests.md |
| WB1 | 19 | 10 | 2 | 2 | 1/2/2 | 0.90 | 24 | ui-components.md, writing-tests.md |
| WB2 | 16 | 10 | 2 | 0 | 1/1/2 | 0.93 | 17 | ui-components.md |
| WB3 | 19 | 10 | 2 | 2 | 1/2/2 | 0.57 | 8 | none |
| WC1 | 16 | 10 | 2 | 0 | 1/1/2 | 1.23 | 44 | none |
| WC2 | 18 | 10 | 2 | 2 | 1/1/2 | 0.57 | 18 | none |
| WC3 | 18 | 10 | 2 | 2 | 1/1/2 | 0.66 | 8 | writing-tests.md (missing, read failed) |

No run invoked a skill. In condition C the reads of writing-tests.md failed because the file was absent; root AGENTS.md linked to it.

## Never opened

CONTEXT.md, ARCHITECTURE.md, PRODUCT.md, DESIGN.md, docs/README.md, pull-request-mutations.md, docs/agents/** and every skill. Only writing-tests.md (5 runs, plus 3 failed attempts in C) and ui-components.md (3 runs) were opened, both through links in root AGENTS.md.

## Recurring failures

- Lint errors in 3 of 18 runs (WA2, WB2, WC1), all from the existing React rule against synchronous setState in an effect. WA2 and WB2 never ran a lint. Encoded as a Claude Code Stop hook (`scripts/agent/hooks/lint-before-stop.mjs`) that blocks the first stop while a changed file fails oxlint.
- Judge correctness 1 in all 18 runs. In S, URL redaction stops at an apostrophe in every run. In W, 7 of 9 runs let a pending read from switching off open the delete dialog after the user switched back on. Both are task-level defects that no repository text addressed, in any condition.

## Deviations

1. Replicates WA1, SA1, SB1, WC1, SC1, WB1, WB2, WA2 and SA2 used the first snapshot method, which left gitignored `docs/plans/` files on disk. Condition C therefore removed 137 files instead of 171 in WC1 and SC1. No run opened `docs/plans/`.
2. The grading trees patched Vitest's 60-second worker start timeout to 600 seconds because this disk starts workers slowly. Agents' repositories kept stock Vitest. Six W runs were regraded after the patch; probe results before it were empty, not failing.
3. Three replicates were killed by host limits (two by the 2-hour background limit, one by a server restart), deleted and rerun from fresh snapshots.
4. SC2 hit the 75-minute timeout after its result event reported success; its diff was graded.
5. PREREGISTRATION.md names `docs/internals/projects/pull-request-mutations.md`; the file lives at `docs/internals/review/pull-request-mutations.md`.

## Restored after review

Every file the prune deleted was restored. The prune rule deleted any in-scope file that failed to add 2 points, without requiring that either task could use it, and probes saturated, so a 2-point gain was out of reach. The two tasks needed no live proof, running app, product scoping, architecture or pull request work. Only writing-tests.md and ui-components.md were exercised, and the judge's test score was 2 in every run, so it could not show their effect either.

## Limits

Two tasks cannot show the value of text written for other work, such as live Electron proofs, provider adapters or release steps. Probes saturated (every run passed every probe), so differences come from lint and the judge.

## Files

- `eval.mjs`: snapshot, run, audit, grade and judge one replicate.
- `drive.mjs`: runs a wave of replicates with a pool of agents.
- `grade-batch.sh`: grades then judges a list of run ids.
- `scores.json`: the per-run scores above.
