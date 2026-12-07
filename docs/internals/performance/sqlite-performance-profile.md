# SQLite performance evidence

An elapsed-time batch limit is cooperative. Do no asynchronous work while a transaction is open.

Use the [database profiler](../../../apps/server/scripts/profile-sqlite.ts) for workloads, thresholds, runtime identity, recovery checks, and certification behavior.
