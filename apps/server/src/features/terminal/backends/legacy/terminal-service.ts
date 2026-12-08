/**
 * Legacy PTY (pseudo-terminal) management service.
 * Spawns and manages terminal sessions tied to threads.
 * Extracted from apps/desktop/src/main/pty-manager.ts.
 */

import { injectable, inject } from "tsyringe";
import * as NodePath from "node:path";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import { v4 as uuid } from "uuid";
import { logger } from "@mcode/shared";
import { HOME_TERMINAL_SCOPE_ID, TERMINAL_MAX_PER_SCOPE, type TerminalProfileReference, type TerminalResolvedProfile, type TerminalScope } from "@mcode/contracts/models/terminal";
import { type LegacyTerminalRecord, type LegacyTerminalCreateResult } from "@mcode/contracts/ws/terminal-legacy";
import { type Settings } from "@mcode/contracts/models/settings";
import { type WorkspaceEnvironmentActionLaunchSnapshot } from "@mcode/contracts/models/workspace-environment";
import { replayCapBytesForScrollback } from "./terminal-replay-buffer.js";
import type { PtyHostAdapter, TerminalDataEvent } from "../../host/pty-host-adapter.js";
import type { TerminalDataSettings } from "../../io/terminal-data-plane.js";
import type { PtyHostEvent } from "../../host/pty-host-protocol.js";
import type { ThreadRepo } from "../../../thread-control/persistence/thread-repo.js";
import type { WorkspaceRepo } from "../../../projects/persistence/workspace-repo.js";
import { assertTerminalOutsideMove } from "../../../projects/lifecycle/workspace-move-gate.js";
import { GitWorktreeService } from "../../../projects/git/git-worktree-service.js";
import type { SettingsService } from "../../../settings/settings-service.js";
import { EnvService } from "../../../../runtime/environment/env-service.js";
import { ActionTerminalClosedError, TerminalCapacityError, type ActionTerminal, type ActionTerminalRequest, type PreparedActionLaunch, type TerminalReattachResult } from "../terminal-backend.js";
import { ActionTerminalEvents, actionCommandEcho } from "./action-terminal-events.js";

/** Resolved host launch shared by command and interactive shell phases. */
export interface LegacyTerminalLaunch {
  readonly executable: string;
  readonly arguments: string[];
  readonly requestedProfileId: TerminalProfileReference;
  readonly resolvedProfile: TerminalResolvedProfile;
  readonly environment?: Record<string, string>;
}

interface PtyProcess {
  readonly id: string;
  readonly hostGeneration: string;
  status: "creating" | "running";
  creation: Promise<boolean>;
  readonly exited: Promise<void>;
  resolveExit(): void;
  afterExit: "shell" | "retain" | "replace";
}

type TerminalPhase =
  | { readonly kind: "pending" }
  | { readonly kind: "command" | "shell"; readonly process: PtyProcess }
  | { readonly kind: "exited"; readonly exitCode: number | null };

interface ActionState {
  readonly actionId: string;
  readonly shellLaunch: LegacyTerminalLaunch;
  readonly events: ActionTerminalEvents;
  /** Set once a command has run, so a rerun clears the screen first. */
  ran: boolean;
}

interface PtySession {
  readonly id: string;
  readonly threadId: string;
  readonly shell: string;
  readonly cwd: string;
  readonly createdAt: string;
  readonly action: ActionState | null;
  phase: TerminalPhase;
  cols: number;
  rows: number;
  transition: Promise<void>;
  operation: Promise<void>;
  closePromise: Promise<void> | null;
}

/** Callbacks for streaming PTY output and exit events to connected clients. */
export interface PtySender {
  json: (channel: string, data: Record<string, unknown>) => void;
  data: (ptyId: string, seq: number, bytes: Uint8Array) => void;
}

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const MAX_HOST_ENVIRONMENT_NAMES = 256;
const MAX_HOST_ENVIRONMENT_BYTES = 65_536;
/** Erases the screen and scrollback, then homes the cursor. */
const RERUN_CLEAR_SCREEN = Buffer.from("\u001b[2J\u001b[3J\u001b[H");

