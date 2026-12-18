# Chat stream grouping

A prototype of how the chat timeline groups the work an agent does, and how subagents and background work show inside it. Read this file first, then open `prototype.html`.

## What it is

The chat timeline for one agent turn, from first tool call to the answer, plus the Subagents group and the "Still running" group that sit in it.

**Job.** A developer directs a coding agent for minutes at a time and glances at the chat to answer two questions: what is it doing now, and what did it do. They read the final answer closely. They skim the work before it and open it only when something looks wrong, such as a failure or a surprising edit. A turn is done when its work reads as a few scannable steps and the answer stands clearly apart.

**Picked** 2026-12-08. The design is "D": the Work log look with Ledger's nested rows, plus parallel work, subagent tiles and a Still running group.

**Where it goes.** The web app's chat timeline, in `apps/web`. Read `docs/internals/conversation/narrative-pipeline.md` before you touch the timeline. The sidebar, composer and header in the prototype are placeholders. Do not build them from it.

Files in this folder:

- `prototype.html`: the design. Every state is at `?state=<name>`. Add `&theme=dark` for dark. The page follows the system theme when no theme is given.
- `walkthrough.json`: every state with what it shows, and every motion to try.
- `tokens.json`: the design's scale, for the audit in step 2 below.
- `assets/fonts/`: Public Sans and JetBrains Mono, as variable woff2 files. Both are under the SIL Open Font License. The licence text is not bundled here. The app already ships both fonts, so use its copies.

## Matching the design

Check your build against the prototype after each section, and once more across every state when it is finished.

1. Before coding, walk through `prototype.html`: open every state in `walkthrough.json` at its widths, at `prototype.html?state=<name>`, and try each motion. Capture each state for step 3. With craft installed, `scripts/inspect_page.py walkthrough --plan walkthrough.json --out <scratch folder>` captures every state and a frame strip of each motion. Map each part to an app component. Where one looks different and the difference is not under Departures, match the prototype and note it for your hand-back.
2. Take sizes, colours, spacing, radii, and shadows from `tokens.json` and the prototype's CSS. Use captures to judge, never to measure.
3. After each section, capture your build in each state it shows at the same widths, and put each capture beside the prototype's from step 1. Reach states however the app allows: a route, test data, a story, or clicks. List every difference in layout, type size, weight, and line height, spacing, colour, borders and shadows, icons, and words. Fix each, or write why it stays. Captures are scratch files: delete them when you're done. Only your written notes go in the hand-back.
4. When the build is finished, capture every state at every width again and compare each with the prototype's, because a later section can shift an earlier one. Done when this final pass finds no difference that is not allowed below or explained in your hand-back.

Allowed: real data in place of sample content, and the app's wording where Sample content marks the prototype's words as placeholders. Anything else is drift.

With craft installed, `scripts/inspect_page.py audit --url <page> --tokens tokens.json` lists values in your build that are off this design's scale.

Widths are 1280 and 390. The page switches to its narrow layout at 560px and below.

## Hierarchy

What the user needs on arrival, in a live turn: the one thing the agent is doing now, and its latest sentence about it. After the turn: the answer.

Rank inside a turn's work, top first:

1. What is happening now. Live only.
2. Failures, denials and cancellations. Findable without opening anything.
3. Narration: the agent's own account of each step, one line each.
4. What each step touched, as a summary ("Read 2 files, searched 1 pattern").
5. Individual calls with their file or command, behind a disclosure.
6. Command output, reasoning and diffs, behind a second disclosure.

There is no main action. The work is reference. The one control is opening a step. The answer is the largest thing after the turn ends.

Agents that need the user are the loudest thing in the work: only a "Needs you" tile is tinted. "Failed" is a coloured word, nothing more.

Behind a disclosure: a step's calls, a call's output, a group of tiles (the header toggles it), "+N" hidden tiles, and the hover card. On another screen: the subagent's own thread, which a tile click opens.

## Behaviour and motion

### Rules that decide every state

1. **Ink means running.** A row is ink while it runs and muted once it settles. A failure is the word "failed" in the error colour, nothing else.
2. **A row settles in place.** The spinner becomes the row's kind icon, the clock freezes, the verb turns to past tense. Nothing moves.
3. **New rows only append.** Nothing above the newest row changes height, except by the reader's own click or the one timed fold below.
4. **Concurrency is shown while it runs and kept as the record.** A parallel group keeps its child rows when it settles. It is not re-coalesced.
5. **Background work outlives the turn under "Still running".** A command or agent still running when the answer arrives is a tile after the answer, so it does not move while the answer streams. The closed fold carries only what needs the user: "N failed" and "N needs you".

### Components

