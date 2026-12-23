import { startInterval } from "@mcode/shared/effect";
import type { ReplayCommand, ReplayGeneration, ReplayStatus } from "@mcode/contracts/models/replay";
import { ReplayLoopSchema } from "@mcode/contracts/models/replay";
import type { RecordedProcessPort } from "./provider-recording.js";
import { ReplayPacing } from "./replay-pacing.js";
import { fenceProviderReplayGeneration } from "./provider-replay-generations.js";
import { logger } from "@mcode/shared";

type Recording = { id: string; rootThread: string; title: string; durationMs: number };
type Run = { status: ReplayStatus; pacing: ReplayPacing; port?: RecordedProcessPort; boundaries: number[]; rootSettled: boolean };

/** Controls real provider transports; canonical rows are produced only by the normal adapters and writer. */
export class ProviderReplayDriver {
  private runs = new Map<string, Run>();
  private pending: Promise<unknown> = Promise.resolve();
  private timer: () => void;
  constructor(private readonly host: {
    list: () => Promise<Recording[]>;
    start: (id: string, pacing: ReplayPacing, generation: ReplayGeneration) => Promise<{ threadId: string; port: RecordedProcessPort }>;
    retire: (threadIds: string[]) => Promise<void>;
    children?: (threadId: string) => string[];
    publish: (status: ReplayStatus) => void;
  }) {
    this.timer = startInterval(100, () => { void this.tick(); });
  }

  /** Rescan disk on every catalogue request, preserving active playback state. */
  async list(): Promise<ReplayStatus[]> {
    const recordings = await this.host.list();
    for (const recording of recordings) {
      if (this.runs.has(recording.id)) continue;
      this.runs.set(recording.id, { pacing: new ReplayPacing(), boundaries: [], rootSettled: false, status: {
        fixtureId: recording.id, title: recording.title, durationMs: recording.durationMs,
        rootThreadId: recording.rootThread, threadIds: [], generation: 1, cursor: 0, eventCount: 1,
        offsetMs: 0, playing: false, speed: 1, loop: null, error: null,
      } });
    }
    return recordings.map((recording) => this.status(recording.id));
  }

  /** Return recording offsets while the application's timeline continues using wall time. */
  status(id: string): ReplayStatus {
    const run = this.run(id);
    const offsetMs = run.pacing.playing ? Math.min(run.pacing.now(), run.pacing.pendingOffset()) : run.pacing.now();
    return { ...run.status, offsetMs: Math.max(0, Math.min(run.status.durationMs, offsetMs)), playing: run.pacing.playing,
      eventCount: run.rootSettled && run.pacing.now() >= run.status.durationMs ? run.status.cursor : run.status.cursor + 1,
      speed: run.pacing.speed, threadIds: run.port?.threadIds() ?? [],
      // Tied to the port, not to `error`: the next command clears the error, but the failed turn stays in the transcript.
      ...(run.port?.diverged() ? { errorCause: "diverged" as const } : {}) };
  }

  /** Serialize rebuilds so no selection can steal another generation's launch authority. */
  command(id: string, command: ReplayCommand): Promise<ReplayStatus> {
    const task = this.pending.then(async () => {
      await this.list();
      const run = this.run(id);
      try {
        await this.apply(run, command);
        this.host.publish(this.status(id));
        return this.status(id);
      } catch (error) {
        run.pacing.set(false);
        run.status.error = error instanceof Error ? error.message : "Replay command failed";
        this.host.publish(this.status(id));
        throw error;
      }
    });
    this.pending = task.catch(() => {});
    return task;
  }

  /** Step stops only after the real canonical writer acknowledges a commit. */
  committed(threadId: string, count: number, settled?: boolean, error?: string): void {
    for (const run of this.runs.values()) {
      if (!run.port?.threadIds().includes(threadId) || run.pacing.fenced) continue;
      run.status.cursor += count;
      run.status.eventCount = run.status.cursor + 1;
      run.boundaries.push(run.pacing.releasedOffset);
      if (threadId === run.status.rootThreadId && settled !== undefined) run.rootSettled = settled;
      if (error) { run.status.error = error; run.pacing.set(false); }
      if (run.pacing.stepping) run.pacing.set(false);
      this.host.publish(this.status(run.status.fixtureId));
    }
  }

