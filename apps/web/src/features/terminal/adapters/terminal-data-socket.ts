import {
  TerminalDataServerFrameSchema,
  type TerminalDataClientFrame,
  type TerminalDataServerFrame,
  type TerminalCheckpointSize,
} from "@mcode/contracts/ws/terminal-data-channel";
import { TERMINAL_DATA_TAG, decodeTerminalDataFrame } from "@mcode/contracts/ws/terminal-legacy-binary";
import {
  emitPtyData,
  emitPtyExit,
  emitPtyReconnectGap,
  emitPtyInputRejected,
  ptyIdsWithDataListener,
  type PtyDataPayload,
  type PtyExitPayload,
} from "./pty-data-registry";
import type { TerminalClientReattachResult } from "./terminal-client";
import { Effect } from "effect";
import { startBoundary } from "@mcode/shared/effect";

const RECONNECT_MIN_MS = 250;
const RECONNECT_MAX_MS = 5_000;
/** A reattach or checkpoint whose reply never arrives must not leave its view waiting. */
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_INPUT_FRAME_BYTES = 65_536;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

/** What the terminal view reads and writes on the data socket. */
export interface TerminalDataClient {
  /** Sends keystrokes while connected; disconnected writes are dropped with a notice. */
  write(ptyId: string, data: string): void;
  /** Resolves when the worker admits or rejects this write; disconnected input is dropped. */
  writeConfirmed(ptyId: string, data: string): Promise<boolean>;
  /** Sends dimensions on the same ordered channel as subsequent input. */
  resize(ptyId: string, cols: number, rows: number): Promise<void>;
  /** Asks the server to hold a terminal's output. Idempotent; the latest request is replayed after a reconnect. */
  pause(ptyId: string): void;
  /** Asks the server to release a terminal's output. Idempotent. */
  resume(ptyId: string): void;
  /** Replays retained output as output frames on this socket, then resolves with how it was restored. */
  reattach(ptyId: string, lastSeq: number, cold?: boolean): Promise<TerminalClientReattachResult>;
  /** Saves a bounded serialized renderer state for a later cold mount. */
  checkpoint(ptyId: string, seq: number, data: string, size?: TerminalCheckpointSize): Promise<{ accepted: boolean }>;
}

/** The slice of a browser WebSocket the data socket uses. */
export type TerminalDataWebSocket = Pick<
  WebSocket,
  "binaryType" | "readyState" | "onopen" | "onclose" | "onmessage" | "send" | "close"
>;

type LifecycleHandler = (entry: Extract<TerminalDataServerFrame, { t: "lifecycleSnapshot" }>["terminals"][number]) => void;

/** How a data socket finds its server and reports what the rest of the app must hear. */
export interface TerminalDataSocketOptions {
  /** The data socket's URL; `fresh` is set on a retry, when the server may have restarted on another port. */
  readonly resolveUrl: (fresh: boolean) => Promise<string>;
  /** Opens a WebSocket; replaced by tests. */
  readonly connect?: (url: string) => TerminalDataWebSocket;
  /** Refreshes authoritative records whenever the data connection opens. */
  readonly onOpen?: () => void;
  /** Updates lifecycle immediately, including while the view is paused or absent. */
  readonly onLifecycle?: LifecycleHandler | Promise<LifecycleHandler>;
}

interface PendingRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface ReconnectOutput {
  readonly frames: Array<PtyDataPayload | PtyExitPayload>;
}

const OPEN = 1;

/**
 * The client end of the terminal I/O worker's data socket. Input, flow control,
 * reattach, checkpoint, output and exit all travel on it, so typing never
 * waits on the server's main event loop. It keeps itself connected, and after
 * a drop reattaches every view that is still listening with that view's last seq.
 */
export class TerminalDataSocket implements TerminalDataClient {
  private onLifecycle: LifecycleHandler | undefined;
  private socket: TerminalDataWebSocket | null = null;
  private connecting = false;
  private disposed = false;
  private hasOpened = false;
  private reconnectDelay = RECONNECT_MIN_MS;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private cancelReconnect: () => void = () => undefined;
  private closeSocket: () => void = () => undefined;
  private attempts = 0;
  private nextRequestId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly confirmedWrites = new Map<number, (accepted: boolean) => void>();
  private readonly onOpen: Array<() => void> = [];
  private readonly reconnectOutput = new Map<string, ReconnectOutput>();
  private readonly flow = new Map<string, "pause" | "resume">();
  private readonly needsCatchUp = new Set<string>();
  private readonly lastSeq = new Map<string, number>();

