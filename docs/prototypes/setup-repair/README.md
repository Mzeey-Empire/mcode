# Setup repair: Fix with agent

Picked design: **a-on-the-step**, chosen 2026-12-07. Open `prototype.html` in a browser, then switch states with `?state=<name>`.

## What it is

This is the recovery UI for a failed startup action when a thread starts in a New worktree. It goes in the startup trail in the conversation (`StartupStepsTrail.tsx`), with a new note in the narrative for run-together actions and a status wording in the sidebar thread row (`thread-row-presentation.ts`).

**It replaces the UI direction in GitHub issue #1397.** The old wording there, one repair turn in the same thread, is superseded: the fix now runs in a **new normal sidebar thread on the same worktree**. The Setup row links to it, and the fix thread links back to its parent. Keep the acceptance rules of #1397 that this README does not change.

### Job

A developer starts a thread in a New worktree and a startup action in Setup fails. They need to see what failed and decide in one glance: let the agent fix it, go on without Setup, or retry. Done is the thread running on a working checkout, or running without Setup on purpose.

Two kinds of startup action fail differently:

- **Run before the thread** (gate `wait`, the default: `bun install`, migrations). The first turn is held. The thread stops in the chat until the user decides.
- **Run together** (gate `release`, `waitForExit: false`: `bun run dev`, a watcher). The first turn has already gone. It can fail later while the agent works. Today nothing in the conversation shows this.

Users are senior developers running several agents at once, glancing at Mcode on a second monitor. A project has 1 to 5 startup actions. One run-before failure is shown at a time. More than one run-together action can be stopped at once.

## Matching the design

Check your build against the prototype after each section, and once more across every state when it is finished.

1. Before coding, walk through `prototype.html`: open every state in `walkthrough.json` at its widths, at `prototype.html?state=<name>`, and try each motion. Capture each state for step 3. With craft installed, `scripts/inspect_page.py walkthrough --plan walkthrough.json --out <scratch folder>` captures every state and a frame strip of each motion. Map each part to an app component. Where one looks different and the difference is not under Departures, match the prototype and note it for your hand-back.
2. Take sizes, colours, spacing, radii, and shadows from `tokens.json` and the prototype's CSS. Use captures to judge, never to measure.
3. After each section, capture your build in each state it shows at the same widths, and put each capture beside the prototype's from step 1. Reach states however the app allows: a route, test data, a story, or clicks. List every difference in layout, type size, weight, and line height, spacing, colour, borders and shadows, icons, and words. Fix each, or write why it stays. Captures are scratch files: delete them when you're done. Only your written notes go in the hand-back.
4. When the build is finished, capture every state at every width again and compare each with the prototype's, because a later section can shift an earlier one. Done when this final pass finds no difference that is not allowed below or explained in your hand-back.

Allowed: real data in place of sample content, and the app's wording where Sample content marks the prototype's words as placeholders. Anything else is drift.

With craft installed, `scripts/inspect_page.py audit --url <page> --tokens tokens.json` lists values in your build that are off this design's scale.

### States

Every state opens at `prototype.html?state=<name>`, at 1440 and 390 wide. The strip across the top is prototype chrome (dashed, mono): do not build it. It lists the main states; the others are reached by URL or by clicking the buttons below.

| State | Shows |
| --- | --- |
| `failed` | Run-before failure, thread held. Row `Setup failed` with the command and exit code, the cause line, Show output, Fix with agent, Continue without setup, Retry setup. `Start thread` pending below. |
| `output` | The same with Show output open. |
| `fixing` | Fix with agent clicked. Row `Fixing setup in <fix thread>` (live). Rerun and Start thread pending. Continue without setup and Stop fix offered. |
| `rerunning` | The fix thread finished (`Fixed setup in 41s`). Setup reruns once. |
| `refailed` | Setup failed again after the fix. Same actions offered again. |
| `fix-failed` | The fix thread failed. Setup failed row stays, same actions offered. |
| `fix-stopped` | The user stopped the fix thread. Same as `fix-failed` with a quiet stopped row. |
| `fix-thread` | The fix thread opened from its link: a normal sidebar thread, finished. |
| `fix-thread-live` | The fix thread while it still runs. |
| `continued-while-fixing` | Continue without setup clicked during a fix: the first message runs and the fix thread stops, so two agents never edit one worktree. |
| `skipped` | Continue without setup clicked: `Skipped setup`, then a live `Starting thread`. |
| `retrying` | Retry setup clicked: `Running setup` live, Start thread pending. |
| `together` | Run-together failure while a turn streams: note `web stopped` in the stream. |
| `together-idle` | The same note with the thread idle. Fix with agent appears. |
| `together-idle-queued` | Fix with agent clicked on the note: it becomes `Fixing web in <fix thread>`. |

