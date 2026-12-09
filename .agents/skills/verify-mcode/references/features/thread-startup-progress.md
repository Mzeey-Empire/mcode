# Thread startup progress proof

Hosts: both
Layer: app

Start local, new-worktree, existing-worktree, and PR-created threads through public UI. Observe the startup trail through running, failure, cancellation, and successful entry into conversation. Expand the Setup row while output is arriving and verify incremental output rather than only the final log.

Use [startup copy](../../../../../apps/web/src/features/thread-startup/startup-step-copy.ts) for labels and [StartupStepsTrail](../../../../../apps/web/src/features/thread-startup/StartupStepsTrail.tsx) for the surface.

Use [the startup tests](../../../../../apps/web/src/features/thread-startup/__tests__/) and [ChatView tests](../../../../../apps/web/src/features/conversation/messages/__tests__/ChatView.test.tsx) for focused checks. Capture the running trail, Setup output, Cancel action, and stable transition to conversation; record failed or interrupted rows and their available recovery actions.

Use the [feature map](README.md) to select the proof and [CLI help](../../scripts/verify-mcode.mjs) for commands and flags.
