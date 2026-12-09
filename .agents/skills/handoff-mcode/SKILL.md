---
name: handoff-mcode
description: Leave the Mcode app running on the changed screen with a scenario card the user can follow. Use at the end of an implementation, after the verify skills that check:changed named have passed.
---

# Hand off Mcode

Hand-off leaves the app ready for the user to drive. It runs after proof and never replaces it. It reuses the runtime scripts, the feature map, and `scripts/agent/drive/`; launch details live there.

## Launch

1. **Proof first.** Run `bun run check:changed --since main`. `--since main` includes committed changes from the merge base with main plus local edits, so a clean checkout still selects the branch's skills. Each skill named on its `Verify with:` line has passed at this commit. A skill still red stops the hand-off: report the failure instead.
2. **Pick the host.** Use `electron` when `Verify with:` names `verify-mcode-desktop`. Use `web` otherwise. An API-only change still hands off in web mode, so the user sees the result in the app.
3. **Converge the runtime** to that host's mode with an empty database. Run these four commands in order, whatever state the runtime is in:

   ```
   bun run --shell system agent:down
   bun run --shell system agent:up            # electron host: agent:up --desktop
   bun run agent:reset
   bun run agent:ready
   ```

   `agent:down` comes first because `agent:up` refuses to start while the other mode runs. It is a no-op when nothing runs, and it also closes a browser left by an earlier hand-off. `agent:up` records the chosen mode in `.dev/ports.json`. `agent:reset` then stops, empties the database, and restarts the mode it finds recorded there; `agent:down` leaves that record in place, so `agent:reset` alone would restart the old mode. `agent:up` registers `.dev/fixture-repo` as the project. Leave `db:seed` out: it copies the user's real conversations.
4. **Seed only what the scenario needs.** Use public RPC or a fixture script that the feature file names, such as `bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs desktop transcript seed` for transcript history. Mutate only `.dev/fixture-repo`. Record every thread, file, and setting you create; the card lists them.
5. **Open the app** for the user. Start the web opener in the background, because it stays alive until the user closes its window:

   ```
   bun scripts/agent/drive/open-for-user.mjs --host web|electron [--path /route]
   ```

   The app keeps most screens in client state, so open at the root and put the clicks in the card's Steps. Pass `--path` only for a route the app serves.

## Doctor

`open-for-user.mjs` prints one line and exits 1 when it cannot open. Act on the line:

| Message | Cause | Fix |
| --- | --- | --- |
| `No runtime is running` | Step 3 did not finish. | Rerun step 3 and read `agent:ready`'s output. |
| `Electron requires desktop mode` | The runtime runs in web mode. | Rerun step 3 with `agent:up --desktop`. |
| `A handoff browser is already open` | An earlier hand-off window is still open. | Ask the user to close it, or run `bun run --shell system agent:down` and rerun step 3. |
| `Expected one app window` | Electron shows no window, or a second one. | Run `bun run agent:ready`, then rerun the opener. |

## Drive: the scenario card

Write one card per scenario to `.dev/handoff/<yyyy-mm-dd>-<slug>.md` and paste each card in the final reply. Every command in a card is one the user can paste as written.

```markdown
# <scenario name>

**What changed:** <one line, in the user's words for the screen>
**Where:** <web or Electron>, <screen and how to reach it>

## Setup state
<What step 4 seeded: threads, files in .dev/fixture-repo, settings.>
<Provider: "fixture <name>: it will <exact behaviour>, no model is called" or "live <provider> <model>: real calls, real cost".>

## Steps
1. <one user action>

## Expect
1. <what the user sees after step 1>

## Way out
<How to undo or leave each state the change adds.>

## Edge cases to try
- <2 to 4, from the feature file's Gotchas and from this change>

## Reset
bun run agent:reset

## Stop
bun run --shell system agent:down
```

Number Expect to match Steps one to one. Name the provider plainly: a fixture replays a script, and the user must know not to judge model quality from it.

## Scenarios

Take each scenario from the feature map in `.agents/skills/verify-mcode/references/features/`. Start at its `README.md` index. When no file holds a scenario for the change, write the new scenario into the right feature file in the same change, and add an index row when the file is new.

| Change type | Scenario kinds | Feature files |
| --- | --- | --- |
| Composer | send, follow-up while sending, queue, stop | `composer-enter-send.md`, `composer-queue.md` |
| Timeline and narrative | streaming turn, long history, reasoning and tool rows, selected text | `thread-transcript.md`, `acp-narrative.md`, `selected-text-comments.md` |
| Thread lifecycle and sidebar | create, rename, startup progress, stop, complete | `thread-lifecycle.md`, `thread-list-inline-rename.md`, `thread-startup-progress.md`, `completed-thread-cleanup.md` |
| Review and diffs | last-turn diff, external file edit | `turn-diff-review.md`, `workspace-file-invalidation.md` |
| Settings | change a setting, see it apply, change it back | No file yet: add `settings.md` with the first settings scenario |
| Provider adapter or event | completion, stop, notices, subagents, durability after reload | `provider-events-and-durability.md`, `codex-subagent-view.md`, `devin-provider.md`, `opencode-pooled-serve.md`, `multi-surface-journeys.md` |
| Managed worktree | new worktree thread, Setup, cleanup | `managed-worktree-setup.md`, `completed-thread-cleanup.md` |
| Browser | Preview page, local file refresh | `workspace-file-invalidation.md`, `multi-surface-journeys.md` |
| Window and desktop shell | right panel layout, open in editor, console windows | `thread-overview-right-panel.md`, `open-in-editor.md`, `windows-console-hygiene.md` |

## Evidence

The cards in `.dev/handoff/` are the hand-off record. The opener's printed line confirms the window opened. Proof evidence stays with the verify skills.

## Cleanup

Leave the runtime running: the user drives it next. Each card's Reset and Stop lines end the hand-off. `agent:down` also closes the web hand-off browser, because the opener records its PID in `.dev/pids/handoff-browser.pid`.

## Helpers

- `scripts/agent/drive/open-for-user.mjs`: opens the visible window for the user. Web stays alive until the window closes; Electron restores the managed window and disconnects.
- `scripts/agent/drive/session.mjs`: `openSession` attaches headless clients for seeding through the UI.
- `.agents/skills/verify-mcode/scripts/verify-mcode.mjs`: run with `--help` to list the fixture and seed commands the feature files name.
