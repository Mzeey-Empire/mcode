---
name: diagnose-thread
description: Diagnose a stuck or slow Mcode thread from its local recording. Use when a thread hangs or stays Running, a turn never finishes, an approval or delegated result never arrives, or a flow is slow.
---

# Diagnose a thread

Use [the recording reader](../../../docs/agents/diagnostics.md) before reproducing a hang or slow turn.

Check coverage first. A restart is a new run without a prior recording-off marker; identify recording-off intervals and dropped records. Observed findings are evidence, waiting means an outside dependency, and incomplete findings require database confirmation. An empty findings list proves nothing by itself.

Trace tool, delegation launch, steering, and wake channels per lane. A channel absent from an older build is not evidence of a missing event.

Report the oldest-first causal chain with reader line references. Label each step observed or inferred and name the one remaining check that would settle uncertainty.
