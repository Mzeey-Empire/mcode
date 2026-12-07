# Turn diff ownership

A missing snapshot from a finished attempt makes the whole turn unavailable: presenting only the surviving attempts would claim an incomplete diff is complete.

Revert and baseline capture lock the unresolved checkout path. Never wait for that lock while holding a database write. Bind snapshot pin ownership to the database path so development copies cannot add refs to user repositories.

See [diff services](../../../apps/server/src/features/projects/diffs/).
