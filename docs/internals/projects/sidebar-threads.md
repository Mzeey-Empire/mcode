# Sidebar ownership

Only turn admission and settlement advance activity time. Metadata, pull request updates, completion, and reopening do not count as agent activity. Activity pushes come from the database writer after commit; writes outside it do not produce that push.

Load all threads needed by scopes and Older rather than reintroducing per-project or capped loads. A new sidebar fact needs a push or it stays stale until reconnect. A bulk snapshot must advance its epoch so reconnect does not animate every existing thread as new.

The derived sidebar model is pure; components do not independently filter or sort. Use one timeout for the next time boundary rather than polling.

Completion commits in order: reserve, recheck, persist, publish, release. Releasing first can tear down a session that should remain available. The primary linked pull request is mirrored into legacy columns for older builds sharing the database.

See [project services](../../../apps/server/src/features/projects/) and [sidebar implementation](../../../apps/web/src/features/projects/sidebar/).
