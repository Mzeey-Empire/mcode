import * as NodeBuffer from "node:buffer";
import type { TerminalPlatform } from "@mcode/contracts/models/terminal";
import type {
  PtyHostAdapter,
  PtyHostClose,
  PtyHostCreate,
  PtyHostHealth,
  PtyHostRoute,
  PtyHostRunning,
} from "../host/pty-host-adapter.js";
import {
  InMemoryPtyHostProtocol,
  type PtyHostEvent,
} from "../host/pty-host-protocol.js";
import { InMemoryTerminalDataChannel } from "./in-memory-terminal-data-channel.js";

interface InMemorySession {
  readonly containment: "job-object" | "process-group";
  outputSeq: bigint;
  commandSeq: bigint;
  hasChildren: boolean;
}

/**
 * Deterministic PTY host adapter for later session-runtime tests. It runs the
 * terminal data plane on the calling thread, where the worker would run it.
 */
export class InMemoryPtyHostAdapter implements PtyHostAdapter {
  private readonly protocol: InMemoryPtyHostProtocol;
  private readonly sessions = new Map<string, InMemorySession>();
  protected readonly routes = new Map<string, PtyHostRoute>();
  private readonly listeners = new Set<(event: PtyHostEvent) => void>();
  private started = false;
  readonly terminalData = new InMemoryTerminalDataChannel((event) => this.deliver(event));

  constructor(
    private readonly hostGeneration: string,
    private readonly platform: TerminalPlatform = "windows",
  ) {
    this.protocol = new InMemoryPtyHostProtocol(hostGeneration);
  }

  /** Starts the deterministic host generation. */
  async start(): Promise<PtyHostHealth> {
    if (this.started) return { hostGeneration: this.hostGeneration, state: "healthy" };
    this.protocol.sendToHost({
      contractVersion: 1,
      kind: "handshake",
      requestedGeneration: this.hostGeneration,
      platform: this.platform,
    });
    this.started = true;
    this.publish({
      contractVersion: 1,
      kind: "ready",
      hostGeneration: this.hostGeneration,
      platform: this.platform,
      nativeAbi: "in-memory-v1",
      capabilities: {
        pty: this.platform === "windows" ? "conpty" : "posix-pty",
        containment: this.platform === "windows" ? "job-object" : "process-group",
        maxSessions: 20,
        protocolVersion: 1,
      },
    });
    return { hostGeneration: this.hostGeneration, state: "healthy" };
  }

  /** Creates one deterministic contained PTY session. */
  async create(input: PtyHostCreate): Promise<PtyHostRunning> {
    this.requireStarted();
    if (this.sessions.has(input.sessionId)) {
      throw new Error(`PTY session already exists: ${input.sessionId}`);
    }
    const containment = this.platform === "windows" ? "job-object" : "process-group";
    this.protocol.sendToHost({
      contractVersion: 1,
      kind: "create",
      sessionId: input.sessionId,
      hostGeneration: input.hostGeneration,
      scope: input.launch.scope,
      executable: input.launch.resolvedProfile.executable,
      arguments: input.launch.arguments,
      cwd: input.cwd,
      cols: input.cols,
      rows: input.rows,
      env: [...input.protectedEnv],
    });
    this.sessions.set(input.sessionId, { containment, outputSeq: 0n, commandSeq: 0n, hasChildren: false });
    const processGroupId = `memory-${input.sessionId}`;
    this.publish({
      contractVersion: 1,
      kind: "containment",
      sessionId: input.sessionId,
      hostGeneration: this.hostGeneration,
      established: true,
      mechanism: containment,
      processGroupId,
    });
    this.publish({
      contractVersion: 1,
      kind: "running",
      sessionId: input.sessionId,
      hostGeneration: this.hostGeneration,
      rootPid: 1,
      processGroupId,
      containment,
    });
    return { sessionId: input.sessionId, hostGeneration: this.hostGeneration, state: "running", containment };
  }

  /** Routes a terminal's commands and output to one deterministic session. */
  async route(route: PtyHostRoute): Promise<void> {
    this.routes.set(route.ptyId, route);
    this.terminalData.route(route);
  }

  /** Drops a terminal's route when it still names the session. */
  unroute(ptyId: string, hostSessionId: string): void {
    if (this.routes.get(ptyId)?.hostSessionId === hostSessionId) this.routes.delete(ptyId);
    this.terminalData.unroute(ptyId, hostSessionId);
  }

  /** Stamps and applies input, then emits its cumulative acknowledgement. */
  async write(ptyId: string, data: string): Promise<void> {
    const { route, session, commandSeq } = this.nextCommand(ptyId);
    this.protocol.sendToHost({ contractVersion: 1, kind: "command.input", sessionId: route.hostSessionId, hostGeneration: route.hostGeneration, attachmentEpoch: "0", commandSeq, dataBase64: NodeBuffer.Buffer.from(data, "utf8").toString("base64") });
    this.acknowledge(route, session, commandSeq);
  }

