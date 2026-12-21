# Selected-text comment proof

Hosts: desktop
Layer: app

Initialize the managed database with `bun run --shell system agent:up --desktop` and `bun run agent:ready`, then stop it with `bun run --shell system agent:down` before fixture setup. Setup and cleanup edit only `.dev/db/app.sqlite` and require the managed server and Electron to be stopped. Restart the managed desktop runtime for the proof, and stop it again before cleanup.

For highlight alignment, compare the highlight and selection rectangles within one CSS pixel. Presence alone does not prove alignment.

Use [the fixture](../../scripts/selected-text-comments-fixture.mjs) and [proof](../../scripts/verify-selected-text-comments.mjs) for the public journey and evidence contract.

Use the [feature map](README.md) to select the proof and [CLI help](../../scripts/verify-mcode.mjs) for commands and flags.
