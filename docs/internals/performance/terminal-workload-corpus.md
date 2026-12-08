# Terminal workload evidence

Use [the workload runner](../../../apps/server/scripts/run-terminal-workload-corpus.ts) for scenarios and limits. Its limits are test inputs, not product quality gates. Compare renderer output, resize latency, replay fidelity, and cleanup against the same workload identities.

In one development runtime the Mcode Windows adapter stopped after 23 ConPTY setup bytes without workload markers; Node with native ConPTY completed all eight scenarios. This was evidence for that host and runtime matrix, not a universal product failure or a maintained CI gate. Keep adapter-launch failures separate from workload failures.
