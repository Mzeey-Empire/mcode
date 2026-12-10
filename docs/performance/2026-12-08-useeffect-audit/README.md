# useEffect freeze audit, 2026-12-08

Revision: `2a7e92c2e` on `perf/audit-useeffect`.

The UI freezes. This audit checks whether `useEffect` and `useLayoutEffect` cause it.

## Status

- **Effects reviewed:** all 512 production effects in `apps/web`, in 243 files. The review found 27 issues; 2 were high.
- **Profiling:** done for streaming (100 and 1,000 messages, plus a CPU-profiled run) and for the sidebar. Subagent detail and composer typing are not measured. See [Long-task attribution](#long-task-attribution-streaming-workload-cpu-profiles).
- **Trail:** [playbook.md](playbook.md) and [decisions.tsv](decisions.tsv).

## Measured results

These runs used the repaired harness on revision `131981f1d`, in Electron with a profiling build. Hardware acceleration was off. All runs passed the correctness gate unless marked otherwise. Machine: i7-12700, 20 cores, Windows 11, with other agents running at the same time.

| Suspect | Workload | Result | Verdict |
|---|---|---|---|
| `MessageList.tsx:538` rows layout effect | `streaming`, 100 messages, 5 samples | `vlistRows` per token: median 4.7 ms, p95 7.5 ms, max 15.3 ms. A token takes 18.7 ms end to end (200 tokens in a median 3,733 ms). | NOT VERIFIED against the playbook rule, which counts main-thread time inside long tasks; this run measured elapsed time per token. It takes about 25% of each token, and its slowest call was 15.3 ms. |
| same | `streaming`, 1,000 messages (temporary edit, not committed), 5 samples | `vlistRows`: median 6.1 ms, p95 8.7 ms, max 13.7 ms. A token takes 25.9 ms end to end (median 5,179 ms). | It grows slowly with thread length: 10 times the messages took 1.3 times the time. It explains 1.4 ms of the 7.2 ms extra per token. The other 5.8 ms is not attributed, because the harness saves CPU profiles for sidebar workloads only. |
| `sidebar-motion.ts:111` `domVisibleKeys` | `sidebarStream`, 500 threads, 5 samples | 0.5 ms in a 3,741 ms CPU profile (`useSidebarMotion` also 0.5 ms). Sidebar commits: p95 5.5 ms. | NOT VERIFIED |
| `SubagentDetailTab.tsx:128` projection | `subagentDetailExpand` | The fixture seed works now. In all three attempts the worker then timed out in `page.waitForFunction` (30 s), or the page closed. | INCONCLUSIVE: more harness drift in the workload's UI waits |
| `useComposerFormController.ts:582` draft persist | none | No typing workload exists in the harness. | INCONCLUSIVE |
| `useFileAutocomplete.ts:372` | Bun microbenchmark | 0.7 ms at 4,552 files and 6.3 ms at 50,000 files | Probably not the cause (Bun benchmark only) |

**Long tasks (found by the trail review):** every streaming sample has two back-to-back long tasks. At 100 messages they last 93 to 281 ms, then 53 to 67 ms. At 1,000 messages they last 160 to 202 ms, then 69 to 84 ms. This is the freeze-shaped signal, and nothing has attributed it yet. Each pair comes at the start of a sample, so the likely cause is switching to the fixture thread and mounting its messages, not per-token streaming. That is an inference. Attributed below: they come from the thread switch.

**Caveats:**
- The streaming workload now sends 200 complete paragraphs, waiting for each one to render before sending the next. Ordinary streaming sends partial paragraphs.
- The `userAwayPreserved` check can pass before the away token renders: the Jump to latest pill already exists, and the away token has no paragraph break, so it never shows on screen. The check is weaker than intended.
- The 1,000-message run used an uncommitted edit (`makeMessages(threadId, 1000, "stream")`), and the harness does not assert the message count.
- The `@` search figure comes from a throwaway Bun benchmark, not an Electron keystroke measurement.

## Long-task attribution (streaming workload, CPU profiles)

Run `u6-streaming`: 5 samples, each with a CPU profile (`.dev/verification/performance/u6-streaming-traces/`), correctness passed. The profiler adds overhead: the long tasks measured 176 to 288 ms here, against 93 to 281 ms without it.

The longest task in every sample is one synchronous React render and commit, scheduled from a microtask. It happens when the sample switches to the fixture thread and mounts its 100 messages, before the first token streams. So **this is the thread-switch freeze, not a streaming freeze**. Every switch to a thread in the real app runs the same path.

| Inside the longest task (ms; inclusive, so rows overlap) | s0 | s1 | s2 | s3 | s4 |
|---|---|---|---|---|---|
| Whole busy span | 140 | 271 | 286 | 236 | 288 |
| React render (`renderRootSync`) | 65 | 121 | 122 | 110 | 131 |
| Layout effects (`flushLayoutEffects`) | 48 | 98 | 96 | 78 | 97 |
| ↳ `MessageList` rows effect: `applyPosition`, including its `scrollTo` forced layout (`virtual-viewport.ts`) | 22 | 47 | 48 | 39 | 46 |
| ↳ `MessageList` rows effect: `setRows` | 13 | 30 | 28 | 25 | 29 |
| ↳ `useMoreBelow` measure, which reads `scrollHeight` (`thread-overview/overview-card.tsx`) | 17 | 34 | 27 | 22 | 30 |
| ↳ `SidebarList` `publishRows` layout effect | 11 | 24 | 22 | 19 | 22 |
| Passive effects | 13 | 27 | 28 | 25 | 28 |
| Garbage collection | 7 | 12 | 26 | 12 | 18 |

**Verdicts under the playbook rule** (20% or more of long-task time):
- **Layout effects as a group: VERIFIED**, at 34 to 36% of the longest task in every sample.
- **`MessageList.tsx:538` rows effect: VERIFIED on thread switch.** `applyPosition` alone is 16 to 17%, and `setRows` adds more. It runs `setRows`, then forces layout with `scrollTo`, then reads `getBoundingClientRect`, all before paint. During streaming, by contrast, it stays under 16 ms per token (see above).
- **`useMoreBelow` (overview card): NOT VERIFIED alone** (8 to 12%), but it is a forced layout inside the same task. The code review missed it.
- **`SidebarList` `publishRows`: NOT VERIFIED alone** (8 to 9%).
- **React render: VERIFIED** (44 to 47%). That is component work while mounting 100 messages, not effects.

**Bottom line:** the freeze people feel is most likely the thread switch. That is one 100 to 290 ms block of render plus layout effects, about a third of it from layout effects that force layout before paint. Long threads make it worse. Streaming adds steady per-token cost on top but no long tasks.

## Harness repairs (committed on this branch)

- `61b34ddc6`, `131981f1d`: the subagent fixture now writes through the synchronous `*Store` classes and `CanonicalAgentStore`. The server split writers out of the Repo classes and `CanonicalAgentBoundary`.
- `a0a60c362`: the harness starts the runtime with `--wait`. Without it, the harness checked readiness once, straight after spawn.
- `14d1f4b7c`: the streaming workload ends every token with a paragraph break, because `DeltaBlock` reveals only finished paragraphs. It also looks for the Jump to latest pill.
- `19b3ab7f2`: `userAwayPreserved` accepts the Jump to latest pill, because #2042 removed "New messages below". The scroll-position assertion is unchanged.

Still broken: `subagentDetailExpand` UI waits time out. Cold Electron starts sometimes miss the 60 s wait for the CDP endpoint, and a retry usually passes.

## High: likely freeze causes (from code review)

| Where | Trigger | Cost | Fix direction |
|---|---|---|---|
| `apps/web/src/features/conversation/messages/MessageList.tsx:538` | Every streamed token. `streamingText` is a dependency of the `items` memo in `useMessageListItems.ts`. | A layout effect maps every row to an estimated height and calls `view.setRows` before paint. The cost is O(rows) per token, so long threads stream slower. When the reader is scrolled up, it also calls `getBoundingClientRect` twice. | Skip the rebuild when the row keys and heights are unchanged, or patch only the streaming tail row. |
| `apps/web/src/features/conversation/composer/draft/useComposerFormController.ts:582` | Every keystroke | Each keystroke saves the draft with no debounce. The zustand `persist` store turns every stored draft into JSON and calls `localStorage.setItem` synchronously. The sidebar's draft model (`use-sidebar-model.ts:107`) recomputes. | Debounce the save to about 300 ms of idle time. Flush it on owner change, blur and unmount. |

## Medium: wasted work on warm paths

### Conversation and composer

- `useComposerFormController.ts:582` + `:704`: on the first keystroke of a new-thread draft, the owner key changes from `new` to `draft:<id>`, so the restore effect at 704 runs about 8 `setState` calls in 2 to 3 extra render passes.
- `composer/ComposerProviderNoticeSurface.tsx:40`: a capture-phase `scroll` listener on the always-mounted composer calls `getBoundingClientRect` on every scroll anywhere in the app, including streaming auto-scroll. Attach it only while a notice shows, and throttle it to one call per animation frame (rAF).
- `messages/ChatView.tsx:264`: on every thread switch, a layout effect calls `webFrame.getResourceUsage()` before paint. Above 20 MB it calls `webFrame.clearCache()` while the new conversation mounts. Move this to idle time.
- `messages/selection/SelectedTextCommentMarkers.tsx:126`: on every scroll frame while the thread has a selected-text comment, it reads layout and sets a fresh layout object, which re-runs the range-rect query per comment.
- `composer/execution/useComposerExecutionTarget.ts:121`: the whole `activeThread` row is a dependency, so any row update resets the user's branch-target choices and fetches the worktree list again.
- `components/chat/FileTagPopup.tsx:83` and `:190`, `SlashCommandTray.tsx:89`: an effect resets the selected index after each keystroke (two renders per keystroke), then `scrollIntoView` runs on each new `items` array.

### Layout, resize and scroll

- `components/diff/CommitFileList.tsx:121`: `useLayoutEffect(measure)` has no dependencies and reads `scrollTop`, `clientHeight` and `scrollHeight` after every `CommitSheet` render, including every keystroke in the commit message.
- `components/panels/shell/PanelTabStrip.tsx:328`: each ResizeObserver tick sets a fresh fit object, so the strip re-renders even when the fit is unchanged. Three strips are mounted.
- `features/preview/surfaces/PreviewPanel.tsx:131` (and `WebRuntimePreview.tsx:354`): `setViewportCanvasBounds({width, height})` has no equality bail-out, so the whole preview tree re-renders once per frame during a drag.
- `features/preview/surfaces/PreviewWebview.tsx:359`: during a resize, the layout effect recreates the ResizeObserver and window listener every frame and forces a layout read.
- `features/preview/surfaces/WebRuntimePreview.tsx:368`: `pageState` in the dependencies recreates the observer on every page-state snapshot (web runtime only).
- `components/sidebar/SidebarResizeSeam.tsx:11`: the window `resize` handler sets state on every event with no rAF throttling.
- `hooks/useHorizontalScrollEdges.ts:20`: sets a fresh edges object on every scroll of the composer's attachment strip.
- `features/pull-requests/surfaces/usePullRequestHeadCollapse.ts:39`: on every scroll frame, the scroll handler resizes `head`. That change triggers the ResizeObserver, which measures every child of the root again. Each scroll event also runs `querySelector` twice.
- `features/preview/surfaces/BrowserActingOverlay.tsx:65`: on every agent pointer event, a layout effect runs `querySelectorAll` and reads layout, then sets fresh position state.
- `components/panels/plan/PlanCommentLayer.tsx:68`: every plan-editor keystroke dispatches a CodeMirror transaction, even when there are no comments.

### Data and IPC

- `hooks/useReviewState.ts:41`: each `diffRevision` change starts a git probe of about six processes, with no debounce. The file's own comment says these block the server loop on Windows. `useFilesData.ts:12` already debounces the same signal by 500 ms.
- `features/subagents/detail/SubagentDetailTab.tsx:171`: refetches this subagent's detail on any sibling subagent's change, because the revision covers the whole roster.
- `features/preview/automation/BrowserAutomationHost.tsx:1290`: depends on the `liveTargets` Map's identity, so every tab change fires up to 64 `describeTarget` IPC calls.
- `features/projects/ProjectsView.tsx:51`: the list arrays are recreated on every keystroke, so `enrich(visibleIds)` runs again and ids that failed are never cached. The call also has no `.catch`.
- `components/ui/file-type-icon.tsx:30`: an async icon lookup makes every icon render twice and show the fallback icon for one frame, per row.
- `features/terminal/surfaces/TerminalSearchShelf.tsx:410`: every keystroke runs an xterm `findNext` over the whole scrollback, with no debounce.
- `app/App.tsx:461` (with `:363`): App reads the navigation history store without a selector, so every navigation renders App twice.
- `features/pull-requests/surfaces/PullRequestCode.tsx:212`: paging review comments renders the whole Code surface once per page.

### Bugs found along the way (not performance)

- `features/pull-requests/surfaces/PullRequestForkDialog.tsx:345`: the 30 s detail refresh runs `prepare` again, which can drop the typed prompt and make Cancel restore the wrong thread.
- `useComposerExecutionTarget.ts:121`: see above; the branch-target choices reset.

## Leads outside effects

| Lead | What it does | Result |
|---|---|---|
| `components/chat/useFileAutocomplete.ts:372` (`filterMentionSuggestions`) | Builds a suggestion object for every workspace file on each `@` keystroke. | Probably not the cause in normal repos (not measured in Electron). Benchmarked in Bun on this repo's file list: median 0.68 ms at 4,552 files, 2.6 ms at 20,000, 6.3 ms at 50,000 (max 12.4 ms). This is a microbenchmark outside Electron, so it only gives the order of magnitude. |
| `features/projects/sidebar/sidebar-motion.ts:111`, called at `:215` | `domVisibleKeys` runs `querySelectorAll` and `getBoundingClientRect` on every row during render, each time the sidebar model's identity changes. This forces a layout during render. | Not measured. |
| `features/subagents/detail/SubagentDetailTab.tsx:128` | `projectCanonicalMessageList` rebuilds the child's whole message list on every `canonicalState` change, only to find the first user message. | Not measured. The harness workload `subagentDetailExpand` measures only opening the tab, not keeping it open while the subagent streams. |

## Profiling attempt

The command was `bun run perf:frontend --runtime electron --mode profiling --cpu-profile`, after `bun run agent:setup`. All three runs failed in the harness, before taking any measurement:

| Workload | Failure |
|---|---|
| `sidebarStream --sidebar-threads 500` | `Electron CDP endpoint did not become ready within 60 seconds` |
| `subagentDetailExpand` | Fixture seed crashes: `TypeError: undefined is not an object (evaluating 'this.writer.execute')` at `apps/server/src/features/projects/persistence/workspace-repo.ts:17`, called from `scripts/perf/subagent-detail-fixture.ts:127`. The fixture script is out of step with the server's dependency injection. |
| `streaming` | 5 of 5 samples rejected: "streaming did not visibly commit 200 updates", "streaming content did not commit to the rendered response". The injected stream no longer reaches the screen. |

The first run, right after `agent:setup`, also failed with "The worktree runtime did not become ready". The runtime was still starting; it came up afterwards.
