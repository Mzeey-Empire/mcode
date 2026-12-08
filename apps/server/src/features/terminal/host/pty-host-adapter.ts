import type { TerminalLaunchSnapshot } from "@mcode/contracts/models/terminal";
import type { PtyHostEvent } from "./pty-host-protocol.js";
import type { TerminalReattachResult } from "../backends/terminal-backend.js";
import type { TerminalDataSettings } from "../io/terminal-data-plane.js";

/** Host health returned when a PTY host starts. */
export interface PtyHostHealth {
  readonly hostGeneration: string;
  readonly state: "starting" | "healthy" | "degraded" | "unhealthy" | "stopped";
}

/** Content-free measurements exposed by the supervised PTY host. */
export interface PtyHostDiagnostics {
  readonly lastHeartbeatMsAgo: number | null;
  readonly queueBytes: number;
  readonly eventLoopLagMs: number;
  readonly hostRssBytes: string;
}

/** Strict request that creates one native PTY. */
export interface PtyHostCreate {
  readonly sessionId: string;
  readonly hostGeneration: string;
  readonly launch: TerminalLaunchSnapshot;
  readonly cwd: string;
  readonly protectedEnv: ReadonlyArray<{
    readonly name: string;
    readonly value: string;
  }>;
  readonly cols: number;
  readonly rows: number;
}

/** Confirmation that a native PTY is running under containment. */
export interface PtyHostRunning {
  readonly sessionId: string;
  readonly hostGeneration: string;
  readonly state: "running";
  readonly containment: "job-object" | "process-group";
}

/** Binds a terminal id to the running host session its input, resize and close reach. */
export interface PtyHostRoute {
  readonly ptyId: string;
  readonly hostSessionId: string;
  readonly hostGeneration: string;
  readonly phase: "command" | "shell";
}

/** Attachment-independent PTY close barrier, sequenced after the terminal's earlier commands. */
export interface PtyHostClose {
  readonly ptyId: string;
  readonly sessionId: string;
  readonly hostGeneration: string;
  readonly reason: "user" | "scope-reset" | "workspace-delete" | "app-shutdown";
}

/** What the terminal I/O worker reports to main about terminal output. */
export type TerminalDataEvent =
  | { readonly kind: "actionOutput"; readonly ptyId: string; readonly bytes: Uint8Array }
  // LEGACY PUSH BRIDGE (unit 4b deletes): output and exits for the old pushes.
  | { readonly kind: "legacyData"; readonly ptyId: string; readonly seq: number; readonly bytes: Uint8Array }
  | { readonly kind: "legacyExit"; readonly ptyId: string; readonly code: number; readonly exitCode?: null };

/**
 * Main's side of the terminal data plane, which owns every terminal's
 * output: main reports the lifecycle facts only it knows and hears back
 * command-phase output for its action terminals.
 */
export interface TerminalDataChannel {
  /** Starts a terminal's output state, paused until a client resumes it. */
  open(ptyId: string): void;
  /** Records output main synthesized; call it before the create whose output follows it. */
  inject(ptyId: string, bytes: Uint8Array): void;
  /** Releases the terminal's held output, then sends its exit after it. */
  exited(ptyId: string, exitCode: number | null): void;
  /** Drops a closed terminal's output state. */
  remove(ptyId: string): void;
  updateSettings(settings: TerminalDataSettings): void;
  subscribeTerminalData(listener: (event: TerminalDataEvent) => void): () => void;
  /** The data socket clients read output from, once it listens. */
  dataChannel(): { readonly port: number } | null;
  // LEGACY PUSH BRIDGE (unit 4b deletes): the old RPCs and the main socket's backpressure.
  legacyPause(ptyId: string): void;
  legacyResume(ptyId: string): void;
  legacyBufferedAmount(bytes: number): void;
  /** Replays through the legacy push, then resolves with the reattach reply. */
  legacyReattach(ptyId: string, lastSeq: number, cold: boolean): Promise<TerminalReattachResult>;
  legacyCheckpoint(ptyId: string, seq: number, data: string): Promise<{ accepted: boolean }>;
}

/** Private process seam used by the Terminal session runtime. */
export interface PtyHostAdapter {
  /** Terminal output, which the terminal I/O worker owns. */
  readonly terminalData: TerminalDataChannel;
  start(): Promise<PtyHostHealth>;
  /** Returns the latest host measurements without session content. */
  diagnostics?(): PtyHostDiagnostics;
  create(input: PtyHostCreate): Promise<PtyHostRunning>;
  /** Routes a terminal's commands to a host session that is running. */
  route(route: PtyHostRoute): void;
  /** Stops routing to a host session; a later phase's route is left alone. */
  unroute(ptyId: string, hostSessionId: string): void;
  /** Sends input after every command already sent to the routed session. */
  write(ptyId: string, data: string): Promise<void>;
  /** Sends a resize after every command already sent to the routed session. */
  resize(ptyId: string, cols: number, rows: number): Promise<void>;
  inspectChildren(
    sessionId: string,
    hostGeneration: string,
  ): Promise<{ hasChildren: boolean }>;
  close(input: PtyHostClose): Promise<void>;
  shutdown(): Promise<void>;
  subscribe(listener: (event: PtyHostEvent) => void): () => void;
}