function shellBasename(shellPath: string): string {
  return (shellPath.split(/[\\/]/).pop() ?? shellPath).replace(/\.exe$/i, "").slice(0, 64);
}

function currentProcess(session: PtySession): PtyProcess | null {
  return session.phase.kind === "command" || session.phase.kind === "shell" ? session.phase.process : null;
}

function terminalDataSettings(terminal: Settings["terminal"]): TerminalDataSettings {
  return {
    scrollback: terminal.behavior.scrollback,
    highBytes: terminal.flowControl.serverHighBytes,
    lowBytes: terminal.flowControl.serverLowBytes,
  };
}

/**
 * Owns retained terminal records and routes each phase's host session to its
 * stable web id. Output, replay and flow control live in the terminal I/O
 * worker (TerminalDataPlane); this service tells it what only main knows.
 */
@injectable()
export class TerminalService {
  private readonly sessions = new Map<string, PtySession>();
  private readonly hostSessions = new Map<string, PtySession>();
  private readonly threadIndex = new Map<string, Set<string>>();
  private sender: PtySender | null = null;
  private lastScrollback: number;
  private readonly unsubscribeSettings: () => void;
  private readonly unsubscribeHost: () => void;
  private readonly unsubscribeTerminalData: () => void;
  private useGracefulKill = false;

  constructor(
    @inject("ThreadRepo") private readonly threadRepo: ThreadRepo,
    @inject("WorkspaceRepo") private readonly workspaceRepo: WorkspaceRepo,
    @inject(GitWorktreeService) private readonly gitWorktrees: GitWorktreeService,
    @inject("SettingsService") private readonly settingsService: SettingsService,
    @inject(EnvService) private readonly envService: EnvService,
    @inject("PtyHost") private readonly host: PtyHostAdapter,
  ) {
    // The worker resizes live replay buffers when terminal.scrollback changes,
    // so running sessions honour the new retention window.
    const terminal = this.settingsService.get().terminal;
    this.lastScrollback = terminal.behavior.scrollback;
    this.host.terminalData.updateSettings(terminalDataSettings(terminal));
    this.unsubscribeSettings = this.settingsService.on("change", (next) => {
      // Unrelated settings edits stay off the worker.
      if (next.terminal.behavior.scrollback === this.lastScrollback) return;
      this.lastScrollback = next.terminal.behavior.scrollback;
      this.host.terminalData.updateSettings(terminalDataSettings(next.terminal));
    });
    this.unsubscribeHost = this.host.subscribe((event) => this.handleHostEvent(event));
    this.unsubscribeTerminalData = this.host.terminalData.subscribeTerminalData((event) => this.handleTerminalData(event));
  }

  /** Set the sender used to stream PTY data to connected clients. */
  setSender(sender: PtySender): void {
    this.sender = sender;
  }

  /** Creates an ordinary shell terminal, retaining its record after exit. */
  async create(scopeId: string, launch: LegacyTerminalLaunch, replacesPtyId?: string): Promise<LegacyTerminalCreateResult> {
    const session = this.reserveTerminal(scopeId, launch, null, replacesPtyId);
    try {
      await this.launchProcess(session, "shell", launch, session.id);
      return { ...this.sessionRecord(session), shell: shellBasename(session.shell) };
    } catch (error) {
      this.removePty(session.id);
      throw error;
    }
  }

  private reserveTerminal(
    scopeId: string,
    launch: LegacyTerminalLaunch,
    action: ActionState | null,
    replacesPtyId?: string,
  ): PtySession {
    const cwd = this.resolveWorkingDirectory(scopeId);
    assertTerminalOutsideMove(cwd, this.workspaceRepo.unfinishedMoveFolders());
    if (!NodePath.isAbsolute(cwd) || !NodeFS.existsSync(cwd) || !NodeFS.statSync(cwd).isDirectory()) {
      throw new Error(`Invalid working directory: ${cwd}`);
    }
    const createdAt = this.removeExitedReplacement(scopeId, replacesPtyId);
    this.assertCapacity(scopeId, action !== null);
    const session: PtySession = {
      id: uuid(), threadId: scopeId, shell: launch.executable, cwd,
      createdAt: createdAt ?? new Date().toISOString(), action, phase: { kind: "pending" },
      cols: DEFAULT_COLS, rows: DEFAULT_ROWS,
      transition: Promise.resolve(), operation: Promise.resolve(), closePromise: null,
    };
    this.sessions.set(session.id, session);
    const index = this.threadIndex.get(scopeId) ?? new Set<string>();
    index.add(session.id);
    this.threadIndex.set(scopeId, index);
    this.host.terminalData.open(session.id);
    return session;
  }

