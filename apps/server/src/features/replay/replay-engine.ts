import { ReplayCommandSchema, ReplayLoopSchema, type ReplayCommand, type ReplayFixtureV1, type ReplayGeneration, type ReplayStatus } from "@mcode/contracts/models/replay";
import { ReplayScratchWriter, replayIdentity } from "./scratch-writer.js";
import { REPLAY_METHOD_ACCESS } from "../../application/transport/replay-method-access.js";

/** Wall time anchors dates while elapsed time and timer delivery drive playback. */
export interface ReplayClock {
  now(): number;
  wallNow(): number;
  schedule(callback: () => void, delayMs: number): () => void;
}

/** Playback advances monotonically between wall-clock anchors. */
export const replayClock: ReplayClock = {
  now: () => performance.now(),
  wallNow: () => Date.now(),
  schedule: (callback, delayMs) => {
    const timer = setTimeout(callback, delayMs);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

interface Playback {
  fixture: ReplayFixtureV1;
  status: ReplayStatus;
  anchorTime: number;
  anchorOffset: number;
  timestampAnchor: number;
  timerEpoch: number;
  cancel?: () => void;
}

/** One serialized command queue owns all fixture clocks and generation swaps for this server. */
export class ReplayEngine {
  private readonly playbacks = new Map<string, Playback>();
  private queue: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(private readonly fixtures: readonly ReplayFixtureV1[], private readonly scratch: ReplayScratchWriter,
    private readonly clock: ReplayClock = replayClock, private readonly publish: (status: ReplayStatus) => void = () => {}) {}

  /** Server restart explicitly initializes every fixture paused at zero in a fresh generation. */
  initialize(): Promise<void> {
    return this.enqueue(() => {
      for (const fixture of this.fixtures) {
        const generation = this.scratch.claim(fixture);
        const timestampAnchor = this.wallNow();
        this.scratch.rebuild(fixture, generation, 0, 0, timestampAnchor);
        const status: ReplayStatus = { fixtureId: fixture.id, title: fixture.title,
          rootThreadId: replayIdentity(fixture.id, fixture.rootThreadId),
          threadIds: fixture.threads.map((thread) => replayIdentity(fixture.id, thread.id)),
          generation, cursor: 0, eventCount: fixture.events.length, offsetMs: 0, durationMs: fixture.durationMs, playing: false, speed: 1,
          loop: null, replayTime: new Date(timestampAnchor).toISOString(), error: null };
        this.playbacks.set(fixture.id, { fixture, status, timestampAnchor, anchorTime: this.clock.now(), anchorOffset: 0, timerEpoch: 0 });
      }
    });
  }

  /** Catalogue and status reads share the command queue across clients. */
  list(): Promise<ReplayStatus[]> {
    return this.enqueue(() => [...this.playbacks.values()].map((playback) => this.copy(playback)));
  }

  /** Gets a consistent server-owned playback position. */
  status(fixtureId: string): Promise<ReplayStatus> {
    return this.enqueue(() => this.copy(this.playback(fixtureId)));
  }

  /** Stable visible thread identity across every generation. */
  threadId(fixtureId: string, original: string): string { return replayIdentity(fixtureId, original); }

  /** Stable turn identity across every generation. */
  turnId(fixtureId: string, original: string): string { return replayIdentity(fixtureId, original); }

  /** Tags ordinary reads using persisted ownership rather than a user-controlled thread title. */
  generationForThread(threadId: string): ReplayGeneration | undefined {
    for (const playback of this.playbacks.values()) {
      if (playback.status.threadIds.includes(threadId)) return { fixtureId: playback.fixture.id, generation: playback.status.generation };
    }
    return undefined;
  }

  /** Replay has no unsaved suffix: both recovery cursors share this committed position. */
  positionForThread(threadId: string): number {
    return this.scratch.positionForThread(threadId);
  }

  /** Ordinary mutations cannot start providers or alter a replay-owned scratch thread. */
  assertMutable(threadId: string): void {
    if (this.scratch.owns(threadId)) throw new Error("Replay threads are read-only");
  }

  /** Unclassified requests retain the mutation default at the dev-only boundary. */
  isReadMethod(method: string): boolean {
    return Object.hasOwn(REPLAY_METHOD_ACCESS, method) && Reflect.get(REPLAY_METHOD_ACCESS, method) === "read";
  }

  /** Rejects project deletion before any teardown can touch replay-owned state. */
  assertProjectMutable(workspaceId: string): void {
    if (this.scratch.ownsProject(workspaceId)) throw new Error("Replay projects are read-only");
  }

  /** Captures a message reader's generation while its ownership row still exists. */
  generationForMessage(messageId: string): ReplayGeneration | undefined {
    const threadId = this.scratch.threadForMessage(messageId);
    return threadId ? this.generationForThread(threadId) : undefined;
  }

  /** Captures a nested tool reader's generation before a rebuild can replace its rows. */
  generationForToolCall(toolCallId: string): ReplayGeneration | undefined {
    const threadId = this.scratch.threadForToolCall(toolCallId);
    return threadId ? this.generationForThread(threadId) : undefined;
  }

  /** Parses external commands before entering the sole serialized writer queue. */
  async command(fixtureId: string, input: ReplayCommand): Promise<ReplayStatus> {
    const command = ReplayCommandSchema().parse(input);
    if (command.type === "setLoop") ReplayLoopSchema().parse({ a: command.a, b: command.b });
    return this.enqueue(() => {
      if (this.disposed) throw new Error("Replay engine is closed");
      const playback = this.playback(fixtureId);
      if (command.type === "setLoop") this.validateLoop(playback, command);
      this.cancel(playback);
      const settledAt = this.clock.now();
      const generation = playback.status.generation;
      try {
        if (command.type === "play" || command.type === "setSpeed" || command.type === "setLoop" || command.type === "clearLoop") {
          this.settle(playback, settledAt);
        }
        this.execute(playback, command, settledAt);
        playback.status.error = null;
      } catch {
        playback.status.playing = false;
        playback.status.error = "Replay write failed";
      }
      this.anchor(playback, playback.status.generation === generation ? settledAt : this.clock.now());
      this.publish(this.copy(playback));
      this.schedule(playback);
      return this.copy(playback);
    });
  }

  /** Drains already delivered timer work without replacing the real writer. */
  idle(): Promise<void> { return this.queue; }

  /** Cancels this engine's own timers at server shutdown. */
  dispose(): void {
    this.disposed = true;
    for (const playback of this.playbacks.values()) this.cancel(playback);
  }

  private enqueue<T>(operation: () => T): Promise<T> {
    if (this.disposed) return Promise.reject(new Error("Replay engine is closed"));
    const result = this.queue.then(operation);
    this.queue = result.then(() => {}, () => {});
    return result;
  }

  private playback(id: string): Playback {
    const playback = this.playbacks.get(id);
    if (!playback) throw new Error("Unknown replay fixture");
    return playback;
  }

  private execute(playback: Playback, command: ReplayCommand, settledAt: number): void {
    const { status, fixture } = playback;
    switch (command.type) {
      case "play":
        this.play(playback);
        break;
      case "pause": this.pause(playback, settledAt); break;
      case "setSpeed": status.speed = command.speed; break;
      case "seek": {
        const offset = Math.max(0, Math.min(status.durationMs, command.offsetMs));
        this.rebuild(playback, this.cursorAt(fixture, offset), offset);
        break;
      }
      case "step": this.step(playback, command.direction); break;
      case "restart": status.playing = false; this.rebuild(playback, 0, 0); break;
      case "setLoop": status.loop = { a: command.a, b: command.b }; break;
      case "clearLoop": status.loop = null; break;
    }
  }

  /** Pausing publishes nothing: it freezes the clock where it stands and leaves due events for the next play to commit. */
  private pause(playback: Playback, settledAt: number): void {
    const { status } = playback;
    if (status.playing) {
      status.offsetMs = Math.min(this.elapsedOffset(playback, settledAt), status.loop?.b.offsetMs ?? status.durationMs);
      status.replayTime = new Date(playback.timestampAnchor + status.offsetMs).toISOString();
    }
    status.playing = false;
  }

  private step(playback: Playback, direction: 1 | -1): void {
    const { status, fixture } = playback;
    status.playing = false;
    const cursor = Math.max(0, Math.min(fixture.events.length, status.cursor + direction));
    this.rebuild(playback, cursor, fixture.events[cursor - 1]?.atMs ?? 0);
  }

  private play(playback: Playback): void {
    const { status, fixture } = playback;
    // Completion is the cursor alone: stepping into events tied at durationMs leaves events still to apply.
    if (status.cursor === fixture.events.length) this.rebuild(playback, 0, 0);
    status.playing = fixture.events.length > 0;
  }

  private settle(playback: Playback, settledAt: number): void {
    const { status, fixture } = playback;
    if (!status.playing) return;
    const offset = this.elapsedOffset(playback, settledAt);
    let cursor = this.cursorAt(fixture, offset);
    const loop = status.loop;
    const loopToRestart = loop && cursor >= loop.b.cursor && offset >= loop.b.offsetMs ? loop : null;
    if (loop) cursor = Math.min(cursor, loop.b.cursor - 1);
    this.scratch.advance(fixture, status.generation, status.cursor, cursor, offset, playback.timestampAnchor);
    status.cursor = cursor;
    status.offsetMs = loopToRestart ? loopToRestart.b.offsetMs : offset;
    status.replayTime = new Date(playback.timestampAnchor + status.offsetMs).toISOString();
    if (loopToRestart) {
      this.rebuild(playback, loopToRestart.a.cursor, loopToRestart.a.offsetMs);
      return;
    }
    if (cursor === fixture.events.length) status.playing = false;
  }

  private elapsedOffset(playback: Playback, settledAt: number): number {
    return Math.min(playback.status.durationMs, playback.anchorOffset + (settledAt - playback.anchorTime) * playback.status.speed);
  }

  private rebuild(playback: Playback, cursor: number, offsetMs: number): void {
    const generation = playback.status.generation + 1;
    const timestampAnchor = this.wallNow() - offsetMs;
    this.scratch.rebuild(playback.fixture, generation, cursor, offsetMs, timestampAnchor);
    playback.timestampAnchor = timestampAnchor;
    playback.status.generation = generation;
    playback.status.cursor = cursor;
    playback.status.offsetMs = offsetMs;
    playback.status.replayTime = new Date(timestampAnchor + offsetMs).toISOString();
    if (cursor === playback.fixture.events.length) playback.status.playing = false;
  }

  private cursorAt(fixture: ReplayFixtureV1, offset: number): number {
    const index = fixture.events.findIndex((event) => event.atMs > offset);
    return index < 0 ? fixture.events.length : index;
  }

  private wallNow(): number { return this.clock.wallNow(); }

  private anchor(playback: Playback, time: number): void {
    playback.anchorTime = time;
    playback.anchorOffset = playback.status.offsetMs;
  }

  private cancel(playback: Playback): void {
    playback.cancel?.();
    playback.cancel = undefined;
    playback.timerEpoch++;
  }

  private schedule(playback: Playback): void {
    if (!playback.status.playing) return;
    const epoch = playback.timerEpoch;
    const generation = playback.status.generation;
    const nextEvent = playback.fixture.events[playback.status.cursor]?.atMs ?? playback.status.durationMs;
    const next = Math.min(nextEvent, this.scratch.nextLiveAt(playback.fixture, playback.status.cursor) ?? nextEvent);
    const boundary = playback.status.loop?.b.offsetMs ?? playback.status.durationMs;
    const delay = Math.max(1, Math.min(50, (Math.min(next, boundary) - playback.status.offsetMs) / playback.status.speed));
    playback.cancel = this.clock.schedule(() => {
      if (this.disposed) return;
      void this.enqueue(() => {
        if (playback.timerEpoch !== epoch || playback.status.generation !== generation) return;
        const settledAt = this.clock.now();
        try { this.settle(playback, settledAt); }
        catch { playback.status.playing = false; playback.status.error = "Replay write failed"; }
        this.anchor(playback, playback.status.generation === generation ? settledAt : this.clock.now());
        this.publish(this.copy(playback));
        this.schedule(playback);
      });
    }, delay);
  }

  private validateLoop(playback: Playback, command: Extract<ReplayCommand, { type: "setLoop" }>): void {
    for (const boundary of [command.a, command.b]) {
      const previous = playback.fixture.events[boundary.cursor - 1]?.atMs ?? 0;
      const next = playback.fixture.events[boundary.cursor]?.atMs ?? playback.status.durationMs;
      if (boundary.cursor > playback.fixture.events.length || boundary.offsetMs < previous || boundary.offsetMs > next) {
        throw new Error("Loop cursor does not match fixture time");
      }
    }
  }

  private copy(playback: Playback): ReplayStatus { return structuredClone(playback.status); }
}