| Component | States and behaviour |
|---|---|
| Fold header ("Worked for") | Working: "Working for 1m 48s", clock ticking. Done: "Worked for 4m 12s", frozen. Open or closed with a chevron. Closed only: after the time, "N failed" and "N needs you" in the error and attention colours, counted over every call and agent in the turn, including a call that failed and was later fixed. Open: the words are gone. Its accessible name is its visible text. |
| Narration row | Streaming: text arrives a sentence at a time, one line, fading at the right edge when it overflows. Settled and fits: not clickable. Settled and clipped: chevron on hover or focus, a click wraps the full text. |
| Summary row | A step's tools, collapsed to one 24px row: kind icon, label, optional meta, chevron. Open: a rail and child rows below. A single call shows the call itself. Failure puts "failed" in the meta. |
| Live row | A sequential step while a call runs. Spinner, present-tense verb in ink, clock ticking. The label changes in place when the next call starts. It becomes a summary row when the step ends. |
| Parallel row | Running: spinner, "Running 3 at once", open by default, one child row per call, each with its own spinner and clock. Settled children go muted in place. When all settle the row becomes an ordinary summary row and folds closed after a 1.2s beat, unless the user opened or closed it first. |
| Child row | Icon, verb, object (muted directory, ink file name, mono), a right column for result, diff and time, and a reserved 14px chevron slot so the column lines up. Same-kind calls coalesce: up to 3 names inline, more shows "Read 19 files" with a chevron that wraps the names. |
| Output block | Closed by default. Open: command, output and exit code in a tinted mono box under its row. |
| Thought row (Claude) | A child row inside a step, never a row of its own, so reasoning cannot split a step. |
| Answer | Absent while working. Streams downward. Nothing above it moves. |
| Subagent tile | Six statuses: Setting up, Running, Needs you, Failed, Stopped, Finished. Each has its own badge on the provider mark. Leading mark, title, a right cluster (a word for Needs you and Failed only, then the time), and line 2 with the latest step or the result. Rest, hover, keyboard focus, leaving. The whole tile opens the subagent's thread. No Stop and no Open button in chat. A long title or line 2 fades at the right edge, never an ellipsis. The accessible name reads title, status, provider, model and effort, time, then latest step. |
| "+N" tile | Dashed, one line: "+2 working, 1 finished". Expands in place and becomes "Show fewer". Replaces the tiles past the cap (6 in the log, 4 under Still running). A hidden agent that needs you or failed takes a visible slot instead. |
| Group header ("Subagents") | One agent: no header, the tile alone. Two or more: one row. Collapsed: label, one avatar per agent in start order (up to 5, then a muted "+N"), the words "N needs you" and "N failed" only when present, the group time, then the chevron. Expanded: the same row without the avatars. The whole row is the toggle. At 390 avatars cap at 3, and drop one at a time down to 1 before a word is clipped. The time and chevron never wrap or hide. The group time is the wall clock since the first agent started, so it can read longer than any tile. |
| Hover preview card | One element reused by every agent tile. Title (2 lines), provider mark and "model · effort", status icon and word, live time. Opens below the tile and flips above when there is no room. Absent at 560px and below, on touch, on a command tile and on the "+N" tile. After Escape it stays shut until the pointer or focus leaves that tile. |
| Still running | After the answer, scrolling with the chat. Label, then the same tiles in start order (up to 4, then 3 and a "+N working" tile). A tile whose agent finishes shows Finished for 1.5s, fades out and the list closes up. The label goes with the last tile. The log group above counts only agents that settled and are not in Still running, so no agent shows twice. |
| Empty | A turn that has just started shows the prompt and "Working for 0:00" and no rows. A turn with no tool calls has no fold header. |

### Motion plan

Motion is transform, opacity, background and border colour, and one panel height. A keyboard-activated toggle (a click event with `detail === 0`) skips motion. Reduced motion, from the system setting or the play bar's switch, makes every row below an instant change and stops the spinner. Every state still reads from text.

