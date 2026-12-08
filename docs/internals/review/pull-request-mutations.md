# Pull request mutation safety

Reread the viewer and current pull request before a remote write. Merge must include the captured head OID as an atomic guard.

Live verification stops before every remote write; exercise writes through fake external adapters. See [mutation service](../../../apps/server/src/features/pull-requests/mutations/pull-request-mutation-service.ts).
