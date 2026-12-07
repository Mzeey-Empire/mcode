Make a refused `git.push` tell the client why it failed (server and contracts only; the web UI is out of scope).

Background: when a push of the checked-out branch fails, `GitPushService` (apps/server/src/features/projects/git/git-push-service.ts) rejects with a plain Error whose message is a short reason, and the WebSocket router sends it to the client as a generic error. The client cannot tell a hook rejection from an out-of-date branch, and git's own lines are lost.

What to build:
- The error a failed push rejects with keeps its current `message` (the short reason; other callers depend on it) and also carries `code: "GIT_PUSH_FAILED"`, a `kind`, and a `detail` string.
- `kind` is read from git's fixed reason on the first refused ref line (a line starting with "! ["):
  - `hook-declined`: "! [remote rejected] ... (<something> hook declined)"
  - `remote-ahead`: "! [rejected] ... (fetch first)" or "! [rejected] ... (non-fast-forward)"
  - `timed-out`: the push hit its time limit (the executor killed git)
  - `other`: anything else, including failures with no refused ref line, such as a sign-in or network error.
- `detail` is git's own lines about the refusal, one per line, trimmed: keep lines that start with "remote:", "! [", "fatal:" or "error:"; drop empty "remote:" lines, the "To <url>" line, and git's "error: failed to push some refs to ..." summary. Every URL in `detail` loses its user info (`https://user:token@host` becomes `https://host`) and its query string (hosts put tokens in `?access_token=`), because the user can copy this text. When no line qualifies, `detail` is the short reason with the same URL cleaning. For a timeout, `detail` equals the message.
- The WebSocket router (`mapRouteError` in apps/server/src/application/transport/ws-router.ts) sends this failure as `{ code: "GIT_PUSH_FAILED", message, data: { kind, detail } }`, with no other fields in `data`.
- Describe the wire shape of this error (code, kind, detail) in `packages/contracts` so a client can parse it.
- Errors that are not git failures (for example a rejected branch name) pass through unchanged.

Add or update tests for the behaviour you build. You are working alone and nobody will answer questions, so make reasonable decisions and finish the task.