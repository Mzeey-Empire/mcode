import type { ReplayStatus } from "@mcode/contracts/models/replay";

/** Samples kept per recording; a long session drops its oldest, whose labels then read their first kept position. */
const MAX_SAMPLES = 2_000;

interface Sample {
  /**
   * The last time this client received a status at this position, in the wall time that timestamps on the thread
   * use. The server republishes the position every tick, so this keeps moving while the transport holds still.
   */
  wall: number;
  readonly offsetMs: number;
}

/**
 * The replay transport's clock, for labels that count elapsed time. The thread's timestamps are wall time
 * of when the server processed each event, which pausing, seeking and a changed speed all pull away from the
 * transport's position. This remembers where the transport stood at each status, so a stamp reads as the
 * position it was made at and an elapsed label is a difference of two transport positions.
 */
export class ReplayClock {
  private samples: Sample[] = [];
  private generation = 0;
  private durationMs = 0;
  private playing = false;

  /** Records a status the server published. A new generation is a rebuilt history, so it starts over. */
  observe(status: ReplayStatus, wall: number = Date.now()): void {
    if (status.generation !== this.generation) {
      this.samples = [];
      this.generation = status.generation;
    }
    this.durationMs = status.durationMs;
    this.playing = status.playing;
    const latest = this.samples.at(-1);
    if (latest?.offsetMs === status.offsetMs) {
      // An event is stamped after its line is released and before the commit publishes it, so a tick can report the
      // position first. Keeping that first receipt would map the stamp to the next position instead, which is
      // seconds later and differs from one replay of a recording to the next.
      latest.wall = wall;
      return;
    }
    this.samples.push({ wall, offsetMs: status.offsetMs });
    if (this.samples.length > MAX_SAMPLES) this.samples.splice(0, MAX_SAMPLES / 4);
  }

  /** The position the transport shows now. It moves only when a status arrives, as the transport does. */
  now(): number {
    return Math.min(this.durationMs, this.samples.at(-1)?.offsetMs ?? 0);
  }

  /**
   * Whether {@link offsetAt} has settled on `wall`. A stamp newer than every status received reads as the latest
   * position until the next status arrives, so a label counted from it would change once it does. A paused
   * transport publishes no further position, so what it last reported is the answer.
   */
  reached(wall: number): boolean {
    return !this.playing || (this.samples.at(-1)?.wall ?? 0) >= wall;
  }

  /**
   * The position the transport held when the thread stamped `wall`. The first status received at or after the
   * stamp reports the event that made it, so a stamp from before the recording started reads as its start.
   */
  offsetAt(wall: number): number {
    for (let index = this.samples.length - 1; index >= 0; index -= 1) {
      const before = this.samples[index - 1];
      if (before === undefined || before.wall < wall) return this.samples[index]!.offsetMs;
    }
    return 0;
  }
}
