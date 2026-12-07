# Terminal lifecycle boundaries

Retaining a terminal view does not make its shell recoverable after server or PTY-host failure. The supervisor must record the root PID before acknowledging creation, and a failed cleanup blocks replacement.

The packaged server executable used for the PTY host is Electron running as Node, not the application server runtime. Do not apply the GUI V8 snapshot fuse to that copy, and preserve its ConPTY companion files.

See [terminal services](../../../apps/server/src/features/terminal/) and [desktop packaging](../../../apps/desktop/scripts/desktop-packaging/).
