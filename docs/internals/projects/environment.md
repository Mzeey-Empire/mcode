# Project environments

System mode owns project environment configuration centrally. Shared mode reads it from each checkout without falling back to system configuration. See [project implementation](../../../apps/server/src/features/projects/).

Automatic Setup holds the first prompt for a worktree thread, after admission commits. A reachable port does not release Setup. Only successful exit or an action configured to release without waiting advances it. Once released, a later exit cannot retroactively fail Setup.

Failed dispatch claims and startup commands are never replayed automatically after restart. Automatic launches use the launch path; settle launches skip unapproved commands and record manual actions.

Starting after approval creates a new run rather than changing the old run to running. Reject a same-run transition so stale approval state cannot masquerade as a fresh execution.

Opening Preview is a one-time effect of an action update, never retained state to replay on reconnect.
