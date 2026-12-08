# Thread cleanup traps

Retain means keep the directory; the thread row is still deleted.

On Windows, paths containing percent signs, quotes, CR, or LF require filesystem removal rather than a cmd command. cmd expands environment-variable syntax even inside quotes.

See [project services](../../../apps/server/src/features/projects/) for cleanup eligibility and linked-thread ownership.
