import { create } from "zustand";
import { useEffect, useRef, useState } from "react";
import { REPLAY_WORKSPACE_ID, type ReplayStatus } from "@mcode/contracts/models/replay";
import { useDevThreadTools, type DevThreadFailure, type DevThreadTools, type ReplayRestart } from "@/stores/dev-thread-tools";
import { useThreadStore } from "@/stores/threadStore";
import { patchThreadRecord } from "@/stores/thread-record";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useSubagentRosterStore } from "@/features/subagents/state/subagentRosterStore";
import { useSidebarUiStore } from "@/features/projects/sidebar/sidebar-ui-store";
import { useToastStore } from "@/stores/toastStore";
import type { ReplayClient } from "./replay-client";
import { ReplayTransportBar } from "./ReplayTransportBar";
import { ReplayClock } from "./replay-clock";
import { Button } from "@/components/ui/button";
import { MoreHorizontal } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { formatReplayTime } from "./replay-state";
import { ProviderIcon } from "@/components/ui/provider-icon";
import { useElementWidth } from "@/hooks/useElementWidth";

const useReplayStore = create<{
  client: ReplayClient | null;
  fixtures: ReadonlyMap<string, ReplayStatus>;
  /** The picker row has a recording open in a narrow window, so it can fold into the transport's menu. */
  pickerFoldable: boolean;
  /** The thread the reader asked the folded picker back for. Another thread folds it again. */
  pickerRevealedFor: string | null;
}>(() => ({ client: null, fixtures: new Map(), pickerFoldable: false, pickerRevealedFor: null }));

function useRecordingSelection() {
  const client = useReplayStore((state) => state.client);
  const fixtures = useReplayStore((state) => state.fixtures);
  const threadId = useWorkspaceStore((state) => state.activeThreadId);
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const recordings = [...fixtures.values()];
  const selectedId = selected ?? recordings.find((recording) => recording.threadIds.includes(threadId ?? ""))?.fixtureId ?? null;
  const status = recordings.find((recording) => recording.fixtureId === selectedId);
  return { client, fixtures, recordings, selectedId, status, setSelected, busy, setBusy };
}

/**
 * The picker's selected value. The short id is what tells two recordings with the same prompt apart, so it sits
 * outside the faded title and stays whole however long the prompt is.
 */
function SelectedRecording({ recording }: { recording: ReplayStatus }) {
  return <span className="flex min-w-0 flex-1 items-center gap-2">
    <span className="text-fade min-w-0 flex-1">{recording.title}</span>
    <span className="shrink-0 font-mono text-caption text-muted-foreground">{recording.fixtureId.slice(0, 8)}</span>
  </span>;
}

function RecordingOptions({ recordings }: { recordings: ReplayStatus[] }) {
  return <SelectContent>{recordings.map((recording) => <SelectItem key={recording.fixtureId} value={recording.fixtureId}>
    <span className="flex min-w-0 flex-1 items-center gap-2">
      <ProviderIcon provider={recording.title.startsWith("codex:") ? "codex" : "claude"} size={16} />
      <span className="text-fade min-w-0 flex-1">{recording.title.replace(/^(claude|codex): /, "")}</span>
      <span className="shrink-0 font-mono text-caption text-muted-foreground">{recording.fixtureId.slice(0, 8)} · {formatReplayTime(recording.durationMs)}</span>
    </span>
  </SelectItem>)}</SelectContent>;
}

/** The room the selected recording's name keeps before an action gives up its place to the menu. */
const SELECTOR_MIN_PX = 160;
// Compact button widths at their longest labels, the row's padding and its gaps. The row is measured, not
// its viewport or a container query on the page, because the sidebar and panels decide how wide it is.
const ROW_PADDING_PX = 24;
const GAP_PX = 8;
const OPEN_BUTTON_PX = 128;
const REFRESH_BUTTON_PX = 144;
const MENU_BUTTON_PX = 32;

/** A recording's own header and transport already name it below this row width, so the picker folds away. */
const PICKER_FOLD_BELOW_PX = 640;

/**
 * Whether the picker row may fold into the transport's menu: a recording is open and the row is narrow. The picker
 * repeats the open recording's title there, in the space a short window needs for the transcript. An unmeasured
 * (zero) row keeps the picker.
 */
