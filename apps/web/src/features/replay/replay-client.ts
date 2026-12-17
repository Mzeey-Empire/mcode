import { ReplayGenerationSchema, ReplayStatusSchema } from "@mcode/contracts/models/replay";
import type { ReplayCommand, ReplayStatus } from "@mcode/contracts/models/replay";
import type { ReplayMethods, ReplayMethodName } from "@mcode/contracts/ws/methods";
import { createReplayState } from "./replay-state";

type ReplayRpc = <M extends ReplayMethodName>(
  method: M,
  params: ReturnType<typeof ReplayMethods>[M]["params"]["_input"],
) => Promise<unknown>;

/** The client the transport and the replay surface share. */
export type ReplayClient = ReturnType<typeof createReplayClient>;

/** Connects replay controls and generation checks to the existing WebSocket transport. */
export function createReplayClient(rpc: ReplayRpc) {
  const listeners = new Set<() => void>();
  const generationListeners = new Set<(threadIds: string[]) => void>();
  const failureListeners = new Set<(fixtureId: string, message: string) => void>();
  const state = createReplayState((threadIds) => {
    for (const listener of generationListeners) listener(threadIds);
  });

  function accept(status: ReplayStatus): void {
    const previous = state.getStatuses().find((current) => current.fixtureId === status.fixtureId);
    if (previous && status.generation < previous.generation) return;
    state.accept(status);
    for (const listener of listeners) listener();
  }

  function acceptsReply(tag: unknown): boolean {
    if (tag === undefined) return true;
    const parsed = ReplayGenerationSchema().safeParse(tag);
    return parsed.success && state.acceptsGeneration(parsed.data);
  }

  return {
    state,
    async connect(): Promise<void> {
      const statuses = ReplayStatusSchema().array().parse(await rpc("replay.list", {}));
      for (const status of statuses) accept(status);
    },
    async command(fixtureId: string, command: ReplayCommand): Promise<ReplayStatus | undefined> {
      try {
        const response = await rpc("replay.command", { fixtureId, command });
        const status = ReplayStatusSchema().parse(response);
        accept(status);
        return status;
      } catch (error) {
        const message = error instanceof Error ? error.message : "Replay command failed";
        const status = state.getStatuses().find((fixture) => fixture.fixtureId === fixtureId);
        if (status) accept({ ...status, error: message });
        for (const listener of failureListeners) listener(fixtureId, message);
      }
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    onGenerationChange(listener: (threadIds: string[]) => void): () => void {
      generationListeners.add(listener);
      return () => { generationListeners.delete(listener); };
    },
    /** Reports a command the server rejected. A failed playback pushes a status error too, so only a rejection is a command failure. */
    onCommandFailure(listener: (fixtureId: string, message: string) => void): () => void {
      failureListeners.add(listener);
      return () => { failureListeners.delete(listener); };
    },
    acceptsReply,
    acceptsPush(channel: unknown, payload: unknown): boolean {
      if (typeof payload !== "object" || payload === null) return channel !== "subagents.changed";
      return acceptsReply(Reflect.get(payload, "replay"));
    },
    handlePush(channel: unknown, payload: unknown): boolean {
      if (channel !== "replay.status") return false;
      accept(ReplayStatusSchema().parse(payload));
      return true;
    },
  };
}
