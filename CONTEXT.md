# Context: Mcode Glossary

Domain terms and their relationships.

## Providers

### Provider
An external AI agent backend a thread runs against, installed for the user rather than for a workspace. Providers include Claude, Cursor, Codex, Gemini, OpenCode, Devin, and GitHub Copilot.



### Default provider
The provider used for new threads when the user does not pick one explicitly. Set globally in user settings.



### Utility provider
The provider used for short app-initiated completions, such as drafting pull request text and summarising a diff. It may differ from the default provider; handoffs never use it.



### Session runtime
The per-provider owner of persistent session processes and their lifecycle. Evicting an idle session releases its process without deleting the thread or its saved conversation.



### Provider reattachment
Restoring observation and control of the same still-running Provider thread and turn after transport loss, without creating a new turn.



### Same-turn recovery
Provider-native continuation of an existing turn with the same turn identity and preserved execution history, without a new user message.



### Replacement turn
A fresh attempt when same-turn recovery is unavailable. Retry replays an errored request; Resume continues interrupted work using native continuity or selected history in a fresh session. Either can repeat effects from the earlier attempt.



### Protocol adapter
The provider-specific boundary for starting, observing, interrupting, and closing sessions.



### Provider runtime event
A provider-to-server event that can include provider-native evidence needed for server-side interpretation.



### Agent event
A provider-neutral event used by the server and renderer to represent a turn's visible progress, such as text, tools, lifecycle, and errors.



## Workspaces and worktrees

### Platform command
A Project action's default script and optional operating-system overrides. Mcode resolves one script for the current system and runs it from the Thread's checkout root with the Project's configured terminal and normal environment.



### Workspace
The top-level container of threads, anchored to one local repository or folder. Project is its user-facing name. Threads in its worktrees still belong to that workspace.

_Avoid_: using "project" in code or schema; reserve it for user-facing copy.

### No project
A thread started without a selected project, backed by a hidden app-owned folder rather than a git repository. Forks and delegated threads share that folder. Moving one thread into a project leaves its siblings behind.

_Avoid_: "chat" for these threads; they are threads like any other.

### Project icon
The small image that identifies a project in the sidebar, the new-thread breadcrumb, and the project chooser.

_Avoid_: "favicon" for the general idea; a favicon is only one source.

### Worktree
An isolated git checkout under a workspace. It is not one-to-one with a thread: threads can share an existing worktree or run directly in the main checkout. Cleanup must account for every active thread sharing it and preserve checkouts outside the sandbox or on the default branch.



### Branchless worktree
A worktree that has no named branch yet. It starts from a selected base branch and lets the thread run in isolation before the user decides whether the work needs a branch.

_Avoid_: Headless worktree

### Start from origin
An option for New worktree mode that fetches the selected branch from origin and starts a branchless worktree at that remote tip.



### Thread checkout state
The thread’s current git position: a named branch or a branchless checkout with a base and current commit. A display label is not evidence of checkout state.

_Avoid_: Treating HEAD as a branch name

_Avoid_: Treating `HEAD` as a branch name

### PR-able thread
A thread the app can open a pull request from. A thread is PR-able only when it runs in an isolated worktree on a named branch; direct-mode and branchless worktree threads are not PR-able yet.



## Composer

### Composer mode
The mode the composer is in when the user creates a new thread, determining whether the thread runs against the workspace's main checkout or against a worktree, and whether that worktree is new or pre-existing.



### Direct mode
Composer mode where the thread runs against the workspace's main checkout. No isolation: file edits affect the user's primary working directory and current branch.



### New worktree mode
Composer mode where the thread provisions a fresh git worktree from a selected base branch without requiring the user to name a new branch first.



### Existing worktree mode
Composer mode where the thread attaches to a worktree that already exists. Enables multiple threads to share one worktree, such as follow-up work on the same branch without re-creating the directory.



