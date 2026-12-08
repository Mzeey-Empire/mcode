---
name: performance-engineer
description: Measure, diagnose, and safely improve Mcode performance across startup, frontend rendering, rerenders, frame stability, CPU, memory, GPU, IPC, bundle size, and data paths. Use before a benchmark, profiler investigation, or implementation justified by speed, responsiveness, resource use, or scalability.
---

# Performance Engineer

Use the [performance audit](../../../docs/internals/performance/performance-audit.md) for the measurement workflow and evidence requirements.

Look for work done too early, too often, in excess, or serially; wrong data shapes; N+1 requests; rendering or layout churn; and caches that trade correctness for apparent speed.

Keep React Profiler, Chromium traces, Electron process metrics, and OS GPU counters as separate signals. Fix hardware acceleration within a comparison. Use a profiling build for React work and a production build without DevTools for GPU measurements.

A single sample, static scanner, unrelated microbenchmark, or different environment cannot establish a performance claim. Report the target, environment, baseline, sample count and statistic, attributed cause, before and after results, and residual uncertainty.
