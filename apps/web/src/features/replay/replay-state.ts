import type { ReplayGeneration, ReplayStatus } from "@mcode/contracts/models/replay";

/** Owns the latest fixture generations and the synthetic clock shared by a replay family. */
export function createReplayState(
  invalidateFamily: (threadIds: string[]) => void,
  now: () => number = () => performance.now(),
) {
  const fixtures = new Map<string, { status: ReplayStatus; receivedAt: number }>();

  function fixtureForThread(threadId: string) {
    for (const fixture of fixtures.values()) {
      if (fixture.status.threadIds.includes(threadId)) return fixture;
    }
    return undefined;
  }

  return {
    getStatuses(): ReplayStatus[] {
      return [...fixtures.values()].map((fixture) => fixture.status);
    },
    getStatus(threadId: string): ReplayStatus | undefined {
      return fixtureForThread(threadId)?.status;
    },
    accept(status: ReplayStatus): void {
      const previous = fixtures.get(status.fixtureId)?.status;
      if (previous && status.generation < previous.generation) return;
      fixtures.set(status.fixtureId, { status, receivedAt: now() });
      if (previous && status.generation > previous.generation) {
        const threadIds = new Set([...previous.threadIds, ...status.threadIds]);
        invalidateFamily([...threadIds]);
      }
    },
    acceptsGeneration(tag: ReplayGeneration | undefined): boolean {
      if (!tag) return true;
      const current = fixtures.get(tag.fixtureId)?.status;
      return !current || tag.generation >= current.generation;
    },
    timeForThread(threadId: string, wallTime: number): number {
      const fixture = fixtureForThread(threadId);
      if (!fixture) return wallTime;
      const { status, receivedAt } = fixture;
      const end = status.loop?.b.offsetMs ?? status.durationMs;
      const elapsedSinceStatus = Math.max(0, now() - receivedAt) * status.speed;
      const remaining = Math.max(0, end - status.offsetMs);
      const elapsed = status.playing ? Math.min(elapsedSinceStatus, remaining) : 0;
      return Date.parse(status.replayTime) + elapsed;
    },
  };
}

/** Formats the transport's elapsed time without rounding into the next second. */
export function formatReplayTime(milliseconds: number): string {
  const totalSeconds = Math.floor(milliseconds / 1_000);
  const seconds = String(totalSeconds % 60).padStart(2, "0");
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}:${seconds}`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = String(totalMinutes % 60).padStart(2, "0");
  return `${hours}:${minutes}:${seconds}`;
}
