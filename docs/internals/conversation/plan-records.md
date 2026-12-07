# Plan ownership

User plan edits bypass the canonical progress owner but still use the sole database writer. Check busy state and revision in the same transaction. Reload merges user rows in draft or ready, superseded, then accepted order. Acceptance commits only within turn admission; there is no client status setter.

Mutate native plan files only with exact file ownership, containment, identity, size, and hash evidence. A native question batch expires on app-server exit or restart; persist that expiry and its receipt together.

See [plan services](../../../apps/server/src/features/agents/planning/).