  constructor(private readonly options: TerminalDataSocketOptions) {}

  /** Starts connecting if no socket is open or opening. Safe to call at any time. */
  connect(): void {
    if (this.disposed || this.socket || this.connecting || this.reconnectTimer) return;
    this.connecting = true;
    // After any drop the server may have restarted on another port, so ask again.
    const fresh = this.hasOpened || this.attempts > 0;
    this.attempts += 1;
    // Loading the store after transport initialization avoids an import cycle;
    // opening only after it loads keeps lifecycle delivery synchronous.
    Promise.all([this.options.resolveUrl(fresh), this.options.onLifecycle]).then(
      ([url, onLifecycle]) => {
        this.onLifecycle = onLifecycle;
        this.openSocket(url);
      },
      () => {
        this.connecting = false;
        this.scheduleReconnect();
      },
    );
  }

  /** Stops reconnecting and closes the socket. */
  dispose(): void {
    this.disposed = true;
    this.cancelReconnect();
    this.reconnectTimer = null;
    this.rejectPending(new Error("Terminal data socket closed"));
    this.onOpen.length = 0;
    this.reconnectOutput.clear();
    this.closeSocket();
    this.socket = null;
  }

  /** Records the last seq a view painted, which a reconnect reattaches from. */
  setLastSeq(ptyId: string, seq: number): void {
    this.lastSeq.set(ptyId, Math.max(this.lastSeq.get(ptyId) ?? -1, seq));
  }

  /** Forgets a closed view's replay and flow state. */
  deleteLastSeq(ptyId: string): void {
    this.lastSeq.delete(ptyId);
    this.flow.delete(ptyId);
    this.needsCatchUp.delete(ptyId);
    this.reconnectOutput.delete(ptyId);
  }

  write(ptyId: string, data: string): void {
    this.sendInput(ptyId, data);
  }

