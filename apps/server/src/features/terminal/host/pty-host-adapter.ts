import type { TerminalLaunchSnapshot } from "@mcode/contracts/models/terminal";
import type { PtyHostEvent } from "./pty-host-protocol.js";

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

/** Private process seam used by the Terminal session runtime. */
export interface PtyHostAdapter {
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