### Composer session
The draft and execution choices owned by one composer context. Switching threads saves the outgoing session and restores the incoming one together, rather than mixing their drafts or settings.



## Interaction modes and composer capabilities
Build and Plan remain mutually exclusive provider behaviors. The composer presents Build as the default and Plan as an attachable capability.



### Plan mode
A thread state where the agent produces a structured plan instead of executing changes.



### Build mode
The implicit default where the agent performs the work: editing files, running tools, and making changes.



### Goal capability
A standing objective attached before the next turn. It belongs to the provider runtime rather than an ordinary conversation message.



## Model configuration
Per-thread settings that configure *how* the agent runs the model. None of these are "modes" in the interaction-mode sense — they're configuration axes that compose with whatever interaction mode is active.



### Permission mode
The thread’s policy for which actions need user confirmation. It composes with interaction mode and model choices rather than defining the task the agent performs.



### Context window
The amount of conversation a model can consider at once, determined by the provider and model. It constrains handoff selection and compaction.



### Reasoning level
The thread’s choice of model reasoning effort. It composes with interaction mode rather than replacing Build or Plan.



### Orchestration mode
The thread’s choice of ordinary or proactive agent orchestration. Availability depends on the provider and model.



## Chat threading

### Thread
A single chat conversation between a user and an AI agent. Threads belong to workspaces and run against a provider.



### Open thread / closed thread
The user's own mark on a thread. A user closes a thread when they are done with it, and the sidebar's scope bar splits threads into Open and Closed.



### Thread conversation residency
The renderer's single client authority for a selected Thread's conversation. It activates and revalidates the selected transcript, retains inactive transcripts within a bounded cache, routes pagination and prefetch work, and routes refresh work.



### Fork (verb), forked thread (noun)
Branching a conversation from a specific message into a child thread. It differs from creating a git branch in the same thread.



### Parent thread / child thread
The pre-existing thread a fork is created from is the **parent**. The newly created thread is the **child**.



