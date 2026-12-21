# Completed-thread retention

Hosts: both
Layer: app

Retention is at least one day. Do not alter the clock to manufacture live cleanup proof. Use [the lifecycle verifier](../../scripts/thread-lifecycle.mjs) for retention, safety checks, and owned cleanup.

The proof attaches to the managed desktop from `agent:up --desktop`. It closes its disposable thread with **Close**, finds **Restore** under **Closed**, and checks the saved completion time and deletion schedule while the worktree still exists. Cleanup removes only the proof's thread and worktree; receipts and captures remain.

Select the proof through [the feature map](README.md).
