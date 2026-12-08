# CI failure evidence

Read failing test annotations before downloading a job log. If annotations are insufficient, fetch only the failing step's bounded log tail; a full failed-run log can stall and swamp context. Never print a signed log URL.

Use [the CI workflow](../../.github/workflows/ci.yml) and [nightly main workflow](../../.github/workflows/nightly-main-tests.yml) to distinguish a branch regression from an existing main failure. A passing cached result does not prove fresh execution.
