# Diagnose from recordings

Read the recording before reproducing a stuck thread. Prefer the [reader](../../apps/server/src/runtime/diagnostics/reader/cli.ts) to raw files: an exit flush can duplicate a batch whose append may already have landed.

Read coverage first. A quiet interval proves inactivity only when recording covered it. Distinguish observed faults, waits on people or other threads, and incomplete evidence; confirm incomplete findings against canonical database events before drawing a conclusion.

Use [the channel catalog](../../packages/shared/src/diagnostics/catalog.ts) for record meanings. Follow these channels as a story rather than treating isolated lines as a cause:

| Story | Channels |
|---|---|
| Server lifetime | app.run, app.shutdown, app.phase, app.exit |
| Client action | ws.connection, rpc.request, agent.send or agent.stop |
| Approval | approval, approval.push, answering rpc.request |
| Delegation | mcp.tool, delegate.launch, delegate.task, delegate.steer, delegate.wake |
| Claude turn | claude.turn, claude.stream, claude.process |
| Missing saved events | provider.refused, progress.save-failed, agent.stopped, turn.recovered |

Keep prompts, file contents, and tokens out of diagnostic payloads even though the recorder bounds and redacts them.