  private assertCapacity(scopeId: string, action: boolean): void {
    if ((this.threadIndex.get(scopeId)?.size ?? 0) >= TERMINAL_MAX_PER_SCOPE) {
      throw new TerminalCapacityError(`Maximum PTY limit (${TERMINAL_MAX_PER_SCOPE}) reached for scope ${scopeId}`);
    }
    if (action && this.sessions.size >= this.settingsService.get().terminal.behavior.sessionLimit) {
      throw new Error("The app-wide Terminal session limit is reached");
    }
  }

  private removeExitedReplacement(scopeId: string, replacesPtyId?: string): string | undefined {
    const session = replacesPtyId === undefined ? undefined : this.sessions.get(replacesPtyId);
    if (!session || session.threadId !== scopeId || session.action || session.phase.kind !== "exited") return undefined;
    this.removePty(session.id);
    return session.createdAt;
  }

  private async launchProcess(
    session: PtySession, kind: "command" | "shell", launch: LegacyTerminalLaunch, hostId = uuid(),
  ): Promise<void> {
    const { hostGeneration } = await this.host.start();
    this.assertOpen(session);
    let resolveExit = (): void => {};
    const exited = new Promise<void>((resolve) => { resolveExit = resolve; });
    const process: PtyProcess = {
      id: hostId, hostGeneration, status: "creating",
      creation: Promise.resolve(false),
      exited, resolveExit, afterExit: kind === "command" ? "shell" : "retain",
    };
    session.phase = { kind, process };
    this.hostSessions.set(hostId, session);
    const creation = this.createHostProcess(session, process, launch);
    process.creation = creation.then(() => true, () => false);
    try {
      await creation;
      process.status = "running";
      // An exit that raced ahead of this continuation already ended the phase; routing it would resurrect it.
      if (currentProcess(session) === process) {
        this.host.route({ ptyId: session.id, hostSessionId: hostId, hostGeneration, phase: kind });
      }
    } catch (error) {
      this.hostSessions.delete(hostId);
      if (currentProcess(session) === process) {
        session.phase = { kind: "exited", exitCode: null };
      }
      resolveExit();
      this.assertOpen(session);
      throw error;
    }
  }

  private async createHostProcess(session: PtySession, process: PtyProcess, launch: LegacyTerminalLaunch): Promise<void> {
    await this.host.create({
      sessionId: process.id, hostGeneration: process.hostGeneration,
      launch: {
        requestedProfileId: launch.requestedProfileId, resolvedProfile: launch.resolvedProfile,
        scope: this.scopeFor(session.threadId), arguments: launch.arguments,
      },
      cwd: session.cwd,
      protectedEnv: this.environmentSnapshot(launch.environment ?? this.envService.getEnv()),
      cols: session.cols, rows: session.rows,
    });
  }

  private assertOpen(session: PtySession): void {
    if (!this.sessions.has(session.id) || session.closePromise) throw new ActionTerminalClosedError("Terminal scope was closed");
  }

  /** Resolves the checkout path of a thread or workspace session, or the home directory for the home scope. */
  resolveWorkingDirectory(scopeId: string): string {
    if (scopeId === HOME_TERMINAL_SCOPE_ID) return NodeOS.homedir();
    const thread = this.threadRepo.findById(scopeId);
    if (thread) {
      const workspace = this.workspaceRepo.findById(thread.workspace_id);
      if (!workspace) throw new Error(`Workspace not found: ${thread.workspace_id}`);
      return this.gitWorktrees.resolveWorkingDir(workspace.path, thread.mode, thread.worktree_path);
    }
    const workspace = this.workspaceRepo.findById(scopeId);
    if (!workspace) throw new Error(`Thread or workspace not found: ${scopeId}`);
    return workspace.path;
  }