### Fork anchor
The specific message in the parent thread that a fork is created from. Has a **role**, either user (forking from your own message; intent is "retry") or assistant (forking from the agent's reply; intent is "follow up about what was just said").



### Create branch
Creating and switching to a named git branch in the current checkout. The thread and worktree stay the same; this creates no child conversation or handoff.



## Chat lifecycle

### Setup gate
The Thread-owned decision that holds the first Turn while startup actions run in a worktree.

_Avoid_: Setup status

### Setup attempt
One frozen, ordered sequence of startup actions for a Thread. The attempt records its state and failed action id; the startup step holds action ids, script hashes and run ids.

_Avoid_: Setup gate, Setup run status

### Startup action
A Project action marked **Run on startup**, run before the first Turn of a Thread starting in a worktree.
An action can hold Setup until it exits or run alongside the agent after its release condition passes.

### Fix Thread
An ordinary Thread that repairs a failed Setup on the original Thread's worktree, using its provider and execution settings.
It appears in the sidebar, skips Setup with the `fixing-setup` reason, and starts with the failed command and that attempt's output.
Its relationship to the original Thread is repair provenance, separate from fork lineage and delegation.



### Turn
One round of agent execution within a thread. A user request, provider, or child can trigger it; attempts may change without changing the turn identity.



### Turn attempt
One provider dispatch within a Turn. A transient retry starts another attempt but keeps the same Turn identity.

_Avoid_: Retry turn

### Tool call
One action the agent asks its provider to execute, such as reading a file or running a command. A sub-agent call is a tool call whose work belongs to a child conversation.



### Sub-agent thread
A child conversation that does work for the current Thread and is reached through its parent's sub-agent view, never through thread lists.



### Sub-agent call
The parent-turn action that creates or contacts a sub-agent thread. It stays running until the child reports back; dispatch completion alone does not prove the child finished. Parent identity comes from provider evidence, never name heuristics.



### Coordinator thread
A thread that assigns work to one or more delegated threads. Mcode notifies it when a delegated task finishes, fails, or needs an answer, so it does not poll.

_Avoid_: Parent agent, orchestrator session

### Delegated thread
The cross-provider [[Sub-agent thread]] a Coordinator thread starts through [[Delegation]].

_Avoid_: Delegate thread, child session

### Thread delegation
The durable assignment and relationship between a Coordinator thread and a Delegated thread.

_Avoid_: Conversation fork

### Delegation
Assigning work from a coordinator thread to a sub-agent with its own execution context. Delegation cannot grant broader permissions than the coordinator has or target the coordinator itself.

_Avoid_: Thread control, Internal thread control, sub-agent control, Provider
subagent API

### Thread launch
The creation of an ordinary top-level Thread, with an explicit Workspace choice, for work the user wants as its own conversation.

_Avoid_: Delegation, Thread control

### Paired external integration
An external integration paired with Mcode that finds, creates, reads, sends work to, and stops Threads.

_Avoid_: Paired external thread control, unrestricted MCP access

### Message origin
The durable source of an inbound user-role Message. A Message comes from the composer, another Thread, or a legacy row created before origin was recorded.

_Avoid_: Message author type

### Text delta
A streaming text chunk emitted by the provider as the agent types its output. Many text deltas accumulate during a turn.



### Reasoning block
The model’s thinking, distinct from narration and the final response. It remains a separate, inspectable part of the timeline and does not supply the live activity label.



### Narration segment
A contiguous passage of assistant text accompanying work within a turn, distinct from the final response and from reasoning.



### Final response
The assistant’s user-facing reply for a turn, distinct from narration and reasoning. A final-looking response alone does not prove that the provider has ended the turn.



### Streaming checkpoint
A server-owned durable record of user-visible output accepted during an unfinished turn.



### Message
A persisted unit of conversation in a thread, ordered by sequence and carrying a user, assistant, or system role.



### Conversation page
One window of messages and their narrative loaded together. Loading it uses a fixed number of queries regardless of how many turns it spans; paging back uses the same boundary.



### Streaming vs settled rendering
Two views of the same agent text: incremental presentation while it arrives and complete Markdown after it settles. They should converge to the same visible result.



### Turn outcome
How a turn ended, as one of four mutually-exclusive states: **completed** (the agent finished its work normally), **cancelled** (the user, or Mcode itself, explicitly stopped the turn), **interrupted** (infrastructure or a process disappeared before a terminal outcome, or a provider usage limit paused work the user can resume once it resets), or **errored** (a known terminal provider or turn failure).



### Thread attention
Server facts combining a live wait, the last settled turn outcome, and a seen marker.



### Needs you
A live condition waiting for the user's input, such as an approval. Viewing the thread acknowledges settled outcomes but does not resolve the pending request.



### Activity time
The last time work happened on a thread: when a turn was admitted or settled. It only moves forward.

_Avoid_: Updated time, which also moves on metadata writes; recordable
activity, which describes a single turn

### Older
The sidebar section for open threads older than the user’s chosen activity threshold.

_Avoid_: Archived, stale

### Recovery incident
The exact set of active turns that one backend restart interrupted. The server creates the incident at startup and stamps each affected turn with its identity, as provenance only.

_Avoid_: Interrupted-turn history, recovery error list

### Terminal proof
Authoritative provider or system evidence that confirms one [[Turn outcome]]. A final-looking assistant response is not terminal proof.

_Avoid_: Final response

### Empty turn (recordable activity)
A turn with no user-visible assistant text. Tools, reasoning, hooks, or meaningful lifecycle activity may still make it worth recording.



### Transient failure (auto-retry)
A turn failure that a second attempt would plausibly clear — a stale pooled session, a subprocess spawn race, a brief network blip — as distinct from a fatal failure that will recur.



### Turn revert
Puts the files a finished turn changed back to their state before that turn, using the turn's snapshot.

_Avoid_: rollback, undo turn, checkpoint restore

### Revert receipt
The timeline row a turn revert leaves where it happened, such as "Reverted Turn 3 · 7 files".

_Avoid_: revert message, revert toast

## Handoff

### Handoff
A deterministic, budgeted selection of stored conversation history delivered with the next turn.



### Scoped pre-grant
A one-shot permission to read one exact file during one turn, such as the plan file supplied to an implementation turn.



## Budgeted transcript selection
Choosing whole stored conversation items that fit the incoming provider’s budget, preserving order and roles. Recent messages take priority. The new request is never shortened to make room; selection fails if even its preamble cannot fit.



## Handoff delivery
Historical context prepended to the next provider input, clearly separated from the new request. The saved handoff document is an audit copy, not a file the provider must open.



## Provider capabilities

### Native session continuity
Each provider keeps its own native session identity and last-seen message sequence on the thread.



### Per-turn input cap
The maximum input a provider accepts in one turn. Handoff selection must respect it as well as the context budget.



### Goal support
The ability to set, inspect, and clear a standing **goal**: a thread-scoped completion condition exposed through /goal.



## Server runtime

### Thread-scoped push
The routing rule for server-pushed events: a client declares which threads it is watching, and an event carrying a thread id is delivered only to clients subscribed to that thread.



### Grace period
The countdown between the last client session disconnecting and the server shutting itself down.



### Busy (server)
The server is busy while any agent turn is in flight or any integrated terminal is running.



### Git executor
The single module that owns running git as a child process on the server: asynchronous execution, queueing per repository, timeouts, and caching of repeated repository-discovery results.



### Snapshot dirtiness gate
The short-circuit inside turn-snapshot capture: when the working tree is clean, the snapshot ref resolves from HEAD with one cheap status check instead of staging the whole tree; when dirty, capture behaves as before.



## Internal / hidden state

### Internal message
A persisted message excluded from ordinary visible conversation. Current handoff history travels inline to the provider rather than in a hidden first system message.



### Provenance metadata
The record of the source and omissions of selected handoff history. Current handoffs keep it with the saved document; separate sidecars belong to legacy handoffs.



## Related but distinct

### Cross-provider switch
A send to a different provider continues the same idle thread with its existing messages and worktree.



### Compaction
A separate mechanism that summarizes a thread's older turns into a single compact summary stored on the thread itself, used to keep long threads within their own provider's context window.



## Pull request review

### Pull request inbox
The workspace-level surface that gathers pull requests the user authored or was asked to review across connected repositories.

_Avoid_: PR tab, Review tab

### Pull request review
The read-and-respond workflow for one remote pull request: inspect its summary, conversation, checks, and code changes, then optionally submit a review.

_Avoid_: Checkout

### Remote effect
The named GitHub change a Pull request mutation would make: post an issue comment, submit a review, change readiness, close, or merge.

_Avoid_: Action, when it hides what would change

### Review draft
A session-local inline comment, thread reply, or overall review body tied to one base and head snapshot.

_Avoid_: Pending review, which is a provider-side object used only during submission

### Change stack
The complete set of changes proposed by a pull request, viewed as one reviewable unit across its summary, timeline, checks, comments, commits, and file diffs.

_Avoid_: Diff, when referring to the whole pull request

### Review worktree
An isolated local worktree created from a pull request's head branch so the user can ask an agent to inspect or modify the proposed changes.

_Avoid_: Checkout, pull into a worktree

### Review task
The thread created to work on a pull request's Review worktree. It carries the pull request as its starting context and follows the normal thread lifecycle after creation.

_Avoid_: Pull request thread

### Review Change Stack
The local continuation action that creates or reuses a Review worktree and Review task for a pull request.

_Avoid_: Checkout, Submit review

### Pull request mutation
An explicit remote write against one pull request: post a comment, submit a review, change draft or ready state, close, or merge.

_Avoid_: Action, when the remote effect is the important distinction

### Mutation outcome unknown
A pull request mutation result used when GitHub may have accepted a write but the response did not establish the outcome.

_Avoid_: Failed, which states that the write did not happen

## Thread overview

### Overview
The thread’s re-orientation surface: its purpose, progress, checkout, plan, and next actions. It helps the user resume without reconstructing the transcript.



### Recap
A short AI-generated one-line "what you're working on" for the active thread, shown at the top of the [[Overview]].



### Re-orientation
The moment a user returns to a thread and needs to remember what it is about. In Mcode this is broader than terminal focus: it includes the app regaining focus, the user switching back to a thread, and opening the thread's [[Overview]].



## Right panel

### Right panel
The surface docked to the right of the chat, hosting typed tabs such as Browser, Terminal, Review, Plan, and Files.



### Tab availability
Whether a right-panel tool can be used for the selected thread. Availability is distinct from whether its panel is currently visible.



### Plan tab
The right-panel tab that shows a thread's plan as a read-only document. Its header names the viewed version, such as "v2 Codex", and lists every version.

_Avoid_: Scope tab

### Task tab
The right-panel view of the thread’s task and coordination context. It belongs to the selected thread rather than to the workspace as a whole.

_Avoid_: Task bubble, Scope task list, Task row

### Terminal tab
The right-panel view of a shell session. Switching or hiding the view does not end its server-owned shell.



### Action terminal
A terminal that runs a Project Action's resolved script, then opens a fresh interactive shell in the same folder.



### Cleanup action
A Project Action marked **Run on cleanup**, run from the worktree before its removal. It differs from a startup action and does not open an interactive terminal.

_Avoid_: Teardown script, cleanup hook

### Terminal scope
The checkout and thread context a shell belongs to. Shell lifetime is distinct from the mounted terminal view.

_Avoid_: Using "thread id" alone when the scope may be a workspace or home.

### Shell session
A running command interpreter tied to one terminal scope. Its lifetime is independent of the terminal view.

_Avoid_: PTY (implementation term), terminal instance (ambiguous with the view).

### Active shell
The shell session represented by the selected Terminal tab. At most one terminal view exists in the app.

_Avoid_: Mounting a view for every open shell (background shells stay
server-side only).

### Terminal view
The renderer attached to one shell’s output and input. At most one terminal view exists in the app; background shells continue server-side.

_Avoid_: xterm (implementation term), conflating with shell session.

### Scrollback
scrollback. The same limit applies on the server (for replay when the terminal view remounts) and in the mounted terminal view.

_Avoid_: Treating scrollback as a client-only display setting.

### Review tab
The right-panel tab that shows code changes. **Dual-scope**: its git-working-tree views (Unstaged, Staged, Commit, Branch) read the **workspace root** and need no thread; its turn views (Turn, All turns) need a thread.



### Commit sheet
The review surface for selecting and committing working-tree changes. Tracked files start selected and untracked files do not. Retrying the same request must not create another commit.

_Avoid_: Commit dialog, Commit-or-push (the old action that asked the agent to commit)

### Files tab
The right-panel view of checkout files. The Files navigator is the tree used within that view; Go to file is a separate search action.

_Avoid_: Files navigator (the changed-files tree inside Review)

### Files navigator
The collapsible file-tree surface within Review, labelled **Files** in the UI. When sourced from a [[Comparison]], it lists only that comparison's changed files and navigates within the same diff.

_Avoid_: Worktree files, Changed files (names for a source, not the surface)

### Comparison
A chosen pair of file states whose difference the user inspects. A turn comparison attributes changes to agent work; a branch comparison uses git refs.



### Turn view
One turn's diff. Its operand either **follows latest**, the default, which moves to each newer turn as it appears, or **pins** one turn.



### Cumulative
A thread's **net effect since it started**, committed *and* uncommitted, as one diff (the turn-snapshot before the thread's first turn → the snapshot after its last).

