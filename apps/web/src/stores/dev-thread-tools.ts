import { createElement, type ComponentType } from "react";
import { create } from "zustand";
import type { ReplayErrorCause } from "@mcode/contracts/models/replay";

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
   * restarts its recording instead, and the transcript offers no Resume or Sign in. The promise settles
   * once the restart has been answered, so the notice can show that Retry is under way.
   */
  readonly retryTurn: () => Promise<unknown>;
  /** What the owner knows about how this thread's run ended, for the notice under a failed turn. */
  readonly failure: DevThreadFailure;
  /** Set while a Retry restart leaves this thread's transcript empty, so the view can keep the prompt and say so. */
  readonly restart?: ReplayRestart;
}

/** A Retry restart under way: the server replaces the recording's threads, and the new one is empty until its first message. */
export interface ReplayRestart {
  /** The recording's first user message, read before the restart cleared it. Null when none was loaded. */
  readonly prompt: string | null;
  /** When that message was sent, as the message row's own timestamp, so the placeholder keeps its time line. */
  readonly promptAt: string | null;
}

/** How a recorded thread's run ended, and how many Retry restarts led to it. */
export interface DevThreadFailure {
  /** Why playback stopped, when the server said so. */
  readonly cause: ReplayErrorCause | null;
  /** Retry restarts that produced this thread; 0 when nobody retried. */
  readonly retries: number;
  /** Wall time the failure was first seen, so a repeat can be told from the first. Null until one is seen. */
  readonly failedAt: number | null;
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

/** The Retry restart under way on this thread, if any. */
export function useThreadRestart(threadId: string | null | undefined): ReplayRestart | undefined {
  return useDevThreadTools((state) => (threadId == null ? undefined : state.threads.get(threadId)?.restart));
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
