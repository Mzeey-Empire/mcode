# Review worktree safety

Remove a worktree only beneath the canonical worktree directory and only when no active sibling uses it. Never rewrite an existing remote; give a fork remote its own derived name.

The fetched head must equal the captured OID before branch creation. Roll back tracking refs with compare-and-swap so cleanup cannot erase a concurrent update. Linked pushes require the remote head to be an ancestor of HEAD and never force.

Verify forks, URL drift, branch collisions, escaping paths, concurrent requests, and deletion. See [pull request services](../../../apps/server/src/features/pull-requests/).
