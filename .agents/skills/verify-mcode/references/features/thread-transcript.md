# Transcript proof

Hosts: both
Layer: app

Save a row key and offset, not raw scrollTop: StrictMode can recreate the viewport. Every transcript wrapper must contain its matching keyed child, with unique identifiers. An expanded 180-command group at 800 pixels should mount fewer than 60 children.

Select the visible transcript viewport. Recently selected conversations keep hidden, inert viewports mounted; counting every viewport can make a valid switch fail strict locator checks.

Development React overhead is not a production latency measurement. Use [the transcript proof](../../scripts/transcript-proof.mjs) and [first-paint proof](../../scripts/tool-row-first-paint-proof.mjs) for runtime evidence.

Seed one long fixture turn with `bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs desktop transcript seed 1`, select its receipt's thread, then call `proveTranscriptCache(page, { threadTitle, evidenceDirectory })` on web and Electron. The helper opens the completed turn's collapsed work before checking 120-step order, fewer than 50 mounted rows, and the row key and offset after navigating away and back. Delete only the receipt's thread ID after inspecting the captures. This recipe does not prove the separate 180-command group limit.

Select the proof through [the feature map](README.md).
