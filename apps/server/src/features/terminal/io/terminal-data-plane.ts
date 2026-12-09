/**
 * Terminal output state owned by the terminal I/O worker: sequence numbers,
 * replay, checkpoints and flow control for every terminal. State is keyed by
 * the terminal's stable ptyId, so replay continues across phases, host
 * sessions and host restarts while each host session's output is checked
 * against the route main posted for it.
 */

import * as NodeBuffer from "node:buffer";
import { encodeTerminalDataFrame } from "@mcode/contracts/ws/terminal-legacy-binary";
import type { PtyHostEvent } from "../host/pty-host-protocol.js";
import type { PtyHostRoute } from "../host/pty-host-adapter.js";
import type { TerminalCheckpointSize, TerminalDataServerFrame, TerminalReattachResult } from "@mcode/contracts/ws/terminal-data-channel";
import { TerminalReplayBuffer, replayCapBytesForScrollback } from "../backends/legacy/terminal-replay-buffer.js";
import { TerminalFlowControl } from "./terminal-flow-control.js";
import { getDefaultTerminalSettingsDocument } from "@mcode/contracts/models/terminal-settings";

/** Output held for host sessions main has not routed yet, across all sessions. */
export const MAX_FENCED_OUTPUT_BYTES = 1_048_576;

type HostOutput = Extract<PtyHostEvent, { kind: "output" }>;
type HostExit = Extract<PtyHostEvent, { kind: "exit" }>;

/** Settings main forwards when the terminal settings change. */
export interface TerminalDataSettings {
  readonly scrollback: number;
  readonly highBytes: number;
  readonly lowBytes: number;
}

/** Settings in effect until main sends the user's. */
export function defaultTerminalDataSettings(): TerminalDataSettings {
  const { behavior, flowControl } = getDefaultTerminalSettingsDocument().terminal;
  return { scrollback: behavior.scrollback, highBytes: flowControl.serverHighBytes, lowBytes: flowControl.serverLowBytes };
}

/** An exit retained and replayed at its position in the terminal stream. */
export type TerminalExitFrame = Extract<TerminalDataServerFrame, { t: "exit" }>;

/** Where the data plane delivers what it produces. */
export interface TerminalDataSinks {
  /** One encoded stream record released by flow control, for every reading client. */
  frame(ptyId: string, bytes: Uint8Array): void;
  /** Command-phase output for main's action terminal events. */
  actionOutput(ptyId: string, bytes: Uint8Array): void;
  /** A host exit that waited behind its session's held output, now recorded. */
  releaseExit(event: HostExit): void;
  /** Held output outgrew its bound; the host that produced it must fail. */
  overflow(hostGeneration: string): void;
}

/** One reattach: the chunks to replay before the reply, then the reply. */
export interface TerminalReattach {
  readonly chunks: ReadonlyArray<{ readonly seq: number; readonly bytes: Uint8Array }>;
  readonly result: TerminalReattachResult;
}

interface RoutedSession {
  completed: boolean;
  readonly hostSessionId: string;
  readonly hostGeneration: string;
  readonly phase: "command" | "shell";
  /** The terminal's sequence when this session was routed; its outputSeq counts from here. */
  readonly outputOffset: number;
}

interface TerminalOutput {
  lifecycle: Extract<TerminalDataServerFrame, { t: "lifecycleSnapshot" }>["terminals"][number] | null;
  sequence: number;
  readonly replay: TerminalReplayBuffer;
  readonly flow: TerminalFlowControl;
  route: RoutedSession | null;
}

/** Output a host session sent before main routed it, and its exit if that came too. */
interface Fence {
  readonly hostGeneration: string;
  readonly outputs: HostOutput[];
  bytes: number;
  exit: HostExit | null;
}

/** Sequences, buffers and releases terminal output; see the file comment. */
export class TerminalDataPlane {
  private readonly terminals = new Map<string, TerminalOutput>();
  private readonly routedSessions = new Map<string, string>();
  private readonly fences = new Map<string, Fence>();
  private readonly abandonedSessions = new Map<string, string>();
  // A silent exit can beat main's route. Consume its completion on route or unroute.
  private readonly completedSessions = new Set<string>();
  private fencedBytes = 0;

