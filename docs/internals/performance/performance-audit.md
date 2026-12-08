# Performance audit

Load [the performance-engineer skill](../../../.agents/skills/performance-engineer/SKILL.md) before performance work.

1. Name the critical path and behavior gates.
2. Record environment, inputs, metric, and one cause hypothesis.
3. Capture a repeatable baseline before editing.
4. Attribute the cost before choosing an optimization.
5. Remove the measured cost with the smallest change.
6. Repeat the same measurement and behavior gates.

Keep viewport, warmup, sample count, build mode, hardware acceleration, and device fixed within a comparison. Keep React profiling, Chromium traces, Electron process metrics, and OS GPU counters separate: one signal does not prove the others. Every store hook should select the state it needs rather than subscribe to the whole store.

Look for long lists needing virtualization, expensive repeated renders, excessive IPC payloads, eager heavy modules, interleaved layout reads and writes, broad store subscriptions, and unbatched stream updates. Memoization needs a measured stable boundary, not blanket use. Consider virtualization for lists beyond 30 items.

Repeat both sides. Six unchanged handoff benchmark runs on one Windows desktop ranged from 339 to 404 operations per second, a 19% spread despite a reported per-run margin near 5%. A single run cannot establish a gain.

Historical packaged-startup evidence at revision 4e971f7eda98536400f7aadc66f97704ca996d76 recorded nine Windows samples per side: median readiness was 1609.0 ms before and 834.4 ms after. This is a bounded observation, not a current performance guarantee.

Use [performance scripts](../../../scripts/perf/) for runner controls and receipts. Track measured performance issues with the perf label and revisit this checklist before major releases.
