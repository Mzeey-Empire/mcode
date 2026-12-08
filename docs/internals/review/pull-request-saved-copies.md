# Pull Request Saved Copies

The web app keeps the last 20 visited pull request detail pages in the browser's
IndexedDB, so a revisit after a restart paints the saved Summary, Timeline and
Code at once while the live read runs. GitHub stays the system of record. A saved
copy is only a first paint.

## What is stored

One record per pull request, in database `mcode-pr-detail`, store `copies`. It
holds the server's own results (detail, the first page of Checks, Comments and
Timeline, and the complete All commits file list with the patches that loaded)
and no web store state. It never holds Viewed marks, a picked commit, review
baselines, drafts or optimistic edits. The record schema is
`PullRequestSavedCopySchema` in `packages/contracts`, and every read is validated
with it. A record that fails validation is deleted. The shape has no migration:
change it and old records are dropped.

The keep-20 and 40 MiB limits evict the least recently visited first. A record
over the whole budget is skipped, and a full browser evicts and retries once.

## Who may see a copy

The key is `[server, GitHub host, viewer node id, repository node id, number]`.
A copy paints only after this page session's capabilities lookup has named the
viewer and host. Nothing read from the browser's storage is trusted for that.
When the viewer changes, the former viewer's copies are deleted and the in-memory
pull request stores are cleared. A `forbidden` or `not_found` answer deletes the
copy and removes its content from the stores.

## How a copy and the live read meet

The live read starts at once and the copy is read beside it. A lane that already
has live data is never overwritten, and a disk read that finishes after a viewer
change, a newer call, or the pane moving on is dropped.

A lane filled from a copy has status `saved-refreshing`, or `saved-error` when
the live read failed. It shows no new spinner. On failure the stale strip says
the content is a saved copy and its age, and Retry reads again.

Checks, Comments, Timeline and Code snapshots belong to one head commit. They are
filled only when the detail on hand has the head the copy was saved at. When the
live detail has another head, they are emptied and read again, and patches saved
for the old head are never attached to the new file list.

Merge, Submit review and Mark viewed stay disabled while the detail is a saved
copy, because they must be confirmed against what GitHub says now.

## Writing

A copy is written after a live lane lands, coalesced for one second and off the
paint path. A detail still showing saved content is never written back, so a
copy's date always means "GitHub said this then". Without IndexedDB everything
works as before.
