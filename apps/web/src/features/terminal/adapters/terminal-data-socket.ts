import {
  TerminalDataServerFrameSchema,
  type TerminalDataClientFrame,
} from "@mcode/contracts/ws/terminal-data-channel";
import { TERMINAL_DATA_TAG, decodeTerminalDataFrame } from "@mcode/contracts/ws/terminal-legacy-binary";
import {
  emitPtyData,
  emitPtyExit,
  emitPtyReconnectGap,
  emitPtyInputRejected,
  clearPtyInputRejected,
  ptyIdsWithDataListener,
  type PtyDataPayload,
  type PtyExitPayload,
} from "./pty-data-registry";
import type { TerminalClientReattachResult } from "./terminal-client";

const RECONNECT_MIN_MS = 250;
const RECONNECT_MAX_MS = 5_000;
/** A reattach or checkpoint whose reply never arrives must not leave its view waiting. */
const REQUEST_TIMEOUT_MS = 10_000;
/** Input held while connecting; exhaustion rejects the paste and blocks further input. */
const MAX_HELD_INPUT_BYTES = 1_048_576;
const MAX_INPUT_FRAME_BYTES = 65_536;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

/** What the terminal view reads and writes on the data socket. */
export interface TerminalDataClient {
  /** Sends keystrokes. Input typed while the socket connects is held and sent in order once it opens. */
  write(ptyId: string, data: string): void;
  /** Sends dimensions on the same ordered channel as subsequent input. */
  resize(ptyId: string, cols: number, rows: number): Promise<void>;
  /** Asks the server to hold a terminal's output. Idempotent; the latest request is replayed after a reconnect. */
  pause(ptyId: string): void;
  /** Asks the server to release a terminal's output. Idempotent. */
  resume(ptyId: string): void;
  /** Replays retained output as output frames on this socket, then resolves with how it was restored. */
  reattach(ptyId: string, lastSeq: number, cold?: boolean): Promise<TerminalClientReattachResult>;
  /** Saves a bounded serialized renderer state for a later cold mount. */
  checkpoint(ptyId: string, seq: number, data: string): Promise<{ accepted: boolean }>;
}

/** The slice of a browser WebSocket the data socket uses. */
export type TerminalDataWebSocket = Pick<
  WebSocket,
  "binaryType" | "readyState" | "onopen" | "onclose" | "onmessage" | "send" | "close"
>;

/** How a data socket finds its server and reports what the rest of the app must hear. */
export interface TerminalDataSocketOptions {
  /** The data socket's URL; `fresh` is set on a retry, when the server may have restarted on another port. */
  readonly resolveUrl: (fresh: boolean) => Promise<string>;
  /** Opens a WebSocket; replaced by tests. */
  readonly connect?: (url: string) => TerminalDataWebSocket;
  /** Called when a terminal exits, after its view has been told. */
  readonly onExit?: (exit: PtyExitPayload) => void;
  /** Called when the socket opens again after a drop, so retained records can be reconciled. */
  readonly onReconnect?: () => void;
}

interface PendingRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface InputFrame {
  readonly ptyId: string;
  readonly raw: string;
  readonly bytes: number;
  readonly more: boolean;
}

interface ReconnectOutput {
  readonly frames: PtyDataPayload[];
  exit?: PtyExitPayload;
}

const OPEN = 1;

/**
 * The client end of the terminal I/O worker's data socket. Input, flow control,
 * reattach, checkpoint, output and exit all travel on it, so typing never
 * waits on the server's main event loop. It keeps itself connected, and after
 * a drop reattaches every view that is still listening with that view's last seq.
 */
export class TerminalDataSocket implements TerminalDataClient {
  private socket: TerminalDataWebSocket | null = null;
  private connecting = false;
  private disposed = false;
  private hasOpened = false;
  private reconnectDelay = RECONNECT_MIN_MS;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private attempts = 0;
  private nextRequestId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly onOpen: Array<() => void> = [];
  private heldInput: InputFrame[] = [];
  private heldInputBytes = 0;
  private readonly rejectedInput = new Set<string>();
  private readonly partialInput = new Set<string>();
  private readonly reconnectOutput = new Map<string, ReconnectOutput>();
  private readonly flow = new Map<string, "pause" | "resume">();
  private readonly lastSeq = new Map<string, number>();