export function pickerFoldableFor(recordingOpen: boolean, rowWidth: number): boolean {
  return recordingOpen && rowWidth > 0 && rowWidth < PICKER_FOLD_BELOW_PX;
}

/** Which of the picker's actions stay as labelled buttons beside the selector. */
export type PickerActions = "buttons" | "refresh-in-menu" | "all-in-menu";

/**
 * Moves Refresh recordings, then Open recording, into the menu before the selector drops below
 * {@link SELECTOR_MIN_PX}. A width of 0 is an unmeasured row and keeps the buttons.
 */
export function pickerActionsFor(rowWidth: number): PickerActions {
  if (rowWidth === 0) return "buttons";
  const beside = (...widths: number[]) => ROW_PADDING_PX + SELECTOR_MIN_PX + widths.reduce((sum, width) => sum + GAP_PX + width, 0);
  if (rowWidth >= beside(OPEN_BUTTON_PX, REFRESH_BUTTON_PX)) return "buttons";
  return rowWidth >= beside(OPEN_BUTTON_PX, MENU_BUTTON_PX) ? "refresh-in-menu" : "all-in-menu";
}

function openLabel(started: boolean, busy: boolean): string {
  return busy ? "Opening…" : started ? "Open recording" : "Play recording";
}

/** True while the Replays workspace is the view: its threadless view, or one of its threads. */
function useReplayWorkspaceInView(): boolean {
  // The active thread's own workspace wins: setActiveThread does not update activeWorkspaceId.
  return useWorkspaceStore((state) => {
    const thread = state.activeThreadId ? state.threads.find((candidate) => candidate.id === state.activeThreadId) : undefined;
    return (thread ? thread.workspace_id : state.activeWorkspaceId) === REPLAY_WORKSPACE_ID;
  });
}

/** Dev-only catalogue, shown only inside the Replays workspace: select a local recording and start it without a command-line script. */
export function ReplayRecordingPicker() {
  const selection = useRecordingSelection();
  const inReplays = useReplayWorkspaceInView();
  const visible = inReplays && Boolean(selection.client) && !(selection.recordings.length === 0 && selection.fixtures.size > 0);
  const { wrapperRef, width, folded } = usePickerFold(visible, selection.status);
  if (!visible || !selection.client) return null;
  return <div ref={wrapperRef} className="shrink-0">
    {!folded && <RecordingPickerRow {...selection} width={width} client={selection.client} />}
  </div>;
}

/**
 * Whether the picker row is folded into the transport's menu. The wrapper outlives a folded row: its width is what
 * says whether the window is still narrow. The fold is published so the transport knows to offer the way back.
 */
function usePickerFold(visible: boolean, status: ReplayStatus | undefined) {
  const threadId = useWorkspaceStore((state) => state.activeThreadId);
  const revealed = useReplayStore((state) => state.pickerRevealedFor !== null && state.pickerRevealedFor === threadId);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const width = useElementWidth(wrapperRef, visible);
  const foldable = visible && pickerFoldableFor(Boolean(threadId && status?.threadIds.includes(threadId)), width);
  useEffect(() => {
    useReplayStore.setState({ pickerFoldable: foldable });
    return () => useReplayStore.setState({ pickerFoldable: false });
  }, [foldable]);
  return { wrapperRef, width, folded: foldable && !revealed };
}

type RecordingSelection = ReturnType<typeof useRecordingSelection>;

/** What the picker's controls do, wherever they are placed. */
function useRecordingActions({ client, recordings, selectedId, status, setSelected, setBusy }: RecordingSelection & { client: ReplayClient }) {
  const started = Boolean(status?.threadIds.length);
  const play = async () => {
    if (!selectedId) return;
    setBusy(true);
    const result = started ? status : await client.command(selectedId, { type: "play" });
    if (result) {
      await useWorkspaceStore.getState().loadWorkspaces();
      useWorkspaceStore.getState().setActiveThread(result.rootThreadId);
    }
    setBusy(false);
  };
  const refresh = () => { void client.connect(); };
  const choose = (id: string | null) => {
    if (!id) return;
    setSelected(id);
    // Picking is how a revealed picker is done: it folds away again with the recording chosen.
    useReplayStore.setState({ pickerRevealedFor: null });
    // A recording that already has threads opens at once; waiting for Open recording leaves the New thread screen up.
    const chosen = recordings.find((recording) => recording.fixtureId === id);
    const workspace = useWorkspaceStore.getState();
    if (chosen?.threadIds.length && workspace.threads.some((thread) => thread.id === chosen.rootThreadId)) workspace.setActiveThread(chosen.rootThreadId);
  };
  return { started, play, refresh, choose };
}