| Trigger | What moves | Duration | Easing | Interruption | Reduced motion |
|---|---|---|---|---|---|
| A new block starts in a live log (narration, tool row, tile, header, label, answer paragraph) | Opacity 0 to 1, translateY 5px to 0, once | `--glide-dur` 200ms | `--ease-standard` | A repaint mid-glide carries on from where it was | No travel, no fade |
| A call starts | Spinner rotates | 1s linear, infinite | linear | Stops when the row settles | Static glyph |
| A call, agent or group settles; an agent's latest step changes | Icon or text swap | none | none | n/a | same |
| Click a summary, live, parallel or coalesced row | Panel height (0fr to 1fr) and chevron rotate | `--duration-standard` 180ms | `--ease-standard` | Retargets from the current height | Instant |
| Press Enter or Space on a row or header | Same, no motion | none | none | n/a | same |
| A parallel group settles | Panel height to 0 after a 1.2s beat | 180ms | `--ease-standard` | Cancelled if the user opens or closes it first | Instant |
| Fold header clicked, or the turn ends and the work folds | Log panel height | 180ms | `--ease-standard` | Retargets | Instant |
| A sentence of narration or answer arrives | Sentence opacity 0 to 1, once. Never across a block, never per letter or word, no caret | `--chunk-dur` 280ms | `--ease-standard` | The turn ending completes the text. The span merges back to plain text when the fade ends | Same pace, no fade |
| Clocks | Text, once a second | none | none | Freeze on settle | same |
| Hover on a row or tile | Background and border colour | `--duration-fast` 120ms | `--ease-standard` | Retargets | Instant |
| Keyboard focus on a tile or header | The ring appears | none | none | n/a | same |
| Hover card opens | Opacity 0 to 1, no travel | 400ms hover delay, then 180ms. Immediate on keyboard focus | `--ease-standard` | Leaving before the delay cancels it | Instant |
| Card moves to a neighbour tile, or reopens within 400ms of a close | Jumps to the new tile | none | none | n/a | same |
| Card closes (leave, blur, Escape, click, scroll, tile gone) | Opacity 1 to 0, then hidden | 180ms | `--ease-standard` | A new open cancels it | Instant |
| Group header click | Chevron rotates right to down, tile panel height 0fr to 1fr | 180ms | `--ease-standard` | Retargets | Instant |
| Group header click | Avatars fade out on open and in on close, and their column width goes 1fr to 0fr so the words after them follow | `--avatar-dur` 150ms, one shot | `--ease-standard` | Retargets | None. Avatars appear and vanish with the state |
| A tile's agent finishes under Still running | Badge and word swap in place, the tile holds | 1.5s hold | none | A repaint keeps the tile for the hold | Same hold |
| The hold ends | Tile fades out, then its row closes up with its 6px gap | Fade 180ms, close 200ms, 380ms in all | `--ease-standard` | Not interruptible. A repaint resumes at the same point | Removed at once |
| A tile leaves while it has keyboard focus | Focus moves to the next tile, else the previous, else the "Worked for" toggle, when the exit starts and the tile goes `inert` | none | none | n/a | same |
| The last tile leaves Still running | The section closes with it, label and 20px top margin included | 380ms | `--ease-standard` | Same | Removed at 200ms |

Keep these rules: no continuous animation except the spinner, and nothing that repaints every frame.

The `walkthrough.json` motion entries that a click, hover or focus starts: `new-block-glide`, `new-tile-glide`, `sentence-fade`, `row-panel-toggle`, `row-hover-tint`, `fold-toggle`, `tile-hover-card`, `header-toggle-open-to-closed`, `header-toggle-closed-to-open`, `still-leaving`, `still-leaving-last`. Rows that no user action starts (clocks, the parallel fold beat, the hold, the spinner) are in the table above and have no entry. Focus rings have no motion, so they have no entry either.

## Sample content and shortcuts

### Made up

All content is sample. Replace it with real data.

- The project is `fixture-repo`. The prompt is "Add rate limiting to the export endpoint. 20 requests a minute per API key, return 429 with Retry-After."
- The turn is a Codex turn: worked for 4m 12s, 17 tool calls in 9 steps, 9 narration lines, one failed command (`bun test test/rate-limit.test.ts`). The final answer text, file names, diffs (+124 −2 over 4 files), test counts (4 passed, 212 passed) and every duration are invented.
- `claude`: the same turn with Claude tool names and "Thought for 3s" rows. `long`: step 1 with 27 reads.
- `parallel`: three calls at once, then two subagents, "Update API docs" (Codex, GPT-5.5, Medium) and "Write rate-limit tests" (Claude, Sonnet 5.5, High), then `bun test` in the background. A Cursor agent "Review the diff" (model "Auto") is invented, and so is its reasoning text.
- The sidebar, composer and header icons are placeholders.

The prototype's words are the agreed words for the group header ("Subagents", "N needs you", "N failed", "Still running", "+N working, M finished", "Show fewer"), the six status words, and the fold header. Keep those. Everything else is sample.

### Shortcuts (what the page fakes)

`prototype.html?state=<name>`, with `&theme=dark` for dark. Add `-pin` to a name to stop the clock.

- Turn scenes: `settled`, `collapsed` (fold closed, so "1 failed"), `live`, `claude`, `long`, `expanded`.
- Subagent scenes: `statuses`, `statuses-closed`, `statuses-folded`, `parallel`, `parallel-closed`, `parallel-live`, `single`, `needs-you`, `many`, `outlived`, `outlived-many`. Aliases: `parallel-outlived`, `parallel-needs-you`, `parallel-many`.
- Hover scenes: `hover`, `hover-failed`. The card is held open for capture.
- Sheets: `sheet-tile`, `sheet-header`, `sheet-card`, `sheet-still-running`. Each shows a 358px phone column beside the 1280 layout. The forced hover and focus copies are not in the tab order.
- `play`: a scripted turn from send to answer. `play-<path>-<step>` (paths `watch`, `fix`, `parallel`) opens that path paused at that step.

