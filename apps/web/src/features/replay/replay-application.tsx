import { create } from "zustand";
import { useState } from "react";
import { REPLAY_WORKSPACE_ID, type ReplayStatus } from "@mcode/contracts/models/replay";
import { useDevThreadTools, type DevThreadTools } from "@/stores/dev-thread-tools";
import { useThreadStore } from "@/stores/threadStore";
import { patchThreadRecord } from "@/stores/thread-record";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useSubagentRosterStore } from "@/features/subagents/state/subagentRosterStore";
import { useSidebarUiStore } from "@/features/projects/sidebar/sidebar-ui-store";
import type { ReplayClient } from "./replay-client";
import { ReplayTransportBar } from "./ReplayTransportBar";
import { ReplayClock } from "./replay-clock";
import { Button } from "@/components/ui/button";
import { MoreHorizontal } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { formatReplayTime } from "./replay-state";
import { ProviderIcon } from "@/components/ui/provider-icon";

const useReplayStore = create<{
  client: ReplayClient | null;
  fixtures: ReadonlyMap<string, ReplayStatus>;
}>(() => ({ client: null, fixtures: new Map() }));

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

function RecordingOptions({ recordings }: { recordings: ReplayStatus[] }) {
  return <SelectContent>{recordings.map((recording) => <SelectItem key={recording.fixtureId} value={recording.fixtureId}>
    <span className="flex min-w-0 flex-1 items-center gap-2">
      <ProviderIcon provider={recording.title.startsWith("codex:") ? "codex" : "claude"} size={16} />
      <span className="text-fade min-w-0 flex-1">{recording.title.replace(/^(claude|codex): /, "")}</span>
      <span className="shrink-0 font-mono text-caption text-muted-foreground">{recording.fixtureId.slice(0, 8)} · {formatReplayTime(recording.durationMs)}</span>
    </span>
  </SelectItem>)}</SelectContent>;
}

function RecordingPickerAction({ started, busy, disabled, onClick }: { started: boolean; busy: boolean; disabled: boolean; onClick: () => void }) {
  return <Button variant={started ? "ghost" : "default"} size="compact" disabled={disabled || busy} onClick={onClick}>
    {busy ? "Opening…" : started ? "Open recording" : "Play recording"}
  </Button>;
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
  const { client, fixtures, recordings, selectedId, status, setSelected, busy, setBusy } = useRecordingSelection();
  const inReplays = useReplayWorkspaceInView();
  if (!inReplays || !client || (recordings.length === 0 && fixtures.size > 0)) return null;
  const play = async () => {
    if (!selectedId) return;
    setBusy(true);
    const result = status?.threadIds.length ? status : await client.command(selectedId, { type: "play" });
    if (result) {
      await useWorkspaceStore.getState().loadWorkspaces();
      useWorkspaceStore.getState().setActiveThread(result.rootThreadId);
    }
    setBusy(false);
  };
  const refresh = () => { void client.connect(); };
  return <div className="@container/picker flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2">
    <Select value={selectedId} onValueChange={setSelected}>
      <SelectTrigger size="compact" aria-label="Recording" className="min-w-0 flex-1"><SelectValue placeholder={recordings.length ? "Choose a recording" : "No complete recordings available"}>{status?.title}</SelectValue></SelectTrigger>
      <RecordingOptions recordings={recordings} />
    </Select>
    <RecordingPickerAction started={Boolean(status?.threadIds.length)} busy={busy} disabled={!selectedId} onClick={() => { void play(); }} />
    {/* Below this width the selector would shrink to a few letters beside two labelled buttons, so the secondary action moves into a menu. */}
    <span className="hidden @min-[32rem]/picker:contents">
      <Button variant="ghost" size="compact" onClick={refresh}>Refresh recordings</Button>
    </span>
    <span className="@min-[32rem]/picker:hidden">
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="ghost" size="icon-compact" aria-label="More recording actions"><MoreHorizontal aria-hidden /></Button>} />
        <DropdownMenuContent align="end"><DropdownMenuItem label="Refresh recordings" onClick={refresh} /></DropdownMenuContent>
      </DropdownMenu>
    </span>
    {status?.error && <span role="alert" className="w-full text-body-small text-error">{status.error}</span>}
  </div>;
}

function ReplayThreadBar({ threadId }: { threadId: string }) {
  const status = useReplayStore((state) => [...state.fixtures.values()].find((fixture) => fixture.threadIds.includes(threadId)));
  const client = useReplayStore((state) => state.client);
  if (!status || !client) return null;
  return <ReplayTransportBar status={status} command={(command) => { void client.command(status.fixtureId, command); }} />;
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

/**
 * The thread's tools, reusing the published ones while nothing a subscriber reads has changed. While playing,
 * labels re-read the clock each second; paused, a seek must publish so they re-read it.
 */
function threadTools(existing: DevThreadTools | undefined, id: string, status: ReplayStatus, clock: ReplayClock): DevThreadTools {
  const unchanged = existing?.generation === status.generation && existing.playing === status.playing
    && (status.playing || existing.position === status.offsetMs);
  if (existing && unchanged) return existing;
  return {
    sidebarVisible: id === status.rootThreadId,
    generation: status.generation, playing: status.playing, position: status.offsetMs,
    now: () => clock.now(), stamp: (wallMs) => clock.offsetAt(wallMs), reached: (wallMs) => clock.reached(wallMs),
    Toolbar: ReplayThreadBar,
  };
}

/** Installs the lazy replay client into application caches and thread chrome. */
export function installReplayClient(client: ReplayClient): () => void {
  useReplayStore.setState({ client, fixtures: new Map() });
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
  const clocks = new Map<string, ReplayClock>();
  const previousRoots = new Map<string, string>();
  let followingRecording: string | undefined;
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
    useReplayStore.setState({ fixtures });
    followReplacement(fixtures);
    const threads = new Map<string, DevThreadTools>();
    const previous = useDevThreadTools.getState().threads;
    for (const status of fixtures.values()) {
      const clock = clocks.get(status.fixtureId) ?? new ReplayClock();
      clocks.set(status.fixtureId, clock);
      clock.observe(status);
      for (const id of status.threadIds) threads.set(id, threadTools(previous.get(id), id, status, clock));
    }
    if (threads.size !== previous.size || [...threads].some(([id, tools]) => previous.get(id) !== tools)) {
      useDevThreadTools.setState({ threads });
    }
    syncProjects();
  });
  return () => {
    unsubscribe();
    unsubscribeGeneration();
    unsubscribeProjects();
    useDevThreadTools.setState({ threads: new Map(), projects: new Set() });
    useReplayStore.setState({ client: null, fixtures: new Map() });
  };
}