  constructor(private readonly options: TerminalDataSocketOptions) {}

  /** Starts connecting if no socket is open or opening. Safe to call at any time. */
  connect(): void {
    if (this.disposed || this.socket || this.connecting || this.reconnectTimer) return;
    this.connecting = true;
    // After any drop the server may have restarted on another port, so ask again.
    const fresh = this.hasOpened || this.attempts > 0;
    this.attempts += 1;
    this.options.resolveUrl(fresh).then(
      (url) => this.openSocket(url),
      () => {
        this.connecting = false;
        this.scheduleReconnect();
      },
    );
  }

  /** Stops reconnecting and closes the socket. */
  dispose(): void {
    this.disposed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.rejectPending(new Error("Terminal data socket closed"));
    this.onOpen.length = 0;
    this.reconnectOutput.clear();
    for (const ptyId of this.rejectedInput) clearPtyInputRejected(ptyId);
    this.socket?.close();
    this.socket = null;
  }

  /** Records the last seq a view painted, which a reconnect reattaches from. */
  setLastSeq(ptyId: string, seq: number): void {
    this.lastSeq.set(ptyId, seq);
  }

  /** Forgets a closed view's last seq. */
  deleteLastSeq(ptyId: string): void {
    this.lastSeq.delete(ptyId);
  }

  write(ptyId: string, data: string): void {
    if (this.rejectedInput.has(ptyId)) return;
    const bytes = encoder.encode(data);
    const frames: TerminalDataClientFrame[] = [];
    for (let start = 0; start < bytes.length;) {
      let end = Math.min(start + MAX_INPUT_FRAME_BYTES, bytes.length);
      // A continuation byte belongs to the character that starts in this frame.
      while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end -= 1;
      frames.push({ t: "write", ptyId, data: decoder.decode(bytes.subarray(start, end)), ...(end < bytes.length ? { more: true } : {}) });
      start = end;
    }
    this.sendInputFrames(ptyId, frames);
  }

  resize(ptyId: string, cols: number, rows: number): Promise<void> {
    this.sendInputFrames(ptyId, [{ t: "resize", ptyId, cols, rows }]);
    return Promise.resolve();
  }

  private sendInputFrames(ptyId: string, inputs: TerminalDataClientFrame[]): void {
    if (this.rejectedInput.has(ptyId)) return;
    const frames = inputs.map((input) => {
      const raw = JSON.stringify(input);
      return { ptyId, raw, bytes: encoder.encode(raw).byteLength, more: input.t === "write" && input.more === true };
    });
    if (this.isOpen()) {
      for (const frame of frames) {
        if (!this.isOpen() || this.rejectedInput.has(ptyId)) {
          this.rejectInput(ptyId);
          return;
        }
        this.sendInputFrame(frame);
      }
      return;
    }
    const bytes = frames.reduce((total, frame) => total + frame.bytes, 0);
    if (this.heldInputBytes + bytes > MAX_HELD_INPUT_BYTES) {
      this.rejectInput(ptyId);
      return;
    }
    this.heldInput.push(...frames);
    this.heldInputBytes += bytes;
    this.connect();
  }

  private sendInputFrame(frame: InputFrame): void {
    if (frame.more) this.partialInput.add(frame.ptyId);
    this.socket?.send(frame.raw);
    // send() only queues bytes. Without a delivery acknowledgement a split
    // paste stays uncertain, even after its final frame was queued.
  }

  private rejectInput(ptyId: string): void {
    this.rejectedInput.add(ptyId);
    this.heldInput = this.heldInput.filter((frame) => frame.ptyId !== ptyId);
    this.heldInputBytes = this.heldInput.reduce((total, frame) => total + frame.bytes, 0);
    emitPtyInputRejected(ptyId);
  }

  pause(ptyId: string): void {
    this.requestFlow(ptyId, "pause");
  }

  resume(ptyId: string): void {
    this.requestFlow(ptyId, "resume");
  }

  async reattach(ptyId: string, lastSeq: number, cold?: boolean): Promise<TerminalClientReattachResult> {
    const result = await this.request((id) => ({
      t: "reattach", id, ptyId, lastSeq, ...(cold === undefined ? {} : { cold }),
    }));
    return result as TerminalClientReattachResult;
  }

