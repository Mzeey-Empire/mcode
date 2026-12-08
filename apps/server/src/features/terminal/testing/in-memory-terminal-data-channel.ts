import type { PtyHostRoute, TerminalDataChannel, TerminalDataEvent } from "../host/pty-host-adapter.js";
import type { PtyHostEvent } from "../host/pty-host-protocol.js";
import type { TerminalReattachResult } from "../backends/terminal-backend.js";
import { TerminalDataPlane, defaultTerminalDataSettings, type TerminalDataSettings } from "../io/terminal-data-plane.js";

/**
 * The terminal data plane on the calling thread, where the IO worker would run
 * it, for host test doubles. It serves no data socket, so every frame reaches
 * subscribers as a relayed legacy event.
 */
export class InMemoryTerminalDataChannel implements TerminalDataChannel {
  private readonly listeners = new Set<(event: TerminalDataEvent) => void>();
  private readonly plane: TerminalDataPlane;

  /** `releaseExit` receives a held exit once its session's output is recorded or dropped. */
  constructor(releaseExit: (event: PtyHostEvent) => void) {
    this.plane = new TerminalDataPlane({
      output: (ptyId, seq, bytes) => this.publish({ kind: "legacyData", ptyId, seq, bytes }),
      exit: (frame) => this.publish({ kind: "legacyExit", ...frame }),
      actionOutput: (ptyId, bytes) => this.publish({ kind: "actionOutput", ptyId, bytes }),
      releaseExit,
      overflow: () => {
        throw new Error("Held PTY output exceeded its bound");
      },
    }, defaultTerminalDataSettings());
  }

  /** Routes a terminal's output to one host session. */
  route(route: PtyHostRoute): void {
    this.plane.route(route);
  }

  /** Drops a terminal's output route when it still names the session. */
  unroute(ptyId: string, hostSessionId: string): void {
    this.plane.unroute(ptyId, hostSessionId);
  }

  /**
   * Takes the host events the worker keeps: every output batch, and an exit
   * that waits behind output held for a route. Returns false for an event the
   * worker would pass to main.
   */
  takeHostEvent(event: PtyHostEvent): boolean {
    if (event.kind === "output") {
      this.plane.hostOutput(event);
      return true;
    }
    return event.kind === "exit" && this.plane.holdExit(event);
  }

  /** Starts a terminal's output state. */
  open(ptyId: string): void {
    this.plane.open(ptyId);
  }

  /** Records synthesized output. */
  inject(ptyId: string, bytes: Uint8Array): void {
    this.plane.inject(ptyId, bytes);
  }

  /** Sends a terminal's exit after its output. */
  exited(ptyId: string, exitCode: number | null): void {
    this.plane.exited(ptyId, exitCode);
  }

  /** Drops a terminal's output state. */
  remove(ptyId: string): void {
    this.plane.remove(ptyId);
  }

  /** Applies terminal data settings. */
  updateSettings(settings: TerminalDataSettings): void {
    this.plane.updateSettings(settings);
  }

  /** Observes action output and relayed legacy output. */
  subscribeTerminalData(listener: (event: TerminalDataEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** No data socket runs on the calling thread. */
  dataChannel(): null {
    return null;
  }

  /** Holds a terminal's output for its client. */
  legacyPause(ptyId: string): void {
    this.plane.pause(ptyId);
  }

  /** Releases the client's hold on a terminal's output. */
  legacyResume(ptyId: string): void {
    this.plane.resume(ptyId);
  }

  /** Applies main socket backpressure. */
  legacyBufferedAmount(bytes: number): void {
    this.plane.applyBufferedAmount(bytes);
  }

  /** Replays through the relayed legacy output, then resolves with the reply. */
  async legacyReattach(ptyId: string, lastSeq: number, cold: boolean): Promise<TerminalReattachResult> {
    const { chunks, result } = this.plane.reattach(ptyId, lastSeq, cold);
    for (const { seq, bytes } of chunks) this.publish({ kind: "legacyData", ptyId, seq, bytes });
    return result;
  }

  /** Saves a renderer checkpoint. */
  async legacyCheckpoint(ptyId: string, seq: number, data: string): Promise<{ accepted: boolean }> {
    return this.plane.checkpoint(ptyId, seq, data);
  }

  private publish(event: TerminalDataEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}