The prototype navigates by changing `?state=`: the buttons in the trail go to the next state. `&output=1` opens the output on any trail state. `&stopped=1`, `&live=1` and `&queued=1` are what the aliases above set.

## Hierarchy

**Run-before failure (thread held)**, in reading order:

1. Which step failed, its command, exit code: `bun install --frozen-lockfile · exit 1 · 0:06`. The command fades at the right edge. `exit 1 · 0:06` never fades.
2. Why: the cause line, in mono at the code-small role (13px/20px), ink. It is the one line the user must read, so it is larger than the caption rows around it.
3. Main action: **Fix with agent**, error-tinted, with a wrench icon.
4. **Continue without setup** (quiet). It replaces Skip setup and is the only other way to unblock the thread.
5. **Retry setup** (quiet).
6. **Show output** is a muted toggle directly under the cause line. The output sits below it, so the toggle does not move.
7. `Start thread` stays as the pending row below, so the user sees the thread is waiting.

**Run-together failure (thread already running):** a note in the stream at the moment the action stopped. It carries `web stopped`, `exit 1 · at 4m 12s`, the error line, then Fix with agent (only when the thread is idle), Restart, Open terminal and a dismiss X.

Behind a disclosure: the full output (header `$ command` with open-terminal and edit-script icon buttons, mono body). On another screen: the fix thread, reached from the Setup row link.

## Behaviour and motion

Behaviour:

- **Fix with agent** starts a new normal thread on the same worktree. It is not gated by Setup. The first message names the command, the error line and the instruction "Fix it so setup passes. Do not start the original task." The Setup row becomes `Fixing setup in <title>`, and the thread title is the link. There is no chip and no Open button.
- When the fix thread completes, Setup reruns the failed action once. The held first message runs after Setup passes. If Setup fails again, the same actions are offered again with no attempt count: the `Fixed setup` row above shows what was tried.
- A failed or stopped fix thread does not rerun Setup. The row reads `Fix failed in` or `Fix stopped in` and the failure stays, with the same actions.
- **Continue without setup** while a fix runs skips Setup and runs the first message. The fix thread keeps running (see Open questions).
- **Stop fix** stops the fix thread.
- A run-together note does not take focus, does not reflow earlier content, and the stream continues below it. While a turn runs it offers only Restart and Open terminal, because the running agent is often mid-edit on the files that crashed the action. Fix with agent appears when the turn ends. Clicked, the note becomes the live `Fixing web in <title>` row with Stop fix.
- Dismiss, Open terminal and Edit script are icon or quiet buttons. Icon-only buttons show a tooltip on hover and keyboard focus, named from `aria-label`.
- Tab order, failed state: Show output, Fix with agent, Continue without setup, Retry setup. Focus ring: 2px blue, 2px offset.
- Sidebar: the current row shows `Setup failed` in the **error** role with the circle-alert icon, because `thread-row-presentation.ts` maps it to the error state. Other rows: Running (spinner), Finished (circle-check, success), idle (relative time).

Motion. `log.md` holds no approved motion plan, so this lists what the prototype does. Confirm it before building (Open questions). Nothing else moves, and state changes are instant.

| Event | Motion |
| --- | --- |
| Live spinner (trail row, tool row) | Rotates 0.9s linear, repeating. 3s under reduced motion. The only amber on any run-before state. |
| Hover Fix with agent | Background from 14% to 22% error, 120ms `--ease-standard`. |
| Press Fix with agent | 22% error with a 2px inset error ring. |
| Hover quiet action, icon button, sidebar row, composer chip | Background fade, 120ms. |
| Hover or focus an icon-only button | Tooltip fades in after a 400ms delay, over 80ms. |
| Long command or path | A 24px right-edge fade, never an ellipsis. Scroll-driven where the browser supports it. |

`walkthrough.json` has no motion entries: the craft frame capture does not finish on this page (see Open questions), so the rows above are written out here instead.

## Sample content and shortcuts

Made up (`content.md` plus the log):