_Avoid_: "net diff versus base" (that phrasing collides with Branch).

### Since you looked
The [[Cumulative]] diff of only the turns that settled after this visit's seen baseline: the [[Thread attention]] seen marker as it stood when the visit first advanced it.

_Avoid_: Unread changes, new since last visit (the baseline is per visit, not per user).

## Open-in app

### Open-in app
An external application mcode can open the current working directory in: an **editor** (VS Code, Visual Studio, Cursor, Zed), a **terminal** (Windows Terminal, Git Bash, WSL), a **git GUI** (GitHub Desktop), or the system **File Explorer**.



### Default open-in app
The open-in app that the dedicated shortcut and the split button's primary action open without the user choosing from the menu.



## In-app browser preview

### Preview
The Browser surface in a thread’s right panel, shared by the user and agent. It is not workspace-global panel state.



### Browser automation
Provider-neutral agent control of a live Preview tab. Browser automation uses the same page the user can see, so agent actions, page state, and debugging evidence stay attached to one shared browser session.

_Avoid_: a hidden agent-only browser

### Browser automation host
The running Mcode client that makes its live Preview tabs available for Browser automation.

_Avoid_: treating a saved Preview tab record as a live automation target

### Browser controller
The current actor with control of a Preview tab: the user, an agent, or neither. Direct user input, or the Take control pill, takes control from the agent and stops the active Browser automation action.

