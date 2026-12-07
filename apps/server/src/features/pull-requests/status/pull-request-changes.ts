import type { PullRequestChanged } from "@mcode/contracts/ws/channels";
import type { WatchBaseline, WatchObservation } from "./pull-request-watch-state.js";

/** One identity-wide watcher change, before the server assigns its revision. */
export type PullRequestChange = PullRequestChanged;
/** Changes collected during one reader sweep. */
export type WatchChange = { repository: string; number: number; changed: PullRequestChange["changed"] };

/** Detect only fields the explicit watch reader already observes, independently of wake rules. */
export function observationChanges(previous: WatchBaseline["observation"], next: WatchObservation): PullRequestChange["changed"] {
  if (previous.head !== next.head) return ["head", "detail", "checks", "comments", "timeline"];
  const changed = new Set<PullRequestChange["changed"][number]>();
  if (previous.state !== next.state || previous.conflicted !== next.conflicted) {
    changed.add("detail");
    changed.add("timeline");
  }
  if (previous.checkFingerprint !== next.checkFingerprint || previous.checks !== next.checks) {
    changed.add("checks");
    changed.add("detail");
  }
  if (next.remarks.length > 0) {
    changed.add("comments");
    changed.add("timeline");
    changed.add("detail");
  }
  return [...changed];
}

/** Coalesces a sweep and invalidates its reads before clients can request replacements. */
export class PullRequestChangePublisher {
  private revision = 0;
  constructor(private readonly invalidate: (change: PullRequestChange) => void,
    private readonly publish: (change: PullRequestChange) => void) {}

  /** Publish at most one event for each repository and number in this sweep. */
  publishSweep(changes: readonly WatchChange[]): void {
    const grouped = new Map<string, WatchChange>();
    for (const change of changes) {
      if (change.changed.length === 0) continue;
      const key = JSON.stringify([change.repository.toLowerCase(), change.number]);
      const previous = grouped.get(key);
      grouped.set(key, { ...change, changed: [...new Set([...(previous?.changed ?? []), ...change.changed])] });
    }
    for (const change of grouped.values()) {
      const [owner, repository] = change.repository.split("/");
      if (!owner || !repository) continue;
      const event = { owner, repository, number: change.number, revision: ++this.revision, changed: change.changed };
      this.invalidate(event);
      this.publish(event);
    }
  }
}