/** The picker's actions: labelled buttons while the row has room, then the menu, which holds whatever no longer fits. */
function PickerActionControls({ actions, started, busy, canOpen, play, refresh }: {
  actions: PickerActions; started: boolean; busy: boolean; canOpen: boolean; play: () => Promise<void>; refresh: () => void;
}) {
  const open = () => { void play(); };
  return <>
    {actions !== "all-in-menu" && <Button variant={started ? "ghost" : "default"} size="compact" disabled={!canOpen || busy} onClick={open}>{openLabel(started, busy)}</Button>}
    {actions === "buttons" && <Button variant="ghost" size="compact" onClick={refresh}>Refresh recordings</Button>}
    {actions !== "buttons" && <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="ghost" size="icon-compact" aria-label="More recording actions"><MoreHorizontal aria-hidden /></Button>} />
      <DropdownMenuContent align="end">
        {actions === "all-in-menu" && <DropdownMenuItem label={openLabel(started, busy)}
          disabledReason={!canOpen ? "Choose a recording first" : busy ? "Opening the recording" : null} onClick={open} />}
        <DropdownMenuItem label="Refresh recordings" onClick={refresh} />
      </DropdownMenuContent>
    </DropdownMenu>}
  </>;
}

function RecordingPickerRow(props: Omit<RecordingSelection, "client"> & { client: ReplayClient; width: number }) {
  const { recordings, selectedId, status, busy } = props;
  const actions = pickerActionsFor(props.width);
  const { started, play, refresh, choose } = useRecordingActions(props);
  return <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2">
    <Select value={selectedId} onValueChange={choose}>
      <SelectTrigger size="compact" aria-label="Recording" className="min-w-40 flex-1"><SelectValue placeholder={recordings.length ? "Choose a recording" : "No complete recordings available"}>{status && <SelectedRecording recording={status} />}</SelectValue></SelectTrigger>
      <RecordingOptions recordings={recordings} />
    </Select>
    <PickerActionControls actions={actions} started={started} busy={busy} canOpen={Boolean(selectedId)} play={play} refresh={refresh} />  </div>;
}

function ReplayThreadBar({ threadId }: { threadId: string }) {
  const status = useReplayStore((state) => [...state.fixtures.values()].find((fixture) => fixture.threadIds.includes(threadId)));
  const client = useReplayStore((state) => state.client);
  const foldable = useReplayStore((state) => state.pickerFoldable);
  const revealed = useReplayStore((state) => state.pickerRevealedFor === threadId);
  if (!status || !client) return null;
  const recordingPicker = foldable
    ? { shown: revealed, toggle: () => useReplayStore.setState({ pickerRevealedFor: revealed ? null : threadId }) }
    : undefined;
  return <ReplayTransportBar status={status} recordingPicker={recordingPicker}
    command={(command) => { void client.command(status.fixtureId, command); }} />;
}

function reloadFamily(threadIds: string[]): void {
  const selected = useThreadStore.getState().currentThreadId;
  for (const id of threadIds) useThreadStore.getState().clearThreadState(id);
  useThreadStore.setState((state) => {
    let records = state.records;
    for (const id of threadIds) {
      // The subscription set survives a seek, so history refresh alone cannot restore its canonical runtime.
      records = patchThreadRecord(records, id, (record) => ({
        canonicalAgent: { ...record.canonicalAgent, recoveryRequired: true },
      }));
    }
    return { records, currentThreadId: selected };
  });
  useSubagentRosterStore.getState().invalidate(threadIds);
  // Canonical recovery refreshes history after installing the replacement turn. Loading it here
  // lets an answer and roster arrive first, making a running turn look settled between those replies.
}