  /** Stamps and applies a resize, then emits its cumulative acknowledgement. */
  async resize(ptyId: string, cols: number, rows: number): Promise<void> {
    const { route, session, commandSeq } = this.nextCommand(ptyId);
    this.protocol.sendToHost({ contractVersion: 1, kind: "command.resize", sessionId: route.hostSessionId, hostGeneration: route.hostGeneration, attachmentEpoch: "0", commandSeq, cols, rows });
    this.acknowledge(route, session, commandSeq);
  }

  private nextCommand(ptyId: string): { route: PtyHostRoute; session: InMemorySession; commandSeq: string } {
    const route = this.routes.get(ptyId);
    if (!route) throw new Error(`PTY not found: ${ptyId}`);
    const session = this.requireSession(route.hostSessionId);
    return { route, session, commandSeq: (session.commandSeq + 1n).toString() };
  }

  private acknowledge(route: PtyHostRoute, session: InMemorySession, commandSeq: string): void {
    session.commandSeq = BigInt(commandSeq);
    this.publish({ contractVersion: 1, kind: "commandAck", sessionId: route.hostSessionId, hostGeneration: this.hostGeneration, attachmentEpoch: "0", appliedCommandSeq: commandSeq, appliedOutputSeq: session.outputSeq.toString() });
  }

  /** Validates generation and returns deterministic child state. */
  async inspectChildren(sessionId: string, hostGeneration: string): Promise<{ hasChildren: boolean }> {
    const session = this.requireSession(sessionId);
    this.protocol.sendToHost({ contractVersion: 1, kind: "inspectChildren", sessionId, hostGeneration });
    return { hasChildren: session.hasChildren };
  }

  /** Applies a close barrier and emits a final exit event. */
  async close(input: PtyHostClose): Promise<void> {
    const session = this.requireSession(input.sessionId);
    this.protocol.sendToHost({
      contractVersion: 1, kind: "close", sessionId: input.sessionId, hostGeneration: input.hostGeneration,
      closeSeq: (session.commandSeq + 1n).toString(), reason: input.reason,
    });
    this.publishExit({ contractVersion: 1, kind: "exit", sessionId: input.sessionId, hostGeneration: this.hostGeneration, finalOutputSeq: session.outputSeq.toString(), code: 0, signal: null, reason: "user-close" });
    this.sessions.delete(input.sessionId);
  }

  /** Closes the deterministic host and clears all sessions. */
  async shutdown(): Promise<void> {
    if (this.started) {
      this.protocol.sendToHost({ contractVersion: 1, kind: "shutdown", hostGeneration: this.hostGeneration, reason: "app-shutdown" });
      for (const [sessionId, session] of this.sessions) {
        this.publishExit({
          contractVersion: 1,
          kind: "exit",
          sessionId,
          hostGeneration: this.hostGeneration,
          finalOutputSeq: session.outputSeq.toString(),
          code: 0,
          signal: null,
          reason: "user-close",
        });
      }
    }
    this.sessions.clear();
    this.listeners.clear();
    this.started = false;
  }

  /** Subscribes to validated deterministic host events. */
  subscribe(listener: (event: PtyHostEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Emits one bounded output batch for a live deterministic session. */
  emitOutput(sessionId: string, data: Uint8Array): void {
    const session = this.requireSession(sessionId);
    session.outputSeq += 1n;
    const event = this.protocol.receiveFromHost({ contractVersion: 1, kind: "output", sessionId, hostGeneration: this.hostGeneration, outputSeq: session.outputSeq.toString(), dataBase64: NodeBuffer.Buffer.from(data).toString("base64") });
    this.terminalData.takeHostEvent(event);
  }

  /** Ends a shell naturally after its final output batch. */
  emitExit(sessionId: string, code: number | null): void {
    const session = this.requireSession(sessionId);
    this.publishExit({
      contractVersion: 1, kind: "exit", sessionId, hostGeneration: this.hostGeneration,
      finalOutputSeq: session.outputSeq.toString(), code, signal: null, reason: "natural",
    });
    this.sessions.delete(sessionId);
  }

  private publish(event: PtyHostEvent): void {
    this.deliver(this.protocol.receiveFromHost(event));
  }

  /** An exit waits behind its session's output held for a route, as in the worker. */
  private publishExit(event: Extract<PtyHostEvent, { kind: "exit" }>): void {
    const validated = this.protocol.receiveFromHost(event);
    if (!this.terminalData.takeHostEvent(validated)) this.deliver(validated);
  }

  private deliver(event: PtyHostEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  private requireStarted(): void {
    if (!this.started) throw new Error("PTY host is not started");
  }

  private requireSession(sessionId: string): InMemorySession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`PTY session not found: ${sessionId}`);
    return session;
  }
}
