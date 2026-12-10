import type { PtyHostRoute, TerminalDataChannel, TerminalDataEvent } from "../host/pty-host-adapter.js";
import type { PtyHostEvent } from "../host/pty-host-protocol.js";
import { decodeTerminalDataFrame, TERMINAL_DATA_TAG } from "@mcode/contracts/ws/terminal-legacy-binary";
import { TerminalDataServerFrameSchema } from "@mcode/contracts/ws/terminal-data-channel";
import { TerminalDataPlane, defaultTerminalDataSettings, type TerminalDataSettings, type TerminalExitFrame, type TerminalReattach } from "../io/terminal-data-plane.js";

/**
 * The terminal data plane on the calling thread, where the IO worker would run
 * it, for host test doubles. It serves no data socket: tests read what the
 * socket would send through onOutput and onExit, and drive what a client
 * sends through pause, resume, reattach and checkpoint.
 */
export class InMemoryTerminalDataChannel implements TerminalDataChannel {
  /** This test channel admits no socket input. */
  stopInputAdmission(): void {}
  private readonly listeners = new Set<(event: TerminalDataEvent) => void>();
  private readonly outputListeners = new Set<(ptyId: string, seq: number, bytes: Uint8Array) => void>();
  private readonly exitListeners = new Set<(frame: TerminalExitFrame) => void>();
  private readonly plane: TerminalDataPlane;

  /** `releaseExit` receives a held exit once its session's output is recorded or dropped. */
  constructor(releaseExit: (event: PtyHostEvent) => void) {
    this.plane = new TerminalDataPlane({
      frame: (ptyId, bytes) => {
        if (bytes[0] === TERMINAL_DATA_TAG) {
          const { seq, payload } = decodeTerminalDataFrame(bytes);
          for (const listener of this.outputListeners) listener(ptyId, seq, payload);
        } else {
          const frame = TerminalDataServerFrameSchema().parse(JSON.parse(new TextDecoder().decode(bytes)));
          if (frame.t === "exit") for (const listener of this.exitListeners) listener(frame);
        }
      },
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
  exited(ptyId: string, exitCode: number | null, runSeq: number): void {
    this.plane.exited(ptyId, exitCode, runSeq);
  }

  /** Drops a terminal's output state. */
  remove(ptyId: string): void {
    this.plane.remove(ptyId);
  }

  /** Applies terminal data settings. */
  updateSettings(settings: TerminalDataSettings): void {
    this.plane.updateSettings(settings);
  }

  /** Observes action output. */
  subscribeTerminalData(listener: (event: TerminalDataEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** No data socket runs on the calling thread. */
  dataChannel(): null {
    return null;
  }

  /** Observes the output frames the data socket would send, in release order. */
  onOutput(listener: (ptyId: string, seq: number, bytes: Uint8Array) => void): () => void {
    this.outputListeners.add(listener);
    return () => this.outputListeners.delete(listener);
  }

  /** Observes the exit frames the data socket would send, each after its terminal's output. */
  onExit(listener: (frame: TerminalExitFrame) => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  /** What a client's pause frame does. */
  pause(ptyId: string): void {
    this.plane.pause(ptyId);
  }

  /** What a client's resume frame does. */
  resume(ptyId: string): void {
    this.plane.resume(ptyId);
  }

  /** Applies the worst data socket's unsent bytes. */
  applyBufferedAmount(bytes: number): void {
    this.plane.applyBufferedAmount(bytes);
  }

  /** What a client's reattach frame does: the chunks sent before the reply, then the reply. */
  reattach(ptyId: string, lastSeq: number, cold = false): TerminalReattach {
    return this.plane.reattach(ptyId, lastSeq, cold);
  }

  /** What a client's checkpoint frame does. */
  checkpoint(ptyId: string, seq: number, data: string): { accepted: boolean } {
    return this.plane.checkpoint(ptyId, seq, data);
  }

  private publish(event: TerminalDataEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}