_Avoid_: allowing agent input to compete with user input

### Browser automation snapshot
A bounded, point-in-time description of a Preview tab for an agent. It can include visible text, interactive elements, accessibility information, diagnostic entries, recent actions, and a screenshot.

_Avoid_: treating a snapshot as a permanent page model

### Browser diagnostic entry
A bounded console or network observation captured from a live Preview tab for agent debugging.

_Avoid_: exposing raw browser debugging protocol traffic to a provider

### Preview annotation
A saved note anchored to part of the Preview page. Every new annotation carries note text.

_Avoid_: treating annotation-bubble styling as the requested page change

### Draft annotation
An unsaved annotation bubble on the Preview page. It has no display number, does not belong to the Preview annotation set, and can become a Preview annotation once it has note text.

_Avoid_: treating draft annotations as sendable annotations

### Annotation display number
The number on a Preview annotation marker. It counts from 1 on each page in creation order, so a page's markers never skip a number because of notes on other pages.

_Avoid_: treating the display number as the annotation identity

### Preview annotation snapshot
One marked screenshot per annotated page, not per annotation. It is the page's viewport as the user last saw it with every note on that page drawn on it, each box carrying that note's number.

_Avoid_: capturing a separate screenshot for each annotation

### Preview page identity
The normalized page target used to decide where Preview annotations appear. It ignores fragments, query order, and tracking noise while still separating distinct page states such as different product or route parameters.

