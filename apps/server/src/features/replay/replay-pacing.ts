/** Session-only recording clock. Auxiliary lanes retain their own wall-clock pacing. */
export class ReplayPacing {
  private anchor = performance.now();
  private offset = 0;
  private listeners = new Set<() => void>();
  playing = false;
  speed = 1;
  target: number | undefined;
  stepping = false;
  fenced = false;
  private originMicroseconds = 0;
  releasedOffset = 0;
  awaitingOutput = false;
  private outputOwner?: object;

  /** Ignore discovery and idle time before the recorded create-and-send action. */
  origin(microseconds: number): void { this.originMicroseconds = microseconds; }

  /** Current recording offset in milliseconds, independent of wall-clock timestamps. */
  now(): number {
    return this.offset + (this.playing ? (performance.now() - this.anchor) * this.speed : 0);
  }

  /** Re-arm pending lane output and approval answers after a transport change. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Preserve the current position when changing playback rate or holding output. */
  set(playing: boolean, speed = this.speed): void {
    this.offset = this.now();
    this.anchor = performance.now();
    this.playing = playing;
    this.speed = speed;
    this.target = undefined;
    this.stepping = false;
    this.changed();
  }

  /** Release a prefix immediately, holding every lane after the target. */
  seek(target: number): void {
    this.offset = target;
    this.anchor = performance.now();
    this.playing = false;
    this.stepping = false;
    this.target = target;
    this.changed();
  }

  /** Release wire lines until the driver observes the next durable canonical batch. */
  step(): void {
    this.set(false);
    this.stepping = true;
    this.changed();
  }

  /** Remember source time even while the transport clock is pinned to a seek target. */
  released(t: number, owner: object): void {
    this.releasedOffset = (t - this.originMicroseconds) / 1000;
    this.awaitingOutput = this.stepping || this.target !== undefined;
    this.outputOwner = owner;
  }

  /** Release another step line only after the adapter has drained this line's canonical writes. */
  processed(owner: object): void {
    if (this.outputOwner !== owner) return;
    this.awaitingOutput = false;
    this.changed();
  }

  /** Only the lane currently held for processing may acknowledge the pending output. */
  requiresAcknowledgement(owner: object): boolean { return this.awaitingOutput && this.outputOwner === owner; }

  /** Returns infinity for held output, zero for a prefix, or the scaled lane delay. */
  delay(t: number, approval = false): number {
    if (this.fenced) return Infinity;
    // Subtract integer source timestamps before converting, just as the catalogue does.
    const at = (t - this.originMicroseconds) / 1000;
    if (this.awaitingOutput && !approval) return Infinity;
    if (this.stepping) { this.offset = Math.max(this.offset, at); return 0; }
    if (this.target !== undefined) return at <= this.target ? 0 : Infinity;
    return this.playing ? Math.max(0, (at - this.now()) / this.speed) : Infinity;
  }

  /** Invalidate callbacks before retiring this generation's processes and thread family. */
  fence(): void { this.fenced = true; this.set(false); }

  private changed(): void { for (const listener of this.listeners) listener(); }
}