function sameTools(existing: DevThreadTools, status: ReplayStatus, failure: DevThreadFailure, restart: ReplayRestart | undefined): boolean {
  return existing.generation === status.generation && existing.playing === status.playing
    && (status.playing || existing.position === status.offsetMs)
    && existing.failure.cause === failure.cause && existing.failure.retries === failure.retries
    && existing.failure.failedAt === failure.failedAt && existing.restart === restart;
}

/**
 * The thread's tools, reusing the published ones while nothing a subscriber reads has changed. While playing,
 * labels re-read the clock each second; paused, a seek must publish so they re-read it.
 */
function threadTools(
  existing: DevThreadTools | undefined,
  id: string,
  status: ReplayStatus,
  clock: ReplayClock,
  failure: DevThreadFailure,
  retryTurn: () => Promise<unknown>,
  restart: ReplayRestart | undefined,
): DevThreadTools {
  if (existing && sameTools(existing, status, failure, restart)) return existing;
  return {
    sidebarVisible: id === status.rootThreadId,
    generation: status.generation, playing: status.playing, position: status.offsetMs,
    now: () => clock.now(), stamp: (wallMs) => clock.offsetAt(wallMs), reached: (wallMs) => clock.reached(wallMs),
    Toolbar: ReplayThreadBar,
    retryTurn,
    failure,
    restart,
  };
}

