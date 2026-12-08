# Migration compatibility

Stable and nightly share the user's database, so each migration must remain safe for builds on both sides. Use expand then contract; keep contract steps rare and batch cleanup work. See [ADR 0030](../../adr/0030-shared-database-with-ledger-guard-and-compatibility-floor.md).

Fix shipped SQL through a new migration. An in-place fix is justified only when the old migration cannot run; record both LF and CRLF hashes of its previous spelling. Require an up-to-date branch or merge queue so two independently green branches cannot break the migration catalogue when combined.

A ledger repair must recognise an exact damaged shape and change receipts only for that shape. Add a test with the real damaged database rather than a hand-waved equivalent. SQLite ignores foreign-key toggles inside a transaction, so rebuilding a referenced table cannot be treated as an ordinary migration.

A breaking rewrite needs a separate database copy and a safe publication boundary; that mechanism is not built yet. Do not weaken shared-file compatibility in anticipation of it.

Use [the ledger guard](../../../apps/server/src/runtime/persistence/sqlite/ledger-guard.ts), [database opener](../../../apps/server/src/runtime/persistence/sqlite/database.ts), and [migration scripts](../../../apps/server/package.json) for current operations.
