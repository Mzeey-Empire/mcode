import type { ReplayGeneration, ReplayStatus } from "@mcode/contracts/models/replay";

/** Owns recording generations and rejects replies from replaced families. */
export function createReplayState(
  invalidateFamily: (threadIds: string[]) => void,
) {
  const fixtures = new Map<string, { status: ReplayStatus }>();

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
      fixtures.set(status.fixtureId, { status });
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