  writeConfirmed(ptyId: string, data: string): Promise<boolean> {
    if (!this.isOpen()) {
      emitPtyInputRejected(ptyId);
      this.connect();
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      const id = this.nextRequestId++;
      this.confirmedWrites.set(id, resolve);
      this.sendInput(ptyId, data, id);
    });
  }

  private sendInput(ptyId: string, data: string, id?: number): void {
    if (!this.isOpen()) {
      emitPtyInputRejected(ptyId);
      this.connect();
      return;
    }
    const bytes = encoder.encode(data);
    const frames: TerminalDataClientFrame[] = [];
    let start = 0;
    do {
      let end = Math.min(start + MAX_INPUT_FRAME_BYTES, bytes.length);
      // A continuation byte belongs to the character that starts in this frame.
      while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end -= 1;
      frames.push({ t: "write", ptyId, data: decoder.decode(bytes.subarray(start, end)), ...(end < bytes.length ? { more: true } : {}), id });
      start = end;
    } while (start < bytes.length);
    const socket = this.socket;
    for (const frame of frames) {
      if (this.socket !== socket || !this.isOpen()) {
        emitPtyInputRejected(ptyId);
        return;
      }
      socket?.send(JSON.stringify(frame));
    }
  }

  resize(ptyId: string, cols: number, rows: number): Promise<void> {
    const send = () => this.socket?.send(JSON.stringify({ t: "resize", ptyId, cols, rows } satisfies TerminalDataClientFrame));
    if (this.isOpen()) send();
    else {
      this.onOpen.push(send);
      this.connect();
    }
    return Promise.resolve();
  }

  pause(ptyId: string): void {
    this.requestFlow(ptyId, "pause");
  }

  resume(ptyId: string): void {
    this.requestFlow(ptyId, "resume");
  }

  async reattach(ptyId: string, lastSeq: number, cold?: boolean): Promise<TerminalClientReattachResult> {
    const result = await this.request((id) => {
      this.flow.set(ptyId, "resume");
      return { t: "reattach", id, ptyId, lastSeq, ...(cold === undefined ? {} : { cold }) };
    });
    this.needsCatchUp.delete(ptyId);
    return result as TerminalClientReattachResult;
  }

  async checkpoint(ptyId: string, seq: number, data: string, size?: TerminalCheckpointSize): Promise<{ accepted: boolean }> {
    return (await this.request((id) => ({ t: "checkpoint", id, ptyId, seq, data, size }))) as { accepted: boolean };
  }

  private isOpen(): boolean {
    return this.socket?.readyState === OPEN;
  }

  private requestFlow(ptyId: string, state: "pause" | "resume"): void {
    this.flow.set(ptyId, state);
    if (state === "pause") this.needsCatchUp.add(ptyId);
    if (this.isOpen()) {
      this.socket?.send(JSON.stringify({ t: state, ptyId } satisfies TerminalDataClientFrame));
      if (state === "resume" && this.needsCatchUp.has(ptyId)) this.reattachViews([ptyId]);
    }
    else this.connect();
  }

  private request(frame: (id: number) => TerminalDataClientFrame): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = this.nextRequestId;
      this.nextRequestId += 1;
      let timer!: ReturnType<typeof setTimeout>;
      let finishTimer: () => void = () => undefined;
      startBoundary(Effect.callback<void>((resume) => {
        finishTimer = () => resume(Effect.void);
        timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error("Terminal data socket request timed out"));
          finishTimer();
        }, REQUEST_TIMEOUT_MS);
        return Effect.sync(() => clearTimeout(timer));
      }));
      this.pending.set(id, {
        resolve: (value) => { finishTimer(); resolve(value); },
        reject: (error) => { finishTimer(); reject(error); },
        timer,
      });
      const send = () => {
        // A reconnect rejected this request already; the reply would find nobody.
        if (this.pending.has(id)) this.socket?.send(JSON.stringify(frame(id)));
      };
      if (this.isOpen()) send();
      else {
        this.onOpen.push(send);
        this.connect();
      }
    });
  }

  private openSocket(url: string): void {
    this.connecting = false;
    if (this.disposed) return;
    let opened = false;
    let failure: unknown;
    this.closeSocket = startBoundary(Effect.callback<void>((resume) => {
      let socket: TerminalDataWebSocket;
      try {
        socket = this.options.connect ? this.options.connect(url) : new WebSocket(url);
      } catch (cause) {
        failure = cause;
        resume(Effect.void);
        return;
      }
      opened = true;
      let closed = false;
      socket.binaryType = "arraybuffer";
      this.socket = socket;
      socket.onopen = () => this.handleOpen(socket);
      socket.onmessage = (event) => this.handleMessage(event.data);
      socket.onclose = () => {
        closed = true;
        this.handleClose(socket);
        resume(Effect.void);
      };
      return Effect.sync(() => { if (!closed) socket.close(); });
    }));
    if (!opened) throw failure;
  }

  private handleOpen(socket: TerminalDataWebSocket): void {
    if (this.socket !== socket) return;
    const reconnecting = this.hasOpened;
    this.hasOpened = true;
    this.attempts = 0;
    this.reconnectDelay = RECONNECT_MIN_MS;
    // Restore flow intent; hidden views wait for an explicit reattach when shown.
    for (const [ptyId, state] of this.flow) socket.send(JSON.stringify({ t: state, ptyId } satisfies TerminalDataClientFrame));
    if (reconnecting) {
      this.reattachViews(ptyIdsWithDataListener());
    }
    if (!this.isOpen()) return;
    this.options.onOpen?.();
    for (const send of this.onOpen.splice(0)) send();
  }

  /**
   * Replays what a view missed. The server saw no reattach for these views on
   * the new connection, and a view that painted nothing asks for everything.
   */
  private reattachViews(ptyIds: Iterable<string>): void {
    for (const ptyId of ptyIds) {
      if (this.flow.get(ptyId) === "pause") continue;
      const output: ReconnectOutput = { frames: [] };
      this.reconnectOutput.set(ptyId, output);
      void this.reattach(ptyId, this.lastSeq.get(ptyId) ?? -1).then((result) => {
        if (this.reconnectOutput.get(ptyId) !== output) return;
        if (result.mode === "reset") {
          this.lastSeq.set(ptyId, result.discardThrough);
          emitPtyReconnectGap({ ptyId });
        } else if (result.mode === "checkpoint") {
          this.lastSeq.set(ptyId, result.checkpointThrough);
        }
        this.flushReconnectOutput(ptyId, output);
      }).catch(() => {
        if (this.reconnectOutput.get(ptyId) !== output) return;
        emitPtyReconnectGap({ ptyId });
        this.flushReconnectOutput(ptyId, output);
      });
    }
  }

  private flushReconnectOutput(ptyId: string, output: ReconnectOutput): void {
    this.reconnectOutput.delete(ptyId);
    output.frames.sort((left, right) => left.seq - right.seq);
    let lastSeq = this.lastSeq.get(ptyId) ?? -1;
    for (const frame of output.frames) {
      if (frame.seq <= lastSeq) continue;
      if ("payload" in frame) emitPtyData(frame);
      else this.emitExit(frame);
      lastSeq = frame.seq;
    }
  }

  private handleClose(socket: TerminalDataWebSocket): void {
    if (this.socket !== socket) return;
    this.socket = null;
    this.reconnectOutput.clear();
    this.rejectPending(new Error("Terminal data socket disconnected"));
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer) return;
    this.cancelReconnect = startBoundary(Effect.callback<void>((resume) => {
      const timer = setTimeout(() => {
        this.reconnectTimer = null;
        resume(Effect.void);
        this.connect();
      }, this.reconnectDelay);
      this.reconnectTimer = timer;
      return Effect.sync(() => clearTimeout(timer));
    }));
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, RECONNECT_MAX_MS);
  }

  private rejectPending(error: Error): void {
    for (const resolve of this.confirmedWrites.values()) resolve(false);
    this.confirmedWrites.clear();
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
  }

  private handleMessage(data: unknown): void {
    if (data instanceof ArrayBuffer) {
      this.handleOutput(new Uint8Array(data));
      return;
    }
    if (typeof data === "string") this.handleControl(data);
  }

  private handleOutput(view: Uint8Array): void {
    if (view[0] !== TERMINAL_DATA_TAG) return;
    try {
      const { ptyId, payload, seq } = decodeTerminalDataFrame(view);
      const output = this.reconnectOutput.get(ptyId);
      if (output) output.frames.push({ ptyId, payload, seq });
      else emitPtyData({ ptyId, payload, seq });
    } catch (error) {
      console.warn("[terminal] dropped a malformed output frame", error);
    }
  }

  private handleControl(raw: string): void {
    let frame: TerminalDataServerFrame;
    try {
      frame = TerminalDataServerFrameSchema().parse(JSON.parse(raw));
    } catch {
      return;
    }
    if (frame.t === "lifecycle") {
      this.onLifecycle?.({ ...frame, state: "exited" });
      return;
    }
    if (frame.t === "lifecycleSnapshot") {
      for (const entry of frame.terminals) this.onLifecycle?.(entry);
      return;
    }
    if (frame.t === "written" || frame.t === "inputRejected") {
      this.handleWriteResult(frame);
      return;
    }
    if (frame.t === "exit") {
      this.handleExit(frame);
      return;
    }
    this.handleRequestResult(frame);
  }

  private handleRequestResult(frame: Extract<TerminalDataServerFrame, { t: "reattached" | "checkpointed" | "failed" }>): void {
    const request = this.pending.get(frame.id);
    if (!request) return;
    this.pending.delete(frame.id);
    clearTimeout(request.timer);
    if (frame.t === "reattached") request.resolve(frame.result);
    else if (frame.t === "checkpointed") request.resolve({ accepted: frame.accepted });
    else request.reject(new Error(frame.error));
  }

  private handleExit(frame: Extract<TerminalDataServerFrame, { t: "exit" }>): void {
    this.onLifecycle?.({
      state: "exited", ptyId: frame.ptyId, runSeq: frame.runSeq,
      exitCode: frame.exitCode === undefined ? frame.code : frame.exitCode,
    });
    const exit: PtyExitPayload = { ptyId: frame.ptyId, seq: frame.seq, runSeq: frame.runSeq, code: frame.code, exitCode: frame.exitCode };
    const output = this.reconnectOutput.get(frame.ptyId);
    if (output) output.frames.push(exit);
    else if (exit.seq > (this.lastSeq.get(exit.ptyId) ?? -1)) this.emitExit(exit);
  }

  private emitExit(exit: PtyExitPayload): void {
    // This reader may have missed final output while another reader kept the
    // terminal flowing. Its reattach will replay that output and the exit.
    if (this.flow.get(exit.ptyId) === "pause") return;
    emitPtyExit(exit);
  }

  private handleWriteResult(frame: Extract<TerminalDataServerFrame, { t: "written" | "inputRejected" }>): void {
    if (frame.id !== undefined) {
      this.confirmedWrites.get(frame.id)?.(frame.t === "written");
      this.confirmedWrites.delete(frame.id);
    }
    if (frame.t === "inputRejected") emitPtyInputRejected(frame.ptyId);
  }
}