  constructor(
    private readonly sinks: TerminalDataSinks,
    private settings: TerminalDataSettings,
  ) {}

  /** Starts a terminal's output state, paused until its client asks for output. */
  open(ptyId: string): void {
    if (this.terminals.has(ptyId)) return;
    const flow = new TerminalFlowControl({
      sink: (_sequence, bytes) => this.sinks.frame(ptyId, bytes),
      highBytes: this.settings.highBytes,
      lowBytes: this.settings.lowBytes,
    });
    flow.pause("client-request");
    const replay = new TerminalReplayBuffer(replayCapBytesForScrollback(this.settings.scrollback));
    this.terminals.set(ptyId, { sequence: 0, replay, flow, route: null, lifecycle: null });
  }

  /** Known process lifecycles, excluding reservations whose pending state main owns. */
  lifecycleSnapshot(): Extract<TerminalDataServerFrame, { t: "lifecycleSnapshot" }> {
    return { t: "lifecycleSnapshot", terminals: [...this.terminals.values()].flatMap(({ lifecycle }) => lifecycle ? [lifecycle] : []) };
  }

  /** Whether a terminal still owns retained output. */
  has(ptyId: string): boolean {
    return this.terminals.has(ptyId);
  }

  /** Drops a closed terminal's output state. */
  remove(ptyId: string): void {
    const terminal = this.terminals.get(ptyId);
    if (!terminal) return;
    if (terminal.route) this.routedSessions.delete(terminal.route.hostSessionId);
    this.terminals.delete(ptyId);
  }

  /** Applies new scrollback retention to every live replay buffer and new marks to later terminals. */
  updateSettings(settings: TerminalDataSettings): void {
    if (settings.scrollback !== this.settings.scrollback) {
      const cap = replayCapBytesForScrollback(settings.scrollback);
      for (const terminal of this.terminals.values()) terminal.replay.setCap(cap);
    }
    this.settings = settings;
  }

  /** Tracks a create sent to a host, before its running event or first output can arrive. */
  hostCreating(hostSessionId: string, hostGeneration: string): void {
    if (this.routedSessions.has(hostSessionId) || this.fences.has(hostSessionId)) return;
    this.fences.set(hostSessionId, { hostGeneration, outputs: [], bytes: 0, exit: null });
  }

  /**
   * Starts recording a running host session's output, then records what it
   * sent before main routed it. Its sequence continues from the terminal's
   * last one, so a new phase or a restarted host leaves no gap.
   */
  route(route: PtyHostRoute): boolean {
    // A route names a live terminal; opening it here keeps a session routed
    // without an open from holding its output, and its exit, forever.
    this.open(route.ptyId);
    const terminal = this.require(route.ptyId);
    this.recordRunningLifecycle(terminal, route);
    const alreadyCompleted = terminal.route?.hostSessionId === route.hostSessionId &&
      terminal.route.hostGeneration === route.hostGeneration && terminal.route.completed;
    if (terminal.route) this.routedSessions.delete(terminal.route.hostSessionId);
    const session: RoutedSession = {
      completed: this.completedSessions.delete(route.hostSessionId) || alreadyCompleted,
      hostSessionId: route.hostSessionId, hostGeneration: route.hostGeneration,
      phase: route.phase, outputOffset: terminal.sequence,
    };
    terminal.route = session;
    this.routedSessions.set(route.hostSessionId, route.ptyId);
    const fence = this.takeFence(route.hostSessionId);
    if (!fence) return !session.completed;
    for (const event of fence.outputs) this.recordHostOutput(route.ptyId, event);
    if (fence.exit) {
      session.completed = true;
      this.sinks.releaseExit(fence.exit);
    }
    return !session.completed;
  }