/** Installs the lazy replay client into application caches and thread chrome. */
export function installReplayClient(client: ReplayClient): () => void {
  useReplayStore.setState({ client, fixtures: new Map(), pickerRevealedFor: null });
  const discoveredProjects = new Set<string>();
  const syncProjects = () => {
    const projects = new Set<string>();
    for (const status of useReplayStore.getState().fixtures.values()) {
      const project = useWorkspaceStore.getState().threads.find((thread) => thread.id === status.rootThreadId)?.workspace_id;
      if (!project) continue;
      projects.add(project);
      if (!discoveredProjects.has(project)) {
        discoveredProjects.add(project);
        useSidebarUiStore.getState().expandProject(project);
      }
    }
    useDevThreadTools.setState({ projects });
  };
  const unsubscribeProjects = useWorkspaceStore.subscribe((next, previous) => {
    if (next.threads !== previous.threads) syncProjects();
  });
  const unsubscribeGeneration = client.onGenerationChange(reloadFamily);
  // One announcement per failure: an open recording shows a failed turn under it in the transcript, so a toast
  // is only for a failure the open transcript cannot show, or one in a recording that is not open.
  const announce = (fixtureId: string, message: string) => useToastStore.getState().show({
    kind: "failed", title: "Replay failed", meta: message, dedupeKey: `replay:${fixtureId}`,
  });
  const unsubscribeFailures = client.onCommandFailure(announce);
  const lastErrors = new Map<string, string | null>();
  // When each recording's latest failure first showed. It outlives the error, which the next command clears
  // while the failed turn stays on screen.
  const failedAt = new Map<string, number>();
  // Retry restarts behind each thread, and the restart in flight per recording. A restart replaces the
  // recording's root thread, so the count moves to the replacement when it appears.
  const retries = new Map<string, number>();
  const retrying = new Map<string, number>();
  // A Retry restart empties the transcript: the server retires the failed threads and starts a fresh root that has
  // no message until the new run's first one. The restart is published on the recording's threads so the view can
  // keep the prompt on screen and say what is happening. It ends with the first root that is not the failed one's
  // or its replacement.
  const restarts = new Map<string, { view: ReplayRestart; failed: string; replacement: string | null }>();
  function retryTurn(fixtureId: string, threadId: string): Promise<unknown> {
    retrying.set(fixtureId, (retries.get(threadId) ?? 0) + 1);
    const root = client.state.getStatuses().find((status) => status.fixtureId === fixtureId)?.rootThreadId;
    const first = useThreadStore.getState().records.get(threadId)?.messages.find((message) => message.role === "user");
    if (root) restarts.set(fixtureId, { view: { prompt: first?.content ?? null, promptAt: first?.timestamp ?? null }, failed: root, replacement: null });
    return client.command(fixtureId, { type: "restart" })
      .then((result) => { if (!result) restarts.delete(fixtureId); return result; })
      .finally(() => retrying.delete(fixtureId));
  }
  function restartFor(status: ReplayStatus): ReplayRestart | undefined {
    const restart = restarts.get(status.fixtureId);
    if (!restart) return undefined;
    if (status.rootThreadId !== restart.failed) restart.replacement ??= status.rootThreadId;
    if (status.rootThreadId === restart.failed || status.rootThreadId === restart.replacement) return restart.view;
    restarts.delete(status.fixtureId);
    return undefined;
  }
  function announceStatusErrors(fixtures: ReadonlyMap<string, ReplayStatus>): void {
    const active = useWorkspaceStore.getState().activeThreadId;
    for (const status of fixtures.values()) {
      const previous = lastErrors.get(status.fixtureId) ?? null;
      lastErrors.set(status.fixtureId, status.error);
      if (!status.error && previous) useToastStore.getState().dismissByKey(`replay:${status.fixtureId}`);
      else if (status.error && status.error !== previous && !(active && status.threadIds.includes(active))) announce(status.fixtureId, status.error);
    }
  }
  const clocks = new Map<string, ReplayClock>();
  const previousRoots = new Map<string, string>();
  let followingRecording: string | undefined;
  function carryRetryCount(fixtures: ReadonlyMap<string, ReplayStatus>): void {
    for (const status of fixtures.values()) {
      const attempt = retrying.get(status.fixtureId);
      if (attempt !== undefined && previousRoots.has(status.fixtureId) && previousRoots.get(status.fixtureId) !== status.rootThreadId) {
        retries.set(status.rootThreadId, attempt);
      }
    }
  }
  // Runs after the threads' tools are published: the route must not reach a replacement root before its restart
  // record does, or the empty thread renders its loading shell instead of the restarting notice for a frame.
  function followReplacement(fixtures: ReadonlyMap<string, ReplayStatus>): void {
    const current = useWorkspaceStore.getState().activeThreadId;
    for (const status of fixtures.values()) {
      if (previousRoots.get(status.fixtureId) === current) followingRecording = status.fixtureId;
    }
    const replacement = [...fixtures.values()].find((status) => status.fixtureId === followingRecording
      && status.threadIds.length > 0 && previousRoots.get(status.fixtureId) !== status.rootThreadId);
    if (replacement) useWorkspaceStore.getState().setActiveThread(replacement.rootThreadId);
    for (const status of fixtures.values()) previousRoots.set(status.fixtureId, status.rootThreadId);
  }
  const unsubscribe = client.subscribe(() => {
    const fixtures = new Map(client.state.getStatuses().map((status) => [status.fixtureId, status]));
    const shown = useReplayStore.getState().fixtures;
    for (const status of fixtures.values()) {
      if (status.error && !shown.get(status.fixtureId)?.error) failedAt.set(status.fixtureId, Date.now());
    }
    useReplayStore.setState({ fixtures });
    carryRetryCount(fixtures);
    const threads = new Map<string, DevThreadTools>();
    const previous = useDevThreadTools.getState().threads;
    for (const status of fixtures.values()) {
      const clock = clocks.get(status.fixtureId) ?? new ReplayClock();
      clocks.set(status.fixtureId, clock);
      clock.observe(status);
      const failure = (id: string): DevThreadFailure => ({
        cause: status.errorCause ?? null, retries: retries.get(id) ?? 0, failedAt: failedAt.get(status.fixtureId) ?? null,
      });
      const restart = restartFor(status);
      for (const id of status.threadIds) {
        threads.set(id, threadTools(previous.get(id), id, status, clock, failure(id), () => retryTurn(status.fixtureId, id), restart));
      }
    }
    if (threads.size !== previous.size || [...threads].some(([id, tools]) => previous.get(id) !== tools)) {
      useDevThreadTools.setState({ threads });
    }
    followReplacement(fixtures);
    // After the route has moved: a failure in the thread now open is shown in its transcript, not toasted.
    announceStatusErrors(fixtures);
    syncProjects();
  });
  return () => {
    unsubscribe();
    unsubscribeGeneration();
    unsubscribeFailures();
    unsubscribeProjects();
    useDevThreadTools.setState({ threads: new Map(), projects: new Set() });
    useReplayStore.setState({ client: null, fixtures: new Map(), pickerRevealedFor: null });
  };
}
