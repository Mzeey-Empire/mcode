import { startTimeout } from "@mcode/shared/effect";
import * as NodeEvents from "node:events";
import * as NodeStream from "node:stream";
import * as NodeUtil from "node:util";
import { projectRecordingMetadata } from "@mcode/providers";
import type { StdioChild } from "@mcode/providers";
import type { ProviderRecordingEntry } from "@mcode/contracts/models/provider-recording";
import type { ReplayNativeIdentities } from "./replay-native-identities.js";
import type { ReplayPacing } from "./replay-pacing.js";

type WireMessage = Record<string, unknown>;
type McpEntry = Extract<ProviderRecordingEntry, { kind: "mcp" }>;

/** A client request the recording does not hold at this point; the lane refuses it and keeps playing. */
class CodexReplayDivergence extends Error {
  constructor(readonly requestId: string | number, where: string, paths: string[]) {
    super(`Replay diverged from the recording at ${where}: ${paths.join(", ")}`);
  }
}

/** Only a client request can be refused with an error reply; any other unexpected input ends the lane. */
function divergence(received: WireMessage, where: string, paths = [String(received.method)]): Error {
  if (typeof received.method === "string" && isRpcId(received.id)) return new CodexReplayDivergence(received.id, where, paths);
  return new Error("Replay input diverged from the recorded Codex request");
}

function differingPaths(expected: unknown, actual: unknown, path = ""): string[] {
  if (NodeUtil.isDeepStrictEqual(expected, actual)) return [];
  if (expected === null || actual === null || typeof expected !== "object" || typeof actual !== "object"
    || Array.isArray(expected) !== Array.isArray(actual)) return [path];
  const left = expected as Record<string, unknown>;
  const right = actual as Record<string, unknown>;
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].sort().flatMap((key) => {
    const next = path ? `${path}.${key}` : key;
    if (!Object.hasOwn(left, key) || !Object.hasOwn(right, key)) return [next];
    return differingPaths(left[key], right[key], next);
  });
}

function isSdkControlMessage(message: WireMessage, provider: string): boolean {
  return ["control_request", "control_response", "control_cancel_request", "keep_alive", "transcript_mirror"].includes(String(message.type))
    || (message.type === "system" && message.subtype === "session_state_changed" && message.sdk_host_only === true)
    || (provider === "codex" && (message.method === undefined || message.id !== undefined));
}

function isRpcId(value: unknown): value is string | number {
  return typeof value === "string" || typeof value === "number";
}

/** Replaces recorded project paths in wire messages and replayed client actions. */
export function remapPaths(value: unknown, recordedRoot: string, runtimeRoot: string): unknown {
  if (typeof value === "string") return value.split(recordedRoot).join(runtimeRoot);
  if (Array.isArray(value)) return value.map((item) => remapPaths(item, recordedRoot, runtimeRoot));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, remapPaths(item, recordedRoot, runtimeRoot)]));
}

function comparable(value: unknown, projectRoot: string): unknown {
  if (typeof value === "string") return value.split(projectRoot).join("<project>");
  if (Array.isArray(value)) return value.map((item) => comparable(item, projectRoot));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !["uuid", "session_id"].includes(key))
    .map(([key, item]) => [key, comparable(item, projectRoot)]));
}

/** Correlates SDK-originated requests while preserving CLI-originated approval and hook ids. */
export class ClaudeControlCorrelator {
  private readonly ids = new Map<string, string>();
  constructor(private readonly identities: ReadonlyMap<string, string> = new Map()) {}

  /** A pending SDK request must receive its acknowledgement even while narrative output is held. */
  isBoundReply(line: string): boolean {
    const message = JSON.parse(line) as WireMessage;
    const response = message.response as WireMessage | undefined;
    return message.type === "control_response" && typeof response?.request_id === "string" && this.ids.has(response.request_id);
  }

  private runtimeValue(value: unknown, recordedRoot: string, runtimeRoot: string): unknown {
    let mapped = remapPaths(value, recordedRoot, runtimeRoot);
    for (const [recorded, runtime] of this.identities) mapped = remapPaths(mapped, recorded, runtime);
    return mapped;
  }

