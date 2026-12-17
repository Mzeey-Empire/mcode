import { createElement, type ComponentType } from "react";
import { create } from "zustand";

/** Presentation supplied by an optional development feature without importing it into the renderer. */
export interface DevThreadTools {
  readonly sidebarVisible: boolean;
  readonly generation: number;
  readonly playing: boolean;
  /** Where the transport stands when these tools were published. A paused thread publishes again on a seek, so its labels re-read `now`. */
  readonly position: number;
  /** The thread's clock for elapsed labels. Without these tools it is wall time. */
  readonly now: () => number;
  /** Puts a wall-time timestamp from the thread on the same clock as `now`. */
  readonly stamp: (wallMs: number) => number;
  /** Whether {@link stamp} has settled for this timestamp. Before then a label counted from it would change when the next transport position arrives. */
  readonly reached: (wallMs: number) => boolean;
  readonly Toolbar: ComponentType<{ threadId: string }>;
  /**
   * What Retry does under a failed turn. A recorded turn has no live provider to retry, so the owner
   * restarts its recording instead, and the transcript offers no Resume or Sign in.
   */
  readonly retryTurn: () => void;
}

/** Development extensions register thread chrome and read-only ownership here after loading. */
export const useDevThreadTools = create<{
  threads: ReadonlyMap<string, DevThreadTools>;
  projects: ReadonlySet<string>;
}>(() => ({ threads: new Map(), projects: new Set() }));

/** Whether a development extension owns this thread's mutations. */
export function useReadOnlyThread(threadId: string | null | undefined): boolean {
  return useDevThreadTools((state) => threadId != null && state.threads.has(threadId));
}

/** Whether a development extension owns this project's mutations. */
export function useReadOnlyProject(projectId: string): boolean {
  return useDevThreadTools((state) => state.projects.has(projectId));
}

/** Renders optional thread controls without importing a development feature into the conversation. */
export function DevThreadToolbar({ threadId }: { threadId: string }) {
  const tools = useDevThreadTools((state) => state.threads.get(threadId));
  return tools ? createElement(tools.Toolbar, { threadId }) : null;
}
