# Provider conformance fixtures

Review the raw capture and the complete sanitized fixture diff before committing. The sanitizer is a structural boundary, not a substitute for privacy review.

Use [the sanitizer](sanitizer.ts) and [fixture safety](fixture-safety.ts) for capture contracts.

The registered Cursor capture includes a synthetic extension for #1695: reasoning A,
read/search/bash lifecycle markers, late inputs, reasoning B, search/bash/read
results, and completion. Replay uses fresh mapper state; its test fixes `Date.now`.
`semanticFromSequence` marks where the content-bearing extension begins, preserving
the existing child lifecycle capture. Expectations retain text classification,
every provisional and enriched tool event, input, result, and call identity.

From `packages/providers`, capture native rows as `{ method, params }` under
`.conformance-raw/`, then run:

```sh
bun run conformance:sanitize .conformance-raw/cursor-narrative.jsonl src/conformance/fixtures/cursor-narrative.review.json .conformance-raw/cursor-narrative.metadata.json
```

Metadata supplies independently reviewed `cursorAcpExpected` semantics. Session
and call IDs receive consistent aliases; content and inputs must match the narrow
synthetic allowlist. Timing and other raw envelope fields are omitted. Review the
raw messages, paths, secrets, IDs, inputs, results, and complete sanitized diff
before replacing the registered fixture. Keep raw captures and metadata untracked.