  /** Stops recording one host session; a later phase's route is left alone. */
  unroute(ptyId: string, hostSessionId: string): void {
    const terminal = this.terminals.get(ptyId);
    const route = terminal?.route;
    if (this.routedSessions.get(hostSessionId) === ptyId) this.routedSessions.delete(hostSessionId);
    if (terminal && route?.hostSessionId === hostSessionId) {
      terminal.route = null;
      if (!route.completed) this.abandon(hostSessionId, route.hostGeneration);
      return;
    }
    this.abandon(hostSessionId, undefined);
  }

  private abandon(hostSessionId: string, hostGeneration: string | undefined): void {
    if (this.completedSessions.delete(hostSessionId)) return;
    // A session main gave up on before routing it: its output has no terminal
    // to land in, but main still needs its exit.
    const fence = this.takeFence(hostSessionId);
    const generation = fence?.hostGeneration ?? hostGeneration;
    if (!fence?.exit && generation !== undefined) this.abandonedSessions.set(hostSessionId, generation);
    if (fence?.exit) this.sinks.releaseExit(fence.exit);
  }

  /** Records one host output event, holding it until main routes its session. */
  hostOutput(event: HostOutput): void {
    if (this.abandonedSessions.has(event.sessionId)) {
      this.abandonedSessions.set(event.sessionId, event.hostGeneration);
      return;
    }
    const ptyId = this.routedSessions.get(event.sessionId);
    if (ptyId !== undefined) {
      this.recordHostOutput(ptyId, event);
      return;
    }
    const fence = this.fences.get(event.sessionId) ?? { hostGeneration: event.hostGeneration, outputs: [], bytes: 0, exit: null };
    const bytes = event.dataBase64.length;
    if (this.fencedBytes + bytes > MAX_FENCED_OUTPUT_BYTES) {
      this.sinks.overflow(event.hostGeneration);
      return;
    }
    fence.outputs.push(event);
    fence.bytes += bytes;
    this.fencedBytes += bytes;
    this.fences.set(event.sessionId, fence);
  }

  /**
   * Holds a host exit behind its session's held output, so main sees the
   * exit only after that output is recorded. Returns false when nothing is held.
   */
  holdExit(event: HostExit): boolean {
    const abandoned = this.abandonedSessions.delete(event.sessionId);
    const ptyId = this.routedSessions.get(event.sessionId);
    const route = ptyId === undefined ? undefined : this.terminals.get(ptyId)?.route;
    if (route?.hostSessionId === event.sessionId && route.hostGeneration === event.hostGeneration) route.completed = true;
    const fence = this.fences.get(event.sessionId);
    if (!fence) {
      if (!route && !abandoned) this.completedSessions.add(event.sessionId);
      return false;
    }
    fence.exit = event;
    return true;
  }

  /** Forgets output held for a host generation that has exited. */
  hostExited(hostGeneration: string): void {
    for (const terminal of this.terminals.values()) {
      if (terminal.route?.hostGeneration === hostGeneration) terminal.route.completed = true;
    }
    for (const [sessionId, generation] of this.abandonedSessions) {
      if (generation === hostGeneration) this.abandonedSessions.delete(sessionId);
    }
    for (const [sessionId, fence] of this.fences) {
      if (fence.hostGeneration === hostGeneration) {
        this.completedSessions.add(sessionId);
        this.takeFence(sessionId);
      }
    }
  }

  /** Records output main synthesized, such as an action's command echo. */
  inject(ptyId: string, bytes: Uint8Array): void {
    const terminal = this.terminals.get(ptyId);
    if (terminal) this.record(terminal, ++terminal.sequence, encodeTerminalDataFrame(ptyId, terminal.sequence, bytes));
  }

  private recordRunningLifecycle(terminal: TerminalOutput, route: PtyHostRoute): void {
    if (!terminal.lifecycle || route.runSeq > terminal.lifecycle.runSeq) {
      terminal.lifecycle = { ptyId: route.ptyId, runSeq: route.runSeq, state: "running", exitCode: null };
    }
  }

