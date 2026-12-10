import { create } from "zustand";
import type { ReplayStatus } from "@mcode/contracts/models/replay";
import { useDevThreadTools, type DevThreadTools } from "@/stores/dev-thread-tools";
import { useThreadStore } from "@/stores/threadStore";
import { patchThreadRecord } from "@/stores/thread-record";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { getConversationResidency } from "@/features/conversation/residency/conversation-residency";
import { useSubagentRosterStore } from "@/features/subagents/state/subagentRosterStore";
import { useSidebarUiStore } from "@/features/projects/sidebar/sidebar-ui-store";
import type { createReplayClient } from "./replay-client";
import { ReplayTransportBar } from "./ReplayTransportBar";

type ReplayClient = ReturnType<typeof createReplayClient>;

const useReplayStore = create<{
  client: ReplayClient | null;
  fixtures: ReadonlyMap<string, ReplayStatus>;
}>(() => ({ client: null, fixtures: new Map() }));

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
  const residency = getConversationResidency();
  for (const id of threadIds) {
    const load = residency.isConversationVisible(id)
      ? residency.refreshVisibleConversation(id)
      : residency.prefetch(id);
    void load;
  }
}

/** Installs the lazy replay client into application caches, clocks and thread chrome. */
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
  const unsubscribe = client.subscribe(() => {
    const fixtures = new Map(client.state.getStatuses().map((status) => [status.fixtureId, status]));
    useReplayStore.setState({ fixtures });
    const threads = new Map<string, DevThreadTools>();
    const previous = useDevThreadTools.getState().threads;
    for (const status of fixtures.values()) {
      for (const id of status.threadIds) {
        const existing = previous.get(id);
        if (existing?.generation === status.generation && existing.playing === status.playing) {
          threads.set(id, existing);
          continue;
        }
        threads.set(id, {
          sidebarVisible: id === status.rootThreadId,
          generation: status.generation, playing: status.playing,
          now: () => client.state.timeForThread(id, Date.now()),
          Toolbar: ReplayThreadBar,
        });
      }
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