What is faked, so wire the real thing:

- Timers stand in for the agent: every call's run time, streaming speed and settle order are scripted. Play runs about 6 times real speed. Scene clocks count from fixed bases, so a capture taken at another time shows other seconds.
- Sheets freeze the clock at 0.
- The page clock reads `performance.now`, not `Date.now`.
- Clicking a tile shows a toast. It does not open a thread.
- The hover card is built from the tile's own data.
- The Parallel variant's two subagent times (1m 12s and 0m 48s) disagree with its note that the first agent finishes first. Play follows the times.

## Departures

These differ from the app's current components or tokens on purpose. Extend the app's components to match. Do not bend the design to fit them.

**System rules proposed**

- **Setting up has a wrench badge.** The app has no setting-up icon: its status look uses the spinner for both Setting up and Running. A static wrench (Lucide's, the path the app's icon set ships) tells them apart, even under reduced motion. The app needs a setting-up glyph.
- **New motion tokens.** `--glide-dur` 200ms (block entrance and row close-up) and `--chunk-dur` 280ms (sentence fade) do not exist in the app. Add them.
- **A 24px avatar with a status badge.** Provider mark at 24px, a 16px badge disc with a 12px glyph, and a 2px cutout ring in the header's background colour (`--background`), overlapping by the badge. Tile avatars are the same mark and badge. The 2px ring is a spread shadow, so it is in `tokens.json`.
- **Tile hover border.** `--control-border` mixed 12% toward ink, so it holds 3:1 against the hover fill in light and in dark.
- **Needs you is the only tinted tile.** Primary border and 7% fill (light #f3f0e9, hover #efe8da; dark #100a00, hover #1b1100), plus an inset 1px primary ring that thickens the border to 2px without changing the tile's size. The dark fill is mixed in sRGB. Mixed in oklab it came out black.
- **Running is blue in the hover card only** (`--info`). The tile's own spinner stays ink and the header count stays muted.
- **Hover card elevation.** It uses the app's `--elevation-popover` in light and dark. In dark the shadow is near-invisible on the black page, so the card relies on its border there.

**One-offs**

- **The header time sits one chevron-width left of the tiles' time column.** The chevron is the last column, so the time cannot share it. The header has 8px of right padding (6px at 390), so the time ends about 22px inside the tile edge, where the tiles' times end 13px inside. Accepted.
- **`--avatar-dur` 150ms.** The avatar fade in the group header. No app token is that length.

**Designer picks that change an existing pattern**

- The title underline on tile hover is gone. The fill and border carry hover, and the whole tile is the target.
- The group header's keyboard ring is outset by 2px. An inset ring cut the first letter of "Subagents".
- The "+N" tile expands in place and becomes "Show fewer", because there is no roster screen to open yet.

## Open questions

- **No model or effort on touch.** At 390 there is no hover card, so model and effort show only in the accessible name. A tap card or line 2 could carry them. The user accepted the current state. Decide before building the narrow layout.
- **The card covers the next row.** It opens below the tile and covers the next tile or narration line while hovered, and closes on leave. It copies the app's sidebar preview, which the user asked for. Not changed.
- **The header time is one chevron-width left of the tile time column** when the group is open. Accepted, see Departures.
- **The group time is unverified.** It is the wall clock since the first agent started, so it can read longer than any tile under it (2m 11s over a 2m 4s tile). It is right by that rule. Check that readers do not doubt it. Confirm with real data.
- **Avatars carry state in 12px glyphs.** Setting up (wrench) and Running (spinner) can read close at 1x. They were checked in 3x crops, not on a real display. A hidden agent past the fifth ("+N") shows no state unless it needs you or failed.
- **Avatar overlap.** A mark can lose its lower left corner to the previous badge's ring.
- **At 390, "6 statuses" ends at one avatar and "+5"** when both words show. There is no room for a second avatar.
- **A lone settled agent is a tile, two or more are a header.** When a second agent settles, the log changes layout in view above the answer.
- **Dark borders.** Card and tile borders sit close to the black page, because they are the app's own tokens. The needs-you fill, ring and word carry the state. The others lean on the border and the word.
- **Reasoning frequency is assumed.** The design plans for one reasoning segment per tool call on Claude turns. That is a guess, because the seeded database holds none. Check it against real Claude turns.
- **Faked.** Opening a thread (a tile click only shows a toast), and the app moving focus when a tile leaves (the prototype moves it by script). Build both for real. Cursor "Auto" model and its reasoning text are invented.
- **Fonts.** The licence text for the two OFL fonts is not bundled here. Use the app's own copies.