  private async apply(run: Run, command: ReplayCommand): Promise<void> {
    run.status.error = null;
    switch (command.type) {
      case "play":
        await this.play(run); break;
      case "pause": run.pacing.set(false); break;
      case "setSpeed": run.pacing.set(run.pacing.playing, command.speed); break;
      case "restart": await this.rebuild(run, 0); break;
      case "seek": await this.seek(run, command.offsetMs); break;
      case "step":
        await this.step(run, command.direction); break;
      case "setLoop": this.setLoop(run, command); break;
      case "clearLoop": run.status.loop = null; break;
    }
  }

  private setLoop(run: Run, command: Extract<ReplayCommand, { type: "setLoop" }>): void {
    const loop = ReplayLoopSchema().parse({ a: command.a, b: command.b });
    if (loop.a.offsetMs >= loop.b.offsetMs || loop.b.offsetMs > run.status.durationMs) throw new Error("Loop must cover a nonempty range within the recording");
    run.status.loop = loop;
  }

  private async play(run: Run): Promise<void> {
    if (!run.port || (run.rootSettled && run.pacing.now() >= run.status.durationMs)) await this.rebuild(run, 0);
    run.pacing.set(true);
  }

  private async seek(run: Run, offset: number): Promise<void> {
    const target = Math.max(0, Math.min(run.status.durationMs, offset));
    if (!run.port || target < run.pacing.now()) await this.rebuild(run, target);
    else run.pacing.seek(target);
  }

  private async step(run: Run, direction: -1 | 1): Promise<void> {
    if (direction === -1) {
      const target = [...run.boundaries].reverse().find((at) => at < run.pacing.now() - 1) ?? 0;
      await this.rebuild(run, target);
    } else {
      if (!run.port) await this.rebuild(run, 0);
      run.pacing.step();
    }
  }

  private async rebuild(run: Run, target: number): Promise<void> {
    const started = performance.now();
    const phase = (name: string) => logger.info("Provider replay seek phase", { fixtureId: run.status.fixtureId, generation: run.status.generation, phase: name, elapsedMs: performance.now() - started, targetMs: target });
    if (run.port) {
      fenceProviderReplayGeneration({ fixtureId: run.status.fixtureId, generation: run.status.generation });
      run.port.fence();
      phase("fence");
      run.status.generation++;
      this.host.publish({ ...this.status(run.status.fixtureId), playing: false });
      await run.port.drainMcp();
      phase("mcp-drained");
      const threadIds = run.port.threadIds();
      for (const id of threadIds) {
        for (const child of this.host.children?.(id) ?? []) if (!threadIds.includes(child)) threadIds.push(child);
      }
      await this.host.retire(threadIds);
      phase("family-deleted");
    }
    const speed = run.pacing.speed;
    run.pacing = new ReplayPacing();
    run.pacing.set(false, speed);
    run.pacing.seek(target);
    run.status.cursor = 0;
    run.status.eventCount = 1;
    run.boundaries = [];
    run.rootSettled = false;
    const fresh = await this.host.start(run.status.fixtureId, run.pacing, { fixtureId: run.status.fixtureId, generation: run.status.generation });
    run.port = fresh.port;
    run.status.rootThreadId = fresh.threadId;
    phase("new-root-created");
  }

  private async tick(): Promise<void> {
    for (const run of this.runs.values()) {
      if (!run.pacing.playing) continue;
      const end = run.status.loop?.b.offsetMs ?? run.status.durationMs;
      if (run.pacing.now() >= end) {
        // Wall time can reach the end while startup, input gates or the writer still hold output.
        if (end >= run.status.durationMs && !run.rootSettled) continue;
        run.pacing.seek(end);
        if (run.status.loop) {
          const a = run.status.loop.a.offsetMs;
          void this.command(run.status.fixtureId, { type: "seek", offsetMs: a })
            .then(() => this.command(run.status.fixtureId, { type: "play" }))
            .catch(() => { /* command publishes its failure beside the transport. */ });
        }
      }
      this.host.publish(this.status(run.status.fixtureId));
    }
  }

  private run(id: string): Run {
    const run = this.runs.get(id);
    if (!run) throw new Error("Recording not found");
    return run;
  }

  /** Stop the driver's timer when the host shuts down. */
  dispose(): void { this.timer(); for (const run of this.runs.values()) run.port?.fence(); }
}