  /** Appends exit to the same replay and flow-control stream as output. */
  exited(ptyId: string, exitCode: number | null, runSeq: number): void {
    const terminal = this.terminals.get(ptyId);
    if (!terminal) return;
    if (!terminal.lifecycle || runSeq >= terminal.lifecycle.runSeq) terminal.lifecycle = { ptyId, runSeq, state: "exited", exitCode };
    const seq = ++terminal.sequence;
    const exit = { t: "exit", ptyId, seq, runSeq, code: exitCode ?? 0, exitCode } satisfies TerminalDataServerFrame;
    this.record(terminal, seq, new TextEncoder().encode(JSON.stringify(exit)));
  }

  /** Holds a terminal's output for its client. Idempotent. */
  pause(ptyId: string): void {
    this.require(ptyId).flow.pause("client-request");
  }

  /** Releases the client's hold on a terminal's output. Idempotent. */
  resume(ptyId: string): void {
    this.require(ptyId).flow.release("client-request");
  }

  /** Holds or releases every terminal against the worst client socket's unsent bytes. */
  applyBufferedAmount(bufferedAmount: number): void {
    for (const { flow } of this.terminals.values()) {
      if (bufferedAmount > flow.marks.high) {
        flow.pause("socket-buffered");
      } else if (bufferedAmount < flow.marks.low) {
        flow.release("socket-buffered");
      }
    }
  }

  /**
   * Prepares a reconnecting client's restore: the chunks after lastSeq, or a
   * checkpoint or reset when the replay window no longer reaches back that far.
   */
  reattach(ptyId: string, lastSeq: number, cold = false): TerminalReattach {
    const { replay } = this.require(ptyId);
    const restore = cold ? replay.restoreCold() : null;
    if (restore?.mode === "checkpoint") {
      return {
        chunks: restore.chunks,
        result: {
          mode: "checkpoint", checkpoint: restore.checkpoint.data,
          checkpointThrough: restore.checkpoint.seq, replayThrough: replay.latest,
          size: restore.checkpoint.size,
        },
      };
    }
    if (restore?.mode === "reset") return { chunks: [], result: { mode: "reset", discardThrough: restore.discardThrough } };
    const delta = restore ? { chunks: restore.chunks, gapped: false } : replay.replay(lastSeq);
    if (delta.gapped) return { chunks: [], result: { mode: "reset", discardThrough: replay.latest } };
    return { chunks: delta.chunks, result: { mode: "delta", replayThrough: replay.latest } };
  }

  /** Saves a bounded serialized renderer state for a later cold mount. */
  checkpoint(ptyId: string, seq: number, data: string, size?: TerminalCheckpointSize): { accepted: boolean } {
    return { accepted: this.require(ptyId).replay.checkpointAt(seq, data, size) };
  }

  private recordHostOutput(ptyId: string, event: HostOutput): void {
    const terminal = this.terminals.get(ptyId);
    const route = terminal?.route;
    if (!terminal || !route || route.hostSessionId !== event.sessionId || route.hostGeneration !== event.hostGeneration) return;
    const sequence = route.outputOffset + Number(event.outputSeq);
    if (sequence <= terminal.sequence) return;
    terminal.sequence = sequence;
    const bytes = NodeBuffer.Buffer.from(event.dataBase64, "base64");
    this.record(terminal, sequence, encodeTerminalDataFrame(ptyId, sequence, bytes));
    if (route.phase === "command") this.sinks.actionOutput(ptyId, bytes);
  }

  private record(terminal: TerminalOutput, sequence: number, bytes: Uint8Array): void {
    terminal.replay.record(sequence, bytes);
    terminal.flow.push(sequence, bytes);
  }

  private takeFence(hostSessionId: string): Fence | undefined {
    const fence = this.fences.get(hostSessionId);
    if (!fence) return undefined;
    this.fences.delete(hostSessionId);
    this.fencedBytes -= fence.bytes;
    return fence;
  }

  private require(ptyId: string): TerminalOutput {
    const terminal = this.terminals.get(ptyId);
    if (!terminal) throw new Error(`PTY not found: ${ptyId}`);
    return terminal;
  }
}