_Avoid_: exact raw URL matching for annotation visibility

### Preview annotation set
The saved Preview annotations waiting to be sent with the next user message. Each annotation is displayed only on its saved Preview page identity; the set remains available when Preview navigates elsewhere, Design mode exits, or the page refreshes.

_Avoid_: clearing saved annotations before send success

### Annotation bundle
The structured set of notes one message carries, with one Preview annotation snapshot per annotated page.

_Avoid_: showing each annotation snapshot as a separate composer attachment

### Annotation payload
The structured information sent to the agent for an Annotation bundle. It pairs each Preview annotation with its display number, page context, target context, note text and snapshot.

_Avoid_: relying on screenshots alone for annotation intent

### Preview annotation mode
The Preview state where the user creates and edits Preview annotations. The UI labels this state **Design** and turns the toolbar button amber; the product concept is annotation because the notes are sent as page-specific change requests.

_Avoid_: treating Design as a separate interaction mode

### Preview rendering host
The owner of a preview tab’s live page, independent of whether its panel is visible.



### Preview tab
One navigable page within the preview, belonging to a thread. A thread can hold several tabs; exactly one is the active tab at a time.



### Active tab
The preview tab currently shown to the user. The other tabs in the thread are background tabs.



### Panel visibility
Whether the preview panel is currently in view. When the user collapses or navigates away from the preview, the panel is **hidden** even though its tabs still exist.