  /** Accepts the next recorded SDK input, binding its random control id to this SDK instance. */
  accept(recorded: string, actual: string, recordedRoot: string, runtimeRoot: string): void {
    const expected = this.runtimeValue(JSON.parse(recorded), recordedRoot, runtimeRoot) as WireMessage;
    const received = JSON.parse(actual) as WireMessage;
    if (expected.type === "control_request" && received.type === "control_request") {
      const recordedId = expected.request_id;
      const actualId = received.request_id;
      if (typeof recordedId !== "string" || typeof actualId !== "string") throw new Error("Invalid Claude control id");
      this.ids.set(recordedId, actualId);
      expected.request_id = actualId;
    }
    // Initialize prompts describe the host installation, not the recorded model turn.
    const control = (message: WireMessage) => message.type === "control_request"
      && ["initialize", "get_context_usage"].includes(String((message.request as WireMessage)?.subtype)) ? projectRecordingMetadata(message) : message;
    if (!NodeUtil.isDeepStrictEqual(comparable(control(expected), runtimeRoot), comparable(control(received), runtimeRoot))) {
      // Wire input can contain runtime URLs and credentials. Keep it out of diagnostics.
      throw new Error("Replay input diverged from the recorded request");
    }
  }

  /** Rewrites only replies to SDK requests, leaving requests from the recorded CLI untouched. */
  output(recorded: string, recordedRoot: string, runtimeRoot: string): string {
    const message = this.runtimeValue(JSON.parse(recorded), recordedRoot, runtimeRoot) as WireMessage;
    if (message.type === "control_response" && message.response && typeof message.response === "object") {
      const response = message.response as WireMessage;
      const id = response.request_id;
      if (typeof id === "string") {
        const runtimeId = this.ids.get(id);
        if (!runtimeId) throw new Error(`Unbound Claude control response: ${id}`);
        response.request_id = runtimeId;
      }
    }
    return JSON.stringify(message);
  }
}

/** Matches successive adapter requests by method and ordinal, preserving server-owned request ids. */
export class CodexRpcCorrelator {
  private readonly ids = new Map<string | number, string | number>();

  /** RPC acknowledgements are protocol traffic, not paused model output. */
  isBoundReply(line: string): boolean {
    const message = JSON.parse(line) as WireMessage;
    return message.method === undefined && isRpcId(message.id) && this.ids.has(message.id);
  }

  /** Binds only adapter-issued requests after their full payload has matched. */
  accept(recorded: string | undefined, actual: string, recordedRoot: string, runtimeRoot: string): void {
    // Every recorded input is spent, so any further request is one the recording never made.
    if (recorded === undefined) throw divergence(JSON.parse(actual) as WireMessage, "the end of the recorded input");
    const expected = remapPaths(JSON.parse(recorded), recordedRoot, runtimeRoot) as WireMessage;
    const received = JSON.parse(actual) as WireMessage;
    const request = typeof expected.method === "string";
    const id = expected.id;
    if (request && isRpcId(id) && isRpcId(received.id)) expected.id = received.id;
    const fixtureRequest = ["initialize", "thread/start", "thread/resume", "config/read"].includes(String(expected.method));
    const comparable = (message: WireMessage) => {
      if (fixtureRequest) return projectRecordingMetadata(message);
      // Mcode's installation instructions are regenerated locally, rather than committed in fixture traffic.
      if (message.method === "turn/start") {
        const { additionalContext: _context, ...params } = message.params as WireMessage;
        return { ...message, params };
      }
      return message;
    };
    const paths = differingPaths(comparable(expected), comparable(received));
    if (paths.length > 0) {
      // Judge the received message, not the recorded one: a client read can land while the lane waits for a
      // recorded reply to a server request, and refusing that read must not end the process.
      throw divergence(received, request ? String(expected.method) : "a recorded client reply", paths);
    }
    if (request && isRpcId(id) && isRpcId(received.id)) this.ids.set(id, received.id);
  }

  /** Rewrites responses to adapter requests; approvals and questions retain their native ids. */
  output(recorded: string, recordedRoot: string, runtimeRoot: string): string {
    const message = remapPaths(JSON.parse(recorded), recordedRoot, runtimeRoot) as WireMessage;
    if (message.method === undefined && isRpcId(message.id)) {
      const runtimeId = this.ids.get(message.id);
      if (runtimeId === undefined) throw new Error("Replay Codex response has no matching request");
      message.id = runtimeId;
    }
    return JSON.stringify(message);
  }
}