  private scopeFor(scopeId: string): TerminalScope {
    if (scopeId === HOME_TERMINAL_SCOPE_ID) return { kind: "home" };
    const thread = this.threadRepo.findById(scopeId);
    if (thread) return { kind: "thread", workspaceId: thread.workspace_id, threadId: thread.id };
    return { kind: "workspace", workspaceId: scopeId };
  }

  private environmentSnapshot(environment: Record<string, string>): Array<{ name: string; value: string }> {
    const entries = Object.entries(environment)
      .filter(([name, value]) => /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name) && typeof value === "string")
      .sort(([left], [right]) => left.localeCompare(right));
    if (entries.length > MAX_HOST_ENVIRONMENT_NAMES) {
      throw new Error("Terminal environment exceeds the host boundary limit");
    }
    for (const [, value] of entries) {
      if (value.length > 8_192) {
        throw new Error("Terminal environment contains an invalid entry");
      }
    }
    const snapshot = entries.map(([name, value]) => ({ name, value }));
    if (Buffer.byteLength(JSON.stringify(snapshot), "utf8") > MAX_HOST_ENVIRONMENT_BYTES) {
      throw new Error("Terminal environment exceeds the host boundary limit");
    }
    return snapshot;
  }

  /** Opens one attachable action record and starts its command when approval is present. */
  async openActionTerminal(
    input: ActionTerminalRequest,
    shellLaunch: LegacyTerminalLaunch,
    prepare: (launch: PreparedActionLaunch, cwd: string) => Promise<{
      readonly launch: LegacyTerminalLaunch;
      readonly snapshot: WorkspaceEnvironmentActionLaunchSnapshot;
    }>,
  ): Promise<ActionTerminal> {
    const events = new ActionTerminalEvents(replayCapBytesForScrollback(this.lastScrollback));
    const session = this.reserveTerminal(input.threadId, shellLaunch, { actionId: input.actionId, shellLaunch, events, ran: false });
    let snapshot: WorkspaceEnvironmentActionLaunchSnapshot | null = null;
    const run = (launch: PreparedActionLaunch): Promise<WorkspaceEnvironmentActionLaunchSnapshot> =>
      this.serializeAction(session, async () => {
        snapshot = await this.runAction(session, launch, prepare);
        return snapshot;
      });
    const terminal: ActionTerminal = {
      terminalSessionId: session.id, run,
      get snapshot() { return snapshot; },
      stopCommand: (afterExit) => this.serializeAction(session, () => this.stopActionProcess(session, afterExit === "replace")),
      onCommandOutput: events.onCommandOutput, onCommandExit: events.onCommandExit, onClosed: events.onClosed,
    };
    try {
      if (input.launch !== "pending-approval") await run(input.launch);
      return terminal;
    } catch (error) {
      await this.kill(session.id);
      throw error;
    }
  }

  private serializeAction<T>(session: PtySession, operation: () => Promise<T>): Promise<T> {
    const next = session.operation.then(operation);
    session.operation = next.then(() => undefined, () => undefined);
    return next;
  }

  private async runAction(
    session: PtySession, input: PreparedActionLaunch,
    prepare: (launch: PreparedActionLaunch, cwd: string) => Promise<{
      readonly launch: LegacyTerminalLaunch; readonly snapshot: WorkspaceEnvironmentActionLaunchSnapshot;
    }>,
  ): Promise<WorkspaceEnvironmentActionLaunchSnapshot> {
    this.assertOpen(session);
    const prepared = await prepare(input, session.cwd);
    await this.stopActionProcess(session, true);
    await session.transition;
    this.assertOpen(session);
    session.action?.events.reset();
    // A rerun starts a new ConPTY/PTY that paints as if on a blank screen, so the previous run's rows must go first or the two overprint.
    const isRerun = session.action?.ran === true;
    if (session.action) session.action.ran = true;
    const echo = actionCommandEcho(session.shell, session.cwd, input.script);
    // Posted before the create, so the echo precedes the command's output.
    this.host.terminalData.inject(session.id, isRerun ? Buffer.concat([RERUN_CLEAR_SCREEN, echo]) : echo);
    const environment = this.envService.getEnv();
    try {
      await this.launchProcess(session, "command", { ...prepared.launch, environment });
      this.assertOpen(session);
    } catch (error) {
      this.assertOpen(session);
      session.phase = { kind: "exited", exitCode: null };
      this.notifyTerminalExit(session, null);
      throw error;
    }
    return { ...prepared.snapshot, environmentNames: Object.keys(environment).sort() };
  }

  private async stopActionProcess(session: PtySession, replacing = false): Promise<void> {
    await session.transition;
    if (!replacing && session.phase.kind !== "command") return;
    const process = currentProcess(session);
    if (!process) return;
    await process.creation;
    if (currentProcess(session) !== process) return;
    const afterExit = process.afterExit;
    process.afterExit = replacing ? "replace" : "shell";
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (session.phase.kind !== "command") {
        await this.closeProcess(session, process, "user");
        return;
      }
      await this.interruptProcess(session, process);
      const exited = await Promise.race([
        process.exited.then(() => true),
        new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), 5_000); }),
      ]);
      if (!exited) await this.closeProcess(session, process, "user");
      await process.exited;
      await session.transition;
    } finally {
      clearTimeout(timer);
      if (currentProcess(session) === process) process.afterExit = afterExit;
    }
  }

  private async interruptProcess(session: PtySession, process: PtyProcess): Promise<void> {
    try {
      await this.write(session.id, "\u0003");
    } catch {
      await this.closeProcess(session, process, "user");
    }
  }

  private async closeProcess(session: PtySession, process: PtyProcess, reason: "user" | "app-shutdown"): Promise<void> {
    if (currentProcess(session) !== process) return;
    // The host adapter sequences the close behind every write and resize already sent.
    await this.host.close({ ptyId: session.id, sessionId: process.id, hostGeneration: process.hostGeneration, reason });
    // Some adapters acknowledge close without an exit event.
    if (currentProcess(session) === process) this.processExited(session, process, null);
  }

  /**
   * Hold a PTY under the client-request pause source. Idempotent.
   * Throws if the PTY ID is not found.
   */
  pause(ptyId: string): void {
    const session = this.sessions.get(ptyId);
    if (session?.phase.kind === "exited") return;
    if (!session) throw new Error(`PTY not found: ${ptyId}`);
    this.host.terminalData.legacyPause(ptyId);
  }

  /**
   * Release the client-request pause source for a PTY. Idempotent.
   * Throws if the PTY ID is not found.
   */
  resume(ptyId: string): void {
    if (!this.sessions.has(ptyId)) throw new Error(`PTY not found: ${ptyId}`);
    this.host.terminalData.legacyResume(ptyId);
  }

  /**
   * Invoked by the socket coordinator with the current worst-case
   * ws.bufferedAmount across all connected clients.
   */
  onBufferedAmountTick(bufferedAmount: number): void {
    this.host.terminalData.legacyBufferedAmount(bufferedAmount);
  }

  /** Writes to the currently routed process, never an earlier phase. */
  write(ptyId: string, data: string): Promise<void> {
    this.requireRunningProcess(ptyId);
    return this.host.write(ptyId, data);
  }

  /** Resizes the current process and retains dimensions for the following phase. */
  resize(ptyId: string, cols: number, rows: number): Promise<void> {
    this.requireRunningProcess(ptyId);
    const session = this.sessions.get(ptyId);
    if (session) { session.cols = cols; session.rows = rows; }
    return this.host.resize(ptyId, cols, rows);
  }

  private requireRunningProcess(ptyId: string): PtyProcess {
    const session = this.sessions.get(ptyId);
    const process = session && currentProcess(session);
    if (!process) throw new Error(`PTY not found: ${ptyId}`);
    if (session.closePromise || process.status !== "running") throw new Error("PTY is not running");
    return process;
  }

  /** Closes a retained record, interrupting an active command without starting a shell. */
  async kill(
    ptyId: string,
    reason: "user-requested-process-tree-close" | "app-shutdown" = "user-requested-process-tree-close",
  ): Promise<void> {
    const session = this.sessions.get(ptyId);
    if (!session) return;
    if (session.closePromise) return session.closePromise;
    const closing = Promise.resolve().then(async () => {
      await session.transition;
      const process = currentProcess(session);
      if (process) {
        await process.creation;
        process.afterExit = "replace";
        await this.closeProcess(session, process, reason === "app-shutdown" && this.useGracefulKill ? "app-shutdown" : "user");
      }
      this.notifyTerminalExit(session, null);
      this.removePty(ptyId);
    });
    session.closePromise = closing.catch((error: unknown) => {
      session.closePromise = null;
      const process = currentProcess(session);
      if (process) process.afterExit = session.phase.kind === "command" ? "shell" : "retain";
      throw error;
    });
    return session.closePromise;
  }

  /** Closes visible shells, including hidden action terminals only for scope teardown. */
  async killByThread(threadId: string, includeActions = false): Promise<void> {
    const ids = [...(this.threadIndex.get(threadId) ?? [])]
      .filter((id) => includeActions || !this.sessions.get(id)?.action);
    await Promise.all(ids.map((id) => this.kill(id)));
  }

  /** Stops the host after in-flight creations settle; its shutdown follows every command already sent. */
  async shutdown(): Promise<void> {
    this.unsubscribeSettings();
    this.unsubscribeHost();
    this.unsubscribeTerminalData();
    const sessions = [...this.sessions.values()];
    await Promise.allSettled(sessions.map(async (session) => {
      await session.transition;
      await currentProcess(session)?.creation;
    }));
    await this.host.shutdown();
    for (const session of sessions) this.removePty(session.id);
  }

  /**
   * Enable or disable graceful signal ladder (SIGHUP → SIGTERM → SIGKILL) for
   * the next destroyPty calls. Call with `true` just before app-quit shutdown.
   * User-initiated kills remain force-immediate regardless of this flag.
   */
  setGracefulKill(enabled: boolean): void {
    this.useGracefulKill = enabled;
  }

  /**
   * Replay buffered PTY output to a reconnecting client.
   * The worker sends chunks with seq > lastSeq through the terminal.data push,
   * then this resolves with whether the replay window was exceeded.
   *
   * @param ptyId - The PTY session to replay.
   * @param lastSeq - Last seq number the client received before the disconnect.
   */
  async reattach(ptyId: string, lastSeq: number, cold = false): Promise<TerminalReattachResult> {
    if (!this.sessions.has(ptyId)) throw new Error(`PTY not found: ${ptyId}`);
    return this.host.terminalData.legacyReattach(ptyId, lastSeq, cold);
  }

  /** The terminal I/O worker's data socket, once it listens. */
  dataChannel(): { readonly port: number } | null {
    return this.host.terminalData.dataChannel();
  }

  /** Saves a bounded serialized renderer state for a later cold mount. */
  async checkpoint(ptyId: string, seq: number, data: string): Promise<{ accepted: boolean }> {
    if (!this.sessions.has(ptyId)) throw new Error(`PTY not found: ${ptyId}`);
    return this.host.terminalData.legacyCheckpoint(ptyId, seq, data);
  }

  /** Lists all retained records, including pending approval and exited terminals. */
  listActiveSessions(): LegacyTerminalRecord[] {
    return [...this.sessions.values()]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((session) => this.sessionRecord(session));
  }

  private sessionRecord(session: PtySession): LegacyTerminalRecord {
    const phase = session.phase;
    return {
      ptyId: session.id, threadId: session.threadId, shell: shellBasename(session.shell), cwd: session.cwd,
      kind: session.action ? "action" : "shell",
      ...(session.action ? { actionId: session.action.actionId } : {}),
      state: this.recordState(phase),
      exitCode: phase.kind === "exited" ? phase.exitCode : null, createdAt: session.createdAt,
    };
  }

  private recordState(phase: TerminalPhase): "pending" | "running" | "exited" {
    if (phase.kind === "exited") return "exited";
    if (phase.kind === "pending" || phase.process.status === "creating") return "pending";
    return "running";
  }

  /** Reports children of the current phase's process. */
  async hasChildren(ptyId: string): Promise<{ hasChildren: boolean }> {
    const session = this.sessions.get(ptyId);
    if (!session) throw new Error(`PTY not found: ${ptyId}`);
    const process = currentProcess(session);
    return process ? this.host.inspectChildren(process.id, process.hostGeneration) : { hasChildren: false };
  }

  private handleHostEvent(event: PtyHostEvent): void {
    if (event.kind === "exit") this.handleHostExit(event);
    if (event.kind === "failure") this.handleHostFailure(event);
  }

  private handleTerminalData(event: TerminalDataEvent): void {
    // The worker sends a command's output before releasing its exit, so it
    // reaches the action owner while the command phase is still current.
    if (event.kind === "actionOutput") this.sessions.get(event.ptyId)?.action?.events.emitOutput(event.bytes);
    else this.relayToLegacyPush(event);
  }

  /** LEGACY PUSH BRIDGE (unit 4b deletes): relays the worker's output and exits to terminal.data and terminal.exit. */
  private relayToLegacyPush(event: Exclude<TerminalDataEvent, { kind: "actionOutput" }>): void {
    if (event.kind === "legacyData") {
      this.sender?.data(event.ptyId, event.seq, event.bytes);
      return;
    }
    this.sender?.json("terminal.exit", {
      ptyId: event.ptyId, code: event.code, ...(event.exitCode === null ? { exitCode: null } : {}),
    });
  }

  private handleHostExit(event: Extract<PtyHostEvent, { kind: "exit" }>): void {
    const session = this.hostSessions.get(event.sessionId);
    const process = session && currentProcess(session);
    if (session && process?.hostGeneration === event.hostGeneration) this.processExited(session, process, event.code);
  }

  private handleHostFailure(event: Extract<PtyHostEvent, { kind: "failure" }>): void {
    for (const session of this.sessions.values()) {
      const process = currentProcess(session);
      if (!process || process.hostGeneration !== event.hostGeneration) continue;
      process.afterExit = "retain";
      this.processExited(session, process, 1);
    }
  }

  private processExited(session: PtySession, process: PtyProcess, exitCode: number | null): void {
    const wasCommand = session.phase.kind === "command";
    this.hostSessions.delete(process.id);
    this.host.unroute(session.id, process.id);
    session.phase = { kind: "exited", exitCode };
    if (wasCommand) session.action?.events.emitExit(session.closePromise ? 130 : exitCode);
    if (process.afterExit === "shell" && !session.closePromise && session.action) {
      session.transition = this.launchFollowingShell(session, session.action.shellLaunch);
    } else if (process.afterExit === "retain") {
      this.notifyTerminalExit(session, exitCode);
    }
    process.resolveExit();
  }

  private async launchFollowingShell(session: PtySession, launch: LegacyTerminalLaunch): Promise<void> {
    try {
      await this.launchProcess(session, "shell", launch);
    } catch (error) {
      if (session.closePromise || !this.sessions.has(session.id)) return;
      logger.warn("Action terminal shell launch failed", { id: session.id, error: String(error) });
      session.phase = { kind: "exited", exitCode: null };
      this.notifyTerminalExit(session, null);
    }
  }

  private notifyTerminalExit(session: PtySession, exitCode: number | null): void {
    this.host.terminalData.exited(session.id, exitCode);
  }

  private removePty(ptyId: string): void {
    const session = this.sessions.get(ptyId);
    if (!session) return;
    this.sessions.delete(ptyId);
    const process = currentProcess(session);
    if (process) {
      this.hostSessions.delete(process.id);
      this.host.unroute(ptyId, process.id);
    }
    const index = this.threadIndex.get(session.threadId);
    index?.delete(ptyId);
    if (index?.size === 0) this.threadIndex.delete(session.threadId);
    this.host.terminalData.remove(ptyId);
    session.action?.events.close();
  }
}