### Warm tab
A preview tab that holds a live page in memory and is instant to view. Background warm tabs keep their page intact (scroll position, form input) but are throttled while not in view.



### Cold tab (discarded tab)
A preview tab reduced to placeholder information - its title, URL, and favicon - with its in-memory page released to reclaim memory.



### Tab discard
Demoting a warm tab to cold to save memory. The inverse - showing a cold tab again - is **re-warming**, which reloads the page.



### Preview page state
The status of a preview tab's page from the user's point of view: **loading**, **loaded**, **error**, or **discarded**.



### Preview error state
The page state shown when a tab fails to display a live page: the site is unreachable (network or TLS failure), the server returned an HTTP error (404, 500, and similar), the local file is missing, or the page crashed.



## App-side extensibility
Three end-user-facing extensibility surfaces inside the running Mcode app. md); the entries here refer to the runtime, user-facing version only.



### @ mention
A composer reference inserted from the @ mention picker. Mentions are typed and rendered as highlighted references in the composer and user transcript: a file mention references a workspace file, while a sub-agent mention requests a provider agent for part of the turn.

_Avoid_: treating every @... string as a file path.

_Avoid_: treating every `@...` string as a file path.

### Selectable provider agent
A provider-defined agent offered through the @ mention picker. The list may combine provider-returned registrations with standalone agent definitions, but Mcode does not invent provider-internal built-ins that the provider did not return.

_Avoid_: Sub-agent run, built-in agent

### Provider catalog entry
An invocable provider-owned item offered through the composer. Each entry is exactly one Skill, provider plugin, Codex custom prompt, or provider command.



### Provider plugin
A provider-distributed bundle of reusable instructions and integrations. Mcode exposes an installed and enabled plugin as one provider catalog entry while keeping its constituent Skills distinct.

_Avoid_: Skill, plugin marketplace entry

### Provider catalog snapshot
The last provider-confirmed set of catalog entries for a workspace context. A snapshot remains available across app restarts and is marked stale whenever Mcode cannot confirm it against the provider.



### Catalog refresh
A background reconciliation between a visible catalog snapshot and its sources. Cached entries remain usable during refresh, and additions, changes, removals, and diagnostics are applied by stable entry identity.



### Skill
Reusable agent instructions loaded when their task applies. Repository development skills use the agent skill folder and matching Claude registrations. Provider catalogs remain authoritative; the composer does not reconstruct or re-filter them.



### Slash command
A named action invoked by typing a slash in the composer. App commands and provider commands have different owners; a provider remains authoritative for its own commands.



### Codex custom prompt
A deprecated Codex prompt template that the user invokes explicitly through the slash-command gesture.

_Avoid_: Skill, Mcode-level command

### Provider command
A reusable command defined by an agent provider, such as a Claude command. Provider commands are distinct from Codex custom prompts, even when both use the slash-command gesture in the composer.

_Avoid_: Codex custom prompt, Skill

### Hook
A user-configurable script that fires at a specific point in an agent's lifecycle within a thread.



## In-app browser preview

### Discarded tab (memory saver)
A background preview tab whose renderer has been killed to reclaim memory, keeping only a cold placeholder (title, URL, favicon).



## Release channels

### Stable release
A supported Mcode version published for general use.

_Avoid_: Major release, production release

### Nightly release
A prerelease build published from ongoing development for early use and testing.

_Avoid_: Stable release

### Superseded nightly
A nightly release whose intended version has since shipped as a stable release. It has no continuing rollback or support role.

_Avoid_: Supported release, archived nightly
