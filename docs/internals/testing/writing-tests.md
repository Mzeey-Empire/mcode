# Writing useful tests

Name the real bug an assertion catches before keeping the test. Assert observable behavior against an independent expected result. Class names, mock echoes, set-then-read assertions, restated constants, and jsdom geometry do not prove product behavior.

Inject production delays so tests can remove waiting without changing the path they exercise. Add a case beside its feature rather than creating another test file without a distinct responsibility.

Use shared database fixtures and the writer lease so tests do not rebuild identical databases or abandon writer workers. See [persistence test infrastructure](../../../apps/server/src/runtime/persistence/).

[ADR 0017](../../adr/0017-separate-maintained-tests-from-disposable-verification.md) distinguishes maintained tests from disposable verification.