- Project `fixture-repo`, thread "Add a /health route and a test for it", first message "Add a /health route that returns the build sha, and a test for it.", provider Claude, model Opus 5.5, worktree folder `main-1eb0dec9`.
- Startup actions: `install` (`bun install --frozen-lockfile`), `migrate` (`bun run db:migrate`), `web` (`bun run dev`, port 5173).
- Run-before failure: install, exit 1 after 0:06, with the output lines `error: lockfile had changes, but lockfile is frozen` and `note: try re-running without --frozen-lockfile and commit the updated lockfile`. The `bun install v1.3.4` banner shows only in the full output.
- Fix: reads `package.json`, runs `bun install`, updates `bun.lock +14 -3`, says "bun.lock was out of date after the zod bump." 0:41. Rerun: install 0:09, migrate 0:02, web starts, `Started thread`.
- Run-together failure: `web` exits 1 at 4m 12s with `error: Cannot find module './routes/health' from 'src/server.ts'`.
- Sidebar threads: "Refactor the auth middleware" (Running), "Bump zod to v4" (Finished), "Fix flaky worktree test" (idle).
- Added by the prototype's author, not by content.md: `Started in 0:12`; the agent prose and the tool rows `Edited src/server.ts +2 -0`, `Edited src/routes/health.ts +14 -0`, `Created src/routes/health.test.ts +22 -0`; branch name "HEAD" with the local-mode icon on other threads; a plain asterisk for the provider mark.

Faked, to wire to real behaviour:

- Every state is a URL. Real data comes from the startup trail and the thread store.
- The buttons only navigate between states. Restart, Open terminal, Dismiss and Show output's open and close do nothing real.
- The fix thread's first message, the cause line and the fix summary are fixed text.
- The word "now" on the `together-idle` sidebar row is static.

The prototype loads no files, so `assets/` is empty. It names the app's two fonts, Public Sans Variable and JetBrains Mono Variable, and falls back to system fonts where they are not installed. The app already bundles both, so use them and expect captures to differ only in glyph shapes.

## Departures

`log.md` marks none as `[system rule proposed]` or `[one-off]`. These are the places where the design differs from the shipped code or components, on purpose:

- **Run-together note.** The shipped TimelineNote (a hairline with centred text) cannot carry actions, so this is a new note in the same family as the trail's failed row, with the divider dropped. Extend the component rather than drawing a second one.
- **Fix with agent.** A new error-role button: error text on `color-mix(in oklch, var(--error) 14%, transparent)`, 22% on hover, 2px inset error ring on press. No amber, no solid red.
- **Action row.** Quiet actions are muted until hover, in the 12px caption role of the shipped text actions, not bold ink.
- **Row meta.** The failed row adds the command (`bun install --frozen-lockfile · exit 1 · 0:06`). The shipped row shows only `exit 1 · 0:06`.
- **Cause line.** 13px/20px mono (the code-small role) where every other trail row is caption.
- **Output box.** Keeps the shipped anatomy, but replaces the two-line cause preview rather than stacking on it.
- **Pending rows** are at 86% opacity (4.95:1 contrast), because 50% measured 2.27:1. The hollow circle still marks not started.
- **`From <parent>` line** in the fix thread is full muted (6.5:1), where the shipped line is 70% muted (3.5:1).
- **Column.** 760px (`--container-reading`) for the bubble, trail, prose and composer, so edges share an axis. The shipped captures use a wider message column than the composer.
- **Fix thread trail.** It is the shipped trail for a thread that skips Setup: `Opened worktree`, `Skipped setup · fixing setup`, `Started thread`. The reason `fixing setup` is new copy in the shipped skip-reason grammar.

## Open questions

Decide these before or while building. Where the design has a proposed answer it is not yet confirmed.

1. **The sidebar has no status for a stopped run-together action.** In `together-idle` the row reads "now" while `web` is stopped. `thread-row-presentation.ts` has Running, Waiting, Failed, Finished, Setup failed and the needs-you set, and none fits. Not changed in the prototype.
2. **Remaining `[assumption]`s from `log.md`:**
   - Users find out about a stopped run-together action today by the app breaking. The trail renders nothing once startup completes, and the only sign is the action's terminal tab (`StartupStepsTrail.tsx`).
   - Setup fails occasionally, after dependency or lockfile changes. Most threads never see it.
   - The sidebar `Setup failed` colour is error because the code says so. The design brief said amber (DESIGN.md section 7). Unconfirmed.
   - Order of Restart and Fix with agent when the thread is idle is unconfirmed (the prototype puts Fix with agent first).
   - `Started in 0:12` is invented: 0:09 install, 0:02 migrate, about 1s for web.
   - The agent prose and tool rows in the `together` states are invented to make the story fit.
   - The fix thread's tool rows use generic Lucide icons. The real tool renderers may differ.
3. **Motion is unapproved.** `log.md` has no approved motion plan. The table above is what the prototype does.
4. **Motion capture.** The craft `walkthrough` frame capture never finishes on this page. The truncation fade uses a scroll-driven animation (`.fade`, `animation-timeline: scroll(self inline)`), and the capture hangs on it, so `walkthrough.json` lists states only. Test the hover and focus rows by hand.