  async checkpoint(ptyId: string, seq: number, data: string): Promise<{ accepted: boolean }> {
    return (await this.request((id) => ({ t: "checkpoint", id, ptyId, seq, data }))) as { accepted: boolean };
  }

  private isOpen(): boolean {
    return this.socket?.readyState === OPEN;
  }

  private requestFlow(ptyId: string, state: "pause" | "resume"): void {
    this.flow.set(ptyId, state);
    if (this.isOpen()) this.socket?.send(JSON.stringify({ t: state, ptyId } satisfies TerminalDataClientFrame));
    else this.connect();
  }

  private request(frame: (id: number) => TerminalDataClientFrame): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = this.nextRequestId;
      this.nextRequestId += 1;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("Terminal data socket request timed out"));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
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
    const socket = (this.options.connect ?? ((target) => new WebSocket(target)))(url);
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    socket.onopen = () => this.handleOpen(socket);
    socket.onmessage = (event) => this.handleMessage(event.data);
    socket.onclose = () => this.handleClose(socket);
  }

  private handleOpen(socket: TerminalDataWebSocket): void {
    if (this.socket !== socket) return;
    const reconnecting = this.hasOpened;
    this.hasOpened = true;
    this.attempts = 0;
    this.reconnectDelay = RECONNECT_MIN_MS;
    if (reconnecting) {
      this.reattachOpenViews();
      this.options.onReconnect?.();
    }
    const heldInput = this.heldInput;
    this.heldInput = [];
    this.heldInputBytes = 0;
    for (const frame of heldInput) {
      if (this.rejectedInput.has(frame.ptyId)) continue;
      if (this.isOpen()) this.sendInputFrame(frame);
      else {
        this.heldInput.push(frame);
        this.heldInputBytes += frame.bytes;
      }
    }
    if (!this.isOpen()) return;
    // A pause or resume asked for during the outage still holds.
    for (const [ptyId, state] of this.flow) socket.send(JSON.stringify({ t: state, ptyId } satisfies TerminalDataClientFrame));
    for (const send of this.onOpen.splice(0)) send();
  }

  /**
   * Replays what a view missed. The server saw no reattach for these views on
   * the new connection, and a view that painted nothing asks for everything.
   */
  private reattachOpenViews(): void {
    for (const ptyId of ptyIdsWithDataListener()) {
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
      emitPtyData(frame);
      lastSeq = frame.seq;
    }
    if (output.exit) this.emitExit(output.exit);
  }

  private handleClose(socket: TerminalDataWebSocket): void {
    if (this.socket !== socket) return;
    this.socket = null;
    for (const ptyId of this.partialInput) this.rejectInput(ptyId);
    this.partialInput.clear();
    this.reconnectOutput.clear();
    this.rejectPending(new Error("Terminal data socket disconnected"));
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, this.reconnectDelay);
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, RECONNECT_MAX_MS);
  }

  private rejectPending(error: Error): void {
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
    let parsed: ReturnType<ReturnType<typeof TerminalDataServerFrameSchema>["safeParse"]>;
    try {
      parsed = TerminalDataServerFrameSchema().safeParse(JSON.parse(raw));
    } catch {
      return;
    }
    if (!parsed.success) return;
    const frame = parsed.data;
    if (frame.t === "inputRejected") {
      this.rejectInput(frame.ptyId);
      return;
    }
    if (frame.t === "exit") {
      this.flow.delete(frame.ptyId);
      const exit: PtyExitPayload = { ptyId: frame.ptyId, code: frame.code, exitCode: frame.exitCode };
      const output = this.reconnectOutput.get(frame.ptyId);
      if (output) output.exit = exit;
      else this.emitExit(exit);
      return;
    }
    const request = this.pending.get(frame.id);
    if (!request) return;
    this.pending.delete(frame.id);
    clearTimeout(request.timer);
    if (frame.t === "reattached") request.resolve(frame.result);
    else if (frame.t === "checkpointed") request.resolve({ accepted: frame.accepted });
    else request.reject(new Error(frame.error));
  }

  private emitExit(exit: PtyExitPayload): void {
    emitPtyExit(exit);
    this.options.onExit?.(exit);
  }
}
