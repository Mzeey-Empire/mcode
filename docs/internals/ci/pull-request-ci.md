# Pull request CI

Runner selection lives in [CI](../../../.github/workflows/ci.yml) and [the runner pool](../../../.github/workflows/runner-pool.yml). Splitting by PR number keeps caches warm and comparisons useful.

A skipped required check counts as passing. Jobs depending on runner selection need an uncancelled fallback runner and a first step that fails when selection failed; otherwise the selection failure can hide required work.

Keep one suite per runner and package tests serial. Add a shard when shards stay uneven rather than adding cores or loosening timing budgets.

A green Test job served entirely from Turbo cache did not execute tests. Use a forced run when fresh execution is the evidence required.