/** Piped playback process consumed by the real provider adapter, with input gates and recorded pacing. */
export class ReplayChild extends NodeEvents.EventEmitter implements StdioChild {
  private readonly output = new NodeStream.PassThrough();
  readonly stdout = this.output;
  readonly stderr = new NodeStream.PassThrough();
  readonly stdin: NodeStream.Writable;
  killed = false;
  /** True once the adapter sent input the recording does not hold, which is why this fake process was ended. */
  diverged = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  private readonly correlator: ClaudeControlCorrelator | CodexRpcCorrelator;
  private inputs: Extract<ProviderRecordingEntry, { kind: "in" | "out" }>[] = [];
  private readonly pendingMcp = new Map<number, McpEntry>();
  private accepted = 0;
  private cursor = 0;
  private crossedInputs = 0;
  private timer?: () => void;
  private ended = false;
  private pendingInput = "";
  private readonly started = performance.now();
  private readonly releasedReplies = new Set<number>();
  private unsubscribePacing?: () => void;
  private untrackPacing?: () => void;

  constructor(
    private entries: ProviderRecordingEntry[] | undefined,
    private spawnTime: number,
    private readonly recordedRoot: string,
    private readonly runtimeRoot: string,
    private readonly signal?: AbortSignal,
    private readonly replayMcp?: (entry: McpEntry) => Promise<void>,
    identities?: ReadonlyMap<string, string>,
    private readonly provider = "claude",
    private readonly nativeIdentities?: ReplayNativeIdentities,
    private readonly pacing?: ReplayPacing,
  ) {
    super();
    this.correlator = provider === "codex" ? new CodexRpcCorrelator() : new ClaudeControlCorrelator(identities);
    this.inputs = entries?.filter((entry): entry is typeof this.inputs[number] => entry.kind === "in") ?? [];
    this.stdin = new NodeStream.Writable({ write: (chunk, _encoding, done) => {
      try {
        this.pendingInput += String(chunk);
        if (this.entries) this.acceptInput();
        this.pump();
        done();
      } catch {
        this.diverged = true;
        // JSON parser diagnostics can quote the wire, which can contain credentials.
        done(new Error("Replay input diverged from the recorded request"));
        this.kill("SIGTERM");
      }
    } });
    signal?.addEventListener("abort", this.abort, { once: true });
    this.unsubscribePacing = pacing?.subscribe(() => {
      this.timer?.();
      this.timer = undefined;
      this.pump();
    });
    this.untrackPacing = pacing?.track(this, () => this.nextUnreleasedAt());
    queueMicrotask(() => {
      this.emit("spawn");
      if (signal?.aborted) this.abort();
      else this.pump();
    });
  }

  private readonly abort = () => { this.kill("SIGTERM"); };

  /** Recorded time of the next line this lane has yet to release; undefined while unbound or finished. */
  private nextUnreleasedAt(): number | undefined {
    if (this.ended || !this.entries) return undefined;
    return this.entries.slice(this.cursor).find((entry) => !this.releasedReplies.has(entry.seq))?.t;
  }

  /** Binds a child after the real delegate response identifies its recorded task. */
  bind(entries: ProviderRecordingEntry[], spawnTime: number): void {
    if (this.ended) return;
    if (this.entries) throw new Error("Replay child already bound");
    this.entries = entries;
    this.spawnTime = spawnTime;
    this.inputs = entries.filter((entry): entry is typeof this.inputs[number] => entry.kind === "in");
    try { this.acceptInput(); this.pump(); }
    catch {
      this.diverged = true;
      this.fail("Replay input diverged from the recorded request");
    }
  }

  private acceptInput(): void {
    let newline: number;
    while ((newline = this.pendingInput.indexOf("\n")) !== -1) {
      const line = this.pendingInput.slice(0, newline).replace(/\r$/, "");
      this.pendingInput = this.pendingInput.slice(newline + 1);
      if (!line) continue;
      const expected = this.inputs[this.accepted];
      const actual = this.nativeIdentities ? JSON.stringify(this.nativeIdentities.input(JSON.parse(line))) : line;
      try {
        if (this.correlator instanceof CodexRpcCorrelator) this.correlator.accept(expected?.line, actual, this.recordedRoot, this.runtimeRoot);
        else if (expected) this.correlator.accept(expected.line, actual, this.recordedRoot, this.runtimeRoot);
        else throw new Error("Replay input diverged from the recorded request");
      } catch (error) {
        if (!(error instanceof CodexReplayDivergence)) throw error;
        // The request failed, so it consumed no recorded input and the lane still waits for that input.
        // A client can reach the wire at a point the recording never saw it, such as a thread that opens
        // after its session started and reads its goal. Refusing it must not stop playback.
        this.output.write(JSON.stringify({ id: error.requestId, error: { code: -32602, message: error.message } }) + "\n");
        continue;
      }
      this.accepted++;
    }
  }

