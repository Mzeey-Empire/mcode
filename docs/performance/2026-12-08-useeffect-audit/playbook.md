# Playbook: find what freezes the UI

## Done when

Each suspect below has a verdict (VERIFIED, NOT VERIFIED, or INCONCLUSIVE). Each verdict comes from a profiling run whose harness correctness gate passed. A run with a failed correctness gate yields no verdict.

| Suspect | Workload | Verdict rule |
|---|---|---|
| `MessageList.tsx:538` rows layout effect | `streaming` | VERIFIED if the `vlistRows` stage or that effect's frames take at least 20% of main-thread time in long tasks (50 ms or more) during streaming. |
| `useComposerFormController.ts:582` draft persist | typing probe (new if no workload exists) | VERIFIED if one keystroke takes 16 ms or more of main-thread work, attributed to `persist`, `JSON.stringify` or `setItem`. |
| `sidebar-motion.ts:111` `domVisibleKeys` | `sidebarStream --sidebar-threads 500` | VERIFIED if forced layout under `domVisibleKeys` takes at least 20% of long-task time. |
| `SubagentDetailTab.tsx:128` projection | `subagentDetailExpand` (open), plus a live-update case if one is needed | VERIFIED if `projectCanonicalMessageList` takes at least 20% of long-task time. |

The 20% threshold is a working cut-off for "a main contributor". The CPU profile also names any unlisted function above it, and those get reported too.

## Rigor: medium-high

The harness fixes are reversible script changes. The verdicts drive which code changes follow, so every number needs a passing correctness gate, at least 5 samples (7 for `subagentDetailExpand`), and serial runs on one machine with nothing else profiling at the same time.

## Units, riskiest first

1. **U2 streaming harness.** Find out why injected updates never reach the screen: harness drift, or a real app regression. This is the riskiest unknown, and it gates the top suspect. Owner: Sonnet 5.5 high, worktree.
2. **U1 subagent fixture seed.** `subagent-detail-fixture.ts` builds `WorkspaceRepo` without its `ApplicationDatabaseWriter`. `sidebar-thread-fixture.ts` already uses the `*Store` classes. Owner: GPT-6.1-Sol high, worktree.
3. **U3 sidebar CDP timeout.** Hypothesis: a cold Electron start right after the renderer build. The later runs in the same batch got CDP. Test it by rerunning before changing any code.
4. **U4 baselines.** Run all workloads in profiling mode with `--cpu-profile`, one after another, on this checkout after the U1 and U2 fixes are merged.
5. **U5 attribution.** Read the CPU profiles, give each suspect a verdict, and update `README.md`.

Children never loosen a correctness gate. If a gate encodes an outdated contract, the child reports that with evidence, and the gate is changed in its own commit.

## Trail

`decisions.tsv`, one row per decision.