  /** Fails the fake process without exposing wire content in its diagnostic. */
  fail(diagnostic: string): void {
    if (this.ended) return;
    this.stderr.write(diagnostic + "\n");
    this.finish(1, null);
  }

  private pump(): void {
    try {
      this.pumpEntries();
    } catch {
      // Parser errors and control ids may contain recorded credentials.
      this.stderr.write("Replay output could not be decoded or correlated\n");
      this.finish(1, null);
    }
  }

  private pumpEntries(): void {
    if (this.ended || this.timer || !this.entries) return;
    while (this.cursor < this.entries.length) {
      const entry = this.entries[this.cursor]!;
      if (this.releasedReplies.has(entry.seq)) { this.cursor++; continue; }
      if (!this.ready(entry)) return;
      if (entry.kind === "in") {
        this.crossedInputs++;
        this.cursor++;
        continue;
      }
      this.cursor++;
      this.release(entry);
      if (this.ended) return;
      if (this.waitingForAcknowledgement()) return;
    }
  }

  private waitingForAcknowledgement(): boolean {
    if (!this.pacing?.awaitingOutput) return false;
    this.releaseControlReplies();
    return true;
  }

  private ready(entry: ProviderRecordingEntry): boolean {
    if (this.waitsForMcp(entry)) return false;
    if (entry.kind === "in") return this.accepted > this.crossedInputs;
    const delay = this.pacing?.delay(entry.t) ?? (entry.t - this.spawnTime) / 1000 - (performance.now() - this.started);
    if (!Number.isFinite(delay)) { this.releaseControlReplies(); return false; }
    if (delay > 0) {
      this.timer = startTimeout(delay, () => { this.timer = undefined; this.pump(); });
      return false;
    }
    return true;
  }

  private releaseControlReplies(): void {
    // An outstanding SDK control request has a deadline even when narrative output is paused.
    if (this.pacing?.fenced) return;
    for (const reply of this.entries?.slice(this.cursor) ?? []) {
      if (reply.kind !== "out" || this.releasedReplies.has(reply.seq) || !this.correlator.isBoundReply(reply.line)) continue;
      this.releasedReplies.add(reply.seq);
      this.release(reply);
    }
  }

  private waitsForMcp(entry: ProviderRecordingEntry): boolean {
    return (entry.kind === "out" || entry.kind === "exit")
      && [...this.pendingMcp.values()].some((call) => call.tEnd <= entry.t);
  }

  private release(entry: ProviderRecordingEntry): void {
    if (entry.kind === "mcp") {
      if (!this.replayMcp) { this.fail("unrecorded launch: MCP driver unavailable"); return; }
      this.pendingMcp.set(entry.seq, entry);
      void this.replayMcp(entry).then(() => {
        this.pendingMcp.delete(entry.seq);
        this.pump();
      }, () => this.fail("unrecorded launch: MCP call could not be replayed"));
    }
    if (entry.kind === "out") {
      const line = this.correlator.output(entry.line, this.recordedRoot, this.runtimeRoot);
      const message = JSON.parse(line) as WireMessage;
      // SDK control traffic never reaches the adapter's message loop.
      if (!isSdkControlMessage(message, this.provider)) this.pacing?.released(entry.t, this);
      this.output.write((this.nativeIdentities ? JSON.stringify(this.nativeIdentities.output(JSON.parse(line))) : line) + "\n");
    }
    if (entry.kind === "err") this.stderr.write(entry.chunk);
    if (entry.kind === "exit") this.finish(entry.code, entry.signal as NodeJS.Signals | null);
  }

  /** Resume this lane only when its adapter has acknowledged processing the released message. */
  acknowledgeOutput(): void { this.pacing?.processed(this); }

  /** Normal 1x playback retains native publication scheduling; stepping and prefixes require a drain. */
  requiresAcknowledgement(): boolean { return this.pacing?.requiresAcknowledgement(this) ?? false; }

  /** Ends only this fake process; there is no operating-system process to terminate. */
  kill(signal: NodeJS.Signals): boolean {
    this.killed = true;
    this.finish(null, signal);
    return true;
  }

  private finish(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.ended) return;
    this.ended = true;
    this.unsubscribePacing?.();
    this.untrackPacing?.();
    this.timer?.();
    this.signal?.removeEventListener("abort", this.abort);
    this.exitCode = code;
    this.signalCode = signal;
    this.output.end();
    this.stderr.end();
    this.emit("exit", code, signal);
  }
}
