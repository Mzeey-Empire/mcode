import { startTimeout } from "@mcode/shared/effect";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeStringDecoder from "node:string_decoder";
import type { ProviderProcessPort, StdioChild, StdioSpawnRequest } from "@mcode/providers";
import { ProviderRecordingEntrySchema, ProviderRecordingHeaderSchema,
  type ProviderRecordingEntry, type ProviderRecordingHeader,
  type RecordedCompletionContext, type RecordedCompletionResult } from "@mcode/contracts/models/provider-recording";
import type { CreateAndSendInput } from "@mcode/contracts/ws/methods";
import type { ProviderUsageInfo } from "@mcode/contracts/providers/usage";
import type { ProviderModelInfo } from "@mcode/contracts/providers/models";
import type { ApprovalRequest, ApprovalRespondResult } from "@mcode/contracts/models/approval";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { remapPaths, ReplayChild } from "./replay-child.js";
import { ReplayNativeIdentities } from "./replay-native-identities.js";

type EntryInput = ProviderRecordingEntry extends infer Entry ? Entry extends ProviderRecordingEntry ? Omit<Entry, "seq" | "t"> : never : never;
type Recording = { header: ProviderRecordingHeader; entries: ProviderRecordingEntry[] };
type ApprovalAction = Extract<ProviderRecordingEntry, { action: "approval" }>;
type McpEntry = Extract<ProviderRecordingEntry, { kind: "mcp" }>;
type SpawnEntry = Extract<ProviderRecordingEntry, { kind: "spawn" }>;

const POWERSHELL_FLAG = /^-(?:command|noprofile|noninteractive|executionpolicy|encodedcommand)$/i;
const POSIX_SHELL_FLAG = /^-[li]*c$/;

function shellProgramFor(flag: string): string {
  if (POWERSHELL_FLAG.test(flag)) return "/powershell.exe";
  return POSIX_SHELL_FLAG.test(flag) ? "/sh" : "";
}

/**
 * Restores a recording's `$ABSOLUTE_PATH_<hash>` placeholders to inert paths under `.fixture-paths`. The recording
 * kept only a hash of an executable's path, so a command that starts with one would read as a hash. That
 * executable gets the shell name its flags show, as the original path's last segment would have, because the
 * transcript labels a command by its program.
 */
export function restoreFixturePaths(text: string, projectRoot: string): string {
  const root = projectRoot.replaceAll("\\", "/") + "/.fixture-paths/";
  return text
    .replace(/^(\s*"?)\$ABSOLUTE_PATH_([a-f0-9]+)(?="?\s+(-[A-Za-z]+)\b)/,
      (_match, lead: string, hash: string, flag: string) => lead + root + hash + shellProgramFor(flag))
    .replace(/\$ABSOLUTE_PATH_([a-f0-9]+)/g, (_match, hash: string) => root + hash);
}

function probeKind(args: readonly string[]): "version" | "auth" | undefined {
  if (args.includes("--version")) return "version";
  if (args.includes("status") && (args.includes("auth") || args.includes("login"))) return "auth";
  return undefined;
}

function codexAuthState(output: string): string {
  if (/^\s*Not logged in\b/m.test(output)) return "signed_out";
  if (/^\s*Logged in\b/m.test(output)) return "signed_in";
  return "unknown";
}

function resultIds(result: CallToolResult): McpEntry["resultIds"] {
  const value = result.structuredContent;
  return { ...(typeof value?.taskId === "string" ? { taskId: value.taskId } : {}),
    ...(typeof value?.threadId === "string" ? { threadId: value.threadId } : {}) };
}

function childLane(entries: ProviderRecordingEntry[], ids: McpEntry["resultIds"]): SpawnEntry | undefined {
  return entries.find((entry): entry is SpawnEntry => entry.kind === "spawn" && entry.purpose === "session"
    && ((ids.threadId !== undefined && entry.thread === ids.threadId) || (ids.taskId !== undefined && entry.taskId === ids.taskId)));
}

/** Loads and validates a complete recording each time it is opened. */
export async function loadProviderRecording(file: string): Promise<Recording> {
  const lines = (await NodeFS.promises.readFile(file, "utf8")).trim().split(/\r?\n/).map((line) => JSON.parse(line) as unknown);
  const header = ProviderRecordingHeaderSchema().parse(lines.shift());
  if (!header.complete) throw new Error("Incomplete provider recording");
  const entries = lines.map((line) => ProviderRecordingEntrySchema().parse(line));
  for (const entry of entries) {
    if (entry.kind === "mcp" && entry.tool === "delegate_task" && entry.resultIds.taskId && !childLane(entries, entry.resultIds)) {
      throw new ReplayLaunchForbidden("missing child lane; complete:false");
    }
  }
  for (let index = 1; index < entries.length; index++) {
    if (entries[index]!.seq <= entries[index - 1]!.seq || entries[index]!.t < entries[index - 1]!.t) {
      throw new Error("Provider recording is out of order");
    }
  }
  return { header, entries };
}

/** Records one root and its auxiliary lanes, retaining local prose while excluding launch credentials. */
export class ProviderRecorder {
  private readonly started = performance.now();
  private readonly entries: ProviderRecordingEntry[] = [];
  private readonly approvalRequests = new Set<string>();
  private activeLanes = 0;
  private activeCompletions = 0;
  private activeMcp = 0;
  private completionOrdinal = 0;
  private invalid = false;
  private file?: string;
  private writes = Promise.resolve();
  private header: ProviderRecordingHeader;

  constructor(private readonly directory: string, revision: string, sdkVersion: string,
    private readonly taskForThread: (threadId: string) => string | undefined = () => undefined) {
    this.header = { v: 1, id: crypto.randomUUID(), appRevision: revision, wallStart: new Date().toISOString(),
      complete: false, rootThread: "", projectRoot: "", providers: [{ id: "claude", cliVersion: "", sdkVersion }],
      ...(process.env.MCODE_FIXTURE_RECORDER === "auth-only-v1" ? { recorder: { profile: "auth-only-v1" as const, scenario: process.env.MCODE_FIXTURE_SCENARIO ?? "" } } : {}) };
  }

  private entry(value: EntryInput): void {
    const entry = { ...value, seq: this.entries.length, t: Math.round((performance.now() - this.started) * 1000) } as ProviderRecordingEntry;
    this.entries.push(entry);
    if (this.file) {
      const file = this.file;
      this.writes = this.writes.then(() => NodeFS.promises.appendFile(file, JSON.stringify(entry) + "\n"));
    }
  }

  /** Captures the exact create-and-send contract before it dispatches any provider work. */
  begin(params: CreateAndSendInput): void {
    if (this.file) {
      if (!this.header.complete) { this.invalid = true; this.save(); }
      throw new Error("Only one recording root is supported in slice 1");
    }
    this.writes = this.writes.then(async () => { await NodeFS.promises.mkdir(this.directory, { recursive: true }); });
    this.file = NodePath.join(this.directory, this.header.id + ".mcrec.jsonl");
    this.entry({ kind: "action", action: "create-and-send", thread: "", params });
    this.save();
  }

  /** Binds the created root after the normal create-and-send handler returns. */
  created(threadId: string): void {
    this.header.rootThread = threadId;
    const action = this.entries.find((entry) => entry.kind === "action");
    if (action?.kind === "action") action.thread = threadId;
    this.save();
  }

  /** Stores only provider-owned usage values, never OAuth credentials. */
  usage(result: ProviderUsageInfo, provider: "claude" | "codex" = "claude"): void { this.entry({ kind: "probe", provider, probe: "usage", result }); }

  /** Captures HTTP tool calls at their start offset without retaining the session bearer. */
  async mcp(threadId: string, tool: string, callId: string, args: Record<string, unknown>, deliver: () => Promise<CallToolResult>): Promise<CallToolResult> {
    const spawn = [...this.entries].reverse().find((entry) => entry.kind === "spawn" && entry.thread === threadId);
    if (!this.file || !spawn || spawn.kind !== "spawn") return deliver();
    const t = Math.round((performance.now() - this.started) * 1000);
    this.activeMcp++;
    this.save();
    try {
      const result = await deliver();
      this.entries.push({ kind: "mcp", lane: spawn.lane, tool, callId, args, resultIds: resultIds(result),
        t, tEnd: Math.round((performance.now() - this.started) * 1000), seq: this.entries.length });
      this.entries.sort((a, b) => a.t - b.t);
      this.entries.forEach((entry, seq) => { entry.seq = seq; });
      return result;
    } catch (error) { this.invalid = true; throw error; }
    finally { this.activeMcp--; this.save(); }
  }

  /** Keeps acknowledged decisions at their input offset, keyed by the native tool identity. */
  async approval(request: ApprovalRequest, params: ApprovalAction["params"], deliver: () => Promise<ApprovalRespondResult>): Promise<ApprovalRespondResult> {
    const t = Math.round((performance.now() - this.started) * 1000);
    const result = await deliver();
    const inFamily = request.threadId === this.header.rootThread || this.entries.some((entry) => entry.kind === "spawn"
      && entry.purpose === "session" && entry.thread === request.threadId);
    if (result.status !== "resolved" || !this.file || !inFamily
      || this.approvalRequests.has(request.requestId)) return result;
    if (!request.toolCallId) { this.invalid = true; this.save(); return result; }
    this.approvalRequests.add(request.requestId);
    // Delivery can emit wire entries before it acknowledges; keep the decision at its original offset.
    this.entries.push({ kind: "action", action: "approval", thread: request.threadId,
      toolCallId: request.toolCallId, params, t, seq: this.entries.length });
    this.entries.sort((a, b) => a.t - b.t);
    this.entries.forEach((entry, seq) => { entry.seq = seq; });
    this.save();
    return result;
  }

  /** Captures resolved auxiliary results, ordered by invocation rather than completion time. */
  async complete(context: RecordedCompletionContext, live: () => Promise<RecordedCompletionResult>): Promise<RecordedCompletionResult> {
    const ordinal = this.completionOrdinal++;
    this.activeCompletions++;
    this.save();
    try {
      const result = await live();
      this.entry({ kind: "completion", ordinal, context, result });
      return result;
    } catch (error) {
      this.invalid = true;
      throw error;
    } finally {
      this.activeCompletions--;
      this.save();
    }
  }

  /** Retains discovery separately because catalog connections can predate the root session. */
  models(result: ProviderModelInfo[]): void {
    this.entry({ kind: "probe", provider: "codex", probe: "models", result });
  }

  private save(): void {
    if (!this.file) return;
    const rootLaunched = this.entries.some((entry) => entry.kind === "spawn" && entry.purpose === "session" && entry.thread === this.header.rootThread);
    const delegates = this.entries.filter((entry): entry is McpEntry => entry.kind === "mcp" && entry.tool === "delegate_task" && !!entry.resultIds.taskId);
    const sessions = this.entries.filter((entry): entry is SpawnEntry => entry.kind === "spawn" && entry.purpose === "session");
    const familyComplete = delegates.every((entry) => childLane(this.entries, entry.resultIds))
      && sessions.every((spawn) => spawn.thread === this.header.rootThread || delegates.some((entry) =>
        entry.resultIds.threadId === spawn.thread || (spawn.taskId && entry.resultIds.taskId === spawn.taskId)));
    this.header.complete = !this.invalid && this.activeLanes === 0 && this.activeCompletions === 0
      && this.activeMcp === 0 && rootLaunched && familyComplete;
    const file = this.file;
    const data = [this.header, ...this.entries].map((entry) => JSON.stringify(entry)).join("\n") + "\n";
    this.writes = this.writes.then(() => NodeFS.promises.writeFile(file, data));
  }

  /** Drains the recording before the server closes its process. */
  async flush(): Promise<void> { await this.writes; }

  /** Tees all three pipes without replacing the live child seen by the SDK. */
  wrap(live: ProviderProcessPort): ProviderProcessPort {
    return { ...live,
      spawnStdio: (request) => {
        if (request.provider !== "claude" && request.provider !== "codex") {
          this.invalid = true;
          this.save();
          return live.spawnStdio(request);
        }
        const lane = crypto.randomUUID();
        if (request.purpose === "session") {
          if (!this.header.projectRoot) this.header.projectRoot = request.cwd ?? "";
        }
        if (!this.header.providers.some((provider) => provider.id === request.provider)) {
          this.header.providers.push({ id: request.provider, cliVersion: "", sdkVersion: "" });
        }
        this.entry({ kind: "spawn", lane, provider: request.provider, purpose: request.purpose,
          thread: request.threadId, taskId: request.threadId ? this.taskForThread(request.threadId) : undefined,
          argvShape: request.args.filter((arg) => /^--[a-z-]+$/.test(arg)) });
        this.activeLanes++;
        this.save();
        const child = live.spawnStdio(request);
        let pending = "";
        const write = child.stdin.write.bind(child.stdin);
        child.stdin.write = ((chunk: unknown, ...args: unknown[]) => {
          pending += String(chunk);
          let newline: number;
          while ((newline = pending.indexOf("\n")) !== -1) {
            const line = pending.slice(0, newline).replace(/\r$/, "");
            pending = pending.slice(newline + 1);
            if (line) this.entry({ kind: "in", lane, line });
          }
          return Reflect.apply(write, child.stdin, [chunk, ...args]);
        }) as typeof child.stdin.write;
        const decoder = new NodeStringDecoder.StringDecoder("utf8");
        let stdoutPending = "";
        // The SDK consumes stdout with an async iterator. A second flowing reader steals its buffered messages.
        const stdout = new NodeStream.Transform({ transform: (chunk, _encoding, done) => {
          stdoutPending += decoder.write(chunk);
          let newline: number;
          while ((newline = stdoutPending.indexOf("\n")) !== -1) {
            const line = stdoutPending.slice(0, newline).replace(/\r$/, "");
            stdoutPending = stdoutPending.slice(newline + 1);
            if (line) this.entry({ kind: "out", lane, line });
          }
          done(null, chunk);
        }, flush: (done) => {
          stdoutPending += decoder.end();
          if (stdoutPending) this.invalid = true;
          done();
        } });
        child.stdout.pipe(stdout);
        child.stderr.on("data", (chunk) => this.entry({ kind: "err", lane, chunk: String(chunk) }));
        child.once("close", (code, signal) => {
          const drained = () => {
            if (pending) this.invalid = true;
            this.entry({ kind: "exit", lane, code, signal });
            this.activeLanes--;
            this.save();
          };
          // A slow SDK reader can leave the tee draining after the process pipes close.
          if (stdout.writableFinished) drained();
          else stdout.once("finish", drained);
        });
        // The native child owns its pipe handles and uses them to finish process close.
        // Expose the tee to the adapter without replacing the child's stdout handle.
        return {
          stdin: child.stdin, stdout, stderr: child.stderr,
          get pid() { return child.pid; },
          get killed() { return child.killed; },
          get exitCode() { return child.exitCode; },
          get signalCode() { return child.signalCode; },
          kill: child.kill.bind(child),
          on: child.on.bind(child),
          once: child.once.bind(child),
          off: child.off.bind(child),
        };
      },
      run: async (request) => {
        const result = await live.run(request);
        const provider = /codex/i.test(request.command + request.args.join(" ")) ? "codex" : "claude";
        if (request.args.includes("--version")) {
          const metadata = this.header.providers.find((item) => item.id === provider);
          if (metadata) metadata.cliVersion = result.stdout.trim();
          this.entry({ kind: "probe", provider, probe: "version", result });
        }
        if (provider === "codex" && request.args.includes("login") && request.args.includes("status")) {
          const output = result.stdout + "\n" + result.stderr;
          const state = codexAuthState(output);
          this.entry({ kind: "probe", provider, probe: "auth", result: { state } });
        }
        if (provider === "claude" && request.args.includes("auth") && request.args.includes("status")) {
          const auth = JSON.parse(result.stdout) as { loggedIn: boolean; authMethod?: string };
          this.entry({ kind: "probe", provider: "claude", probe: "auth", result: { loggedIn: auth.loggedIn, method: auth.authMethod } });
        }
        return result;
      },
    };
  }
}

/** A replay launch which has no recorded lane or probe. There is deliberately no live fallback. */
export class ReplayLaunchForbidden extends Error {
  constructor(detail: string) { super(`unrecorded launch: ${detail}`); this.name = "ReplayLaunchForbidden"; }
}

/** Binds session lanes by thread and task identity, and auxiliary lanes by purpose and ordinal. */
export class RecordedProcessPort implements ProviderProcessPort {
  private readonly children = new Set<ReplayChild>();
  private readonly ordinals = new Map<string, number>();
  private readonly consumedCompletions = new Set<number>();
  private rootThread?: string;
  private readonly sessions = new Map<string, { child: ReplayChild; started: number; offset: number }>();
  private readonly approvalActions = new Set<number>();
  private answerApproval?: (params: ApprovalAction["params"]) => Promise<ApprovalRespondResult>;
  private readonly identities = new Map<string, string>();
  private readonly usedLanes = new Set<string>();
  private readonly pendingChildren = new Map<string, { child: ReplayChild; started: number }>();
  // Only replayed calls whose recorded result carries a task or thread id can teach the identity map how to
  // bind a pending child. A long thread_wait cannot, so waiting on it would hang an unrecorded child until timeout.
  private pendingIdentityCalls = 0;
  private readonly mcpCalls = new Set<Promise<void>>();
  private fenced = false;
  private readonly nativeIdentities: ReplayNativeIdentities;
  constructor(private readonly recording: Recording, private readonly projectRoot: string,
    private readonly taskForThread: (threadId: string) => string | undefined = () => undefined,
    private readonly pacing?: import("./replay-pacing.js").ReplayPacing) {
    // Replaying broader thread control could mutate a thread outside this recording.
    const family = new Set([recording.header.rootThread, ...recording.entries.flatMap((entry) => entry.kind === "spawn" && entry.thread ? [entry.thread] : [])]);
    if (recording.entries.some((entry) => entry.kind === "mcp" && (!["thread_target_list", "delegate_task", "thread_wait"].includes(entry.tool)
      || (entry.tool === "thread_wait" && (!Array.isArray(entry.args.threadIds) || !entry.args.threadIds.length
        || entry.args.threadIds.some((threadId) => typeof threadId !== "string" || !family.has(threadId))))))) {
      throw new Error("Replay divergence: MCP tool is outside the recorded family allowlist");
    }
    this.nativeIdentities = new ReplayNativeIdentities(recording.entries, this.identities);
  }

  /** Every real thread bound to this recording, including delegated children. */
  threadIds(): string[] {
    return [...new Set([...(this.rootThread ? [this.rootThread] : []), ...this.sessions.keys(), ...this.pendingChildren.keys()])];
  }

  /** Whether any lane of this recording stopped because the provider's input no longer matched it. */
  diverged(): boolean {
    return [...this.children].some((child) => child.diverged);
  }

  /** Cancel pending output before the driver tears down and deletes this family. */
  fence(): void {
    this.fenced = true;
    this.pacing?.fence();
    for (const child of this.children) child.kill("SIGTERM");
  }

  /** Await server-side mutations before discovering and deleting the complete delegated family. */
  async drainMcp(): Promise<void> { await Promise.allSettled(this.mcpCalls); }

  /** Adapter acknowledgement includes canonical writes, including lines that mapped to no events. */
  acknowledgeOutput(threadId: string, drain?: () => Promise<void>): Promise<void> | undefined {
    const child = this.sessions.get(threadId)?.child;
    if (!child?.requiresAcknowledgement()) return;
    if (drain) return drain().then(() => child.acknowledgeOutput());
    child.acknowledgeOutput();
  }

  /** Binds the fresh root id without changing the recorded utility request identities. */
  bindRootThread(threadId: string): void {
    this.rootThread ??= threadId;
    this.identities.set(this.recording.header.rootThread, this.rootThread);
  }

  /** Uses the live approval RPC handler after the real service publishes its card. */
  approvalDriver(answer: (params: ApprovalAction["params"]) => Promise<ApprovalRespondResult>): void { this.answerApproval = answer; }

  /** Schedules a recorded decision on the lane's wall clock, waiting for its real card if late. */
  approvalRequested(request: ApprovalRequest): void {
    const session = this.sessions.get(request.threadId);
    if (!session) return;
    const recordedThread = [...this.identities].find(([, runtime]) => runtime === request.threadId)?.[0];
    const action = this.recording.entries.find((entry): entry is ApprovalAction => entry.kind === "action"
      && entry.action === "approval" && entry.thread === recordedThread
      && this.nativeIdentities.outputId(entry.toolCallId) === request.toolCallId && !this.approvalActions.has(entry.seq));
    const fail = () => session.child.fail("Replay approval could not be matched or delivered");
    if (!action || !this.answerApproval) { fail(); return; }
    this.approvalActions.add(action.seq);
    const answer = this.answerApproval;
    const params = remapPaths(action.params, this.recording.header.projectRoot, this.projectRoot) as ApprovalAction["params"];
    let timer: (() => void) | undefined;
    let delivered = false;
    const schedule = () => {
      timer?.();
      if (delivered || this.pacing?.fenced) return;
      const delay = this.pacing?.delay(action.t, true) ?? Math.max(0, (action.t - session.offset) / 1000 - (performance.now() - session.started));
      if (!Number.isFinite(delay)) return;
      timer = startTimeout(delay, () => {
        if (this.pacing?.fenced) return;
        delivered = true;
        cancel();
        void answer({ ...params, requestId: request.requestId }).then((result) => {
          if (result.status !== "resolved") fail();
        }, fail);
      });
    };
    const unsubscribe = this.pacing?.subscribe(schedule);
    const cancel = () => { timer?.(); unsubscribe?.(); session.child.removeListener("exit", cancel); };
    session.child.once("exit", cancel);
    schedule();
  }

  /** Returns the next recorded answer for this purpose and thread, with no provider fallback. */
  complete(context: RecordedCompletionContext): RecordedCompletionResult {
    if (context.threadId && !this.rootThread) this.bindRootThread(context.threadId);
    const recordedThread = [...this.identities].find(([, runtime]) => runtime === context.threadId)?.[0] ?? context.threadId;
    const entry = this.recording.entries
      .filter((candidate) => candidate.kind === "completion")
      .sort((a, b) => a.ordinal - b.ordinal)
      .find((candidate) => !this.consumedCompletions.has(candidate.ordinal)
        && candidate.context.purpose === context.purpose && candidate.context.threadId === recordedThread);
    if (!entry) throw new ReplayLaunchForbidden(`utility ${context.purpose}`);
    this.consumedCompletions.add(entry.ordinal);
    return entry.result;
  }

  /** Returns a fake child or throws before any host process-start operation can be reached. */
  spawnStdio(request: StdioSpawnRequest): StdioChild {
    if (this.fenced) throw new ReplayLaunchForbidden("fenced generation");
    if (!["claude", "codex"].includes(request.provider)) throw new ReplayLaunchForbidden("unsupported provider");
    if (request.purpose === "session" && request.threadId) {
      this.bindRootThread(request.threadId);
      if (request.threadId !== this.rootThread) {
        const child = new ReplayChild(undefined, 0, this.recording.header.projectRoot, this.projectRoot, request.signal,
          (entry) => this.replayMcp(entry, request), this.identities, request.provider, this.nativeIdentities, this.pacing);
        this.children.add(child);
        this.pendingChildren.set(request.threadId, { child, started: performance.now() });
        child.once("exit", () => this.pendingChildren.delete(request.threadId!));
        this.bindChildren();
        return child;
      }
    }
    const lanes = this.recording.entries.filter((entry): entry is SpawnEntry => entry.kind === "spawn" && entry.provider === request.provider && entry.purpose === request.purpose
      && (request.purpose !== "session" || !entry.thread || entry.thread === this.recording.header.rootThread));
    const key = request.provider + ":" + request.purpose;
    const ordinal = this.ordinals.get(key) ?? 0;
    const spawn = request.purpose === "models" ? lanes[0] : lanes[ordinal];
    if (!spawn) throw new ReplayLaunchForbidden(request.purpose);
    this.ordinals.set(key, ordinal + 1);
    return this.spawnLane(request, spawn);
  }

  private spawnLane(request: StdioSpawnRequest, spawn: SpawnEntry): StdioChild {
    const child = new ReplayChild(this.laneEntries(spawn, request), spawn.t, this.recording.header.projectRoot, this.projectRoot, request.signal,
      (entry) => this.replayMcp(entry, request), this.identities, request.provider, this.nativeIdentities, request.purpose === "session" ? this.pacing : undefined);
    this.children.add(child);
    this.usedLanes.add(spawn.lane);
    if (request.purpose === "session" && request.threadId) this.sessions.set(request.threadId, { child, started: performance.now(), offset: spawn.t });
    return child;
  }

  private laneEntries(spawn: SpawnEntry, request?: StdioSpawnRequest): ProviderRecordingEntry[] {
    const entries = this.recording.entries.filter((entry) => "lane" in entry && entry.lane === spawn.lane && entry.kind !== "spawn");
    const endpoint = request && JSON.stringify(entries).includes("$MCODE_MCP_URL") ? this.mcpEndpoint(request) : undefined;
    const restore = (value: unknown): unknown => {
      if (typeof value === "string") {
        if (/^\s*[[{]/.test(value)) {
          try { return JSON.stringify(restore(JSON.parse(value))); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
        }
        if (endpoint) value = (value as string).split("$MCODE_MCP_URL").join(endpoint.url);
        // Non-project absolute paths are inert fixture locations, never another checkout.
        return restoreFixturePaths(value as string, this.projectRoot);
      }
      if (Array.isArray(value)) return value.map(restore);
      if (!value || typeof value !== "object") return value;
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, restore(item)]));
    };
    return restore(entries) as ProviderRecordingEntry[];
  }

  private bindChildren(): void {
    for (const [threadId, { child, started }] of this.pendingChildren) {
      const taskId = this.taskForThread(threadId);
      const recordedTask = [...this.identities].find(([, runtime]) => runtime === taskId)?.[0];
      const spawn = this.recording.entries.find((entry): entry is SpawnEntry => entry.kind === "spawn"
        && entry.purpose === "session" && !this.usedLanes.has(entry.lane)
        && ((recordedTask !== undefined && entry.taskId === recordedTask) || this.identities.get(entry.thread ?? "") === threadId));
      if (!spawn) {
        if (this.pendingIdentityCalls === 0) { child.fail("unrecorded launch: child lane"); this.pendingChildren.delete(threadId); }
        continue;
      }
      this.identities.set(spawn.thread!, threadId);
      this.usedLanes.add(spawn.lane);
      this.pendingChildren.delete(threadId);
      // ReplayChild starts its clock at construction, even when its lane is bound later.
      this.sessions.set(threadId, { child, started, offset: spawn.t });
      child.bind(this.laneEntries(spawn), spawn.t);
    }
  }

  private replayMcp(entry: McpEntry, request: StdioSpawnRequest): Promise<void> {
    const call = this.deliverMcp(entry, request);
    this.mcpCalls.add(call);
    void call.finally(() => this.mcpCalls.delete(call)).catch(() => {});
    return call;
  }

  private async deliverMcp(entry: McpEntry, request: StdioSpawnRequest): Promise<void> {
    const teachesIdentity = !!(entry.resultIds.taskId || entry.resultIds.threadId);
    if (teachesIdentity) this.pendingIdentityCalls++;
    try {
      const endpoint = this.mcpEndpoint(request);
      let args: unknown = remapPaths(entry.args, this.recording.header.projectRoot, this.projectRoot);
      for (const [recorded, runtime] of this.identities) args = remapPaths(args, recorded, runtime);
      // A cancelled HTTP response does not cancel its server mutation. Drain it before family deletion.
      const response = await fetch(endpoint.url, { method: "POST",
        headers: { ...endpoint.headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: entry.callId, method: "tools/call", params: { name: entry.tool, arguments: args } }) });
      if (!response.ok) throw new ReplayLaunchForbidden("MCP HTTP response");
      const body = await response.json() as { result?: CallToolResult; error?: unknown };
      if (body.error || !body.result) throw new ReplayLaunchForbidden("MCP result");
      if (!this.fenced) this.bindMcpResult(entry.resultIds, body.result);
    } finally {
      if (teachesIdentity) this.pendingIdentityCalls--;
      if (!this.fenced) this.bindChildren();
    }
  }

  private mcpEndpoint(request: StdioSpawnRequest): { url: string; headers: Record<string, string> } {
    if (request.provider === "codex") {
      const overrides = request.args.flatMap((arg, index) => arg === "-c" ? [request.args[index + 1] ?? ""] : []);
      const read = (field: string): string | undefined => {
        const prefix = `mcp_servers.mcode.${field}=`;
        const value = [...overrides].reverse().find((override) => override.startsWith(prefix));
        return value ? JSON.parse(value.slice(prefix.length)) : undefined;
      };
      const url = read("url");
      const tokenEnv = read("bearer_token_env_var");
      const token = tokenEnv ? request.env?.[tokenEnv] : undefined;
      if (!url || !token) throw new ReplayLaunchForbidden("Mcode MCP endpoint");
      return { url, headers: { Authorization: `Bearer ${token}` } };
    }
    const index = request.args.indexOf("--mcp-config");
    if (index < 0) throw new ReplayLaunchForbidden("MCP configuration");
    const config = JSON.parse(request.args[index + 1]!) as { mcpServers: Record<string, { url: string; headers: Record<string, string> }> };
    const endpoint = config.mcpServers.mcode;
    if (!endpoint) throw new ReplayLaunchForbidden("Mcode MCP endpoint");
    return endpoint;
  }

  private bindMcpResult(recordedIds: McpEntry["resultIds"], result: CallToolResult): void {
    const runtimeIds = resultIds(result);
    for (const key of ["taskId", "threadId"] as const) {
      const recorded = recordedIds[key];
      if (!recorded) continue;
      const runtime = runtimeIds[key];
      if (!runtime) throw new ReplayLaunchForbidden("MCP result identity");
      this.identities.set(recorded, runtime);
    }
  }

  /** Answers recorded version and reduced authentication probes without starting a worker. */
  run: ProviderProcessPort["run"] = async (request) => {
    const command = request.command + " " + request.args.join(" ");
    const provider = /codex/i.test(command) ? "codex" : /claude/i.test(command) ? "claude" : undefined;
    const kind = probeKind(request.args);
    const probe = this.recording.entries.find((entry): entry is Extract<ProviderRecordingEntry, { kind: "probe" }> => entry.kind === "probe" && entry.provider === provider && entry.probe === kind);
    const result = probe ? probe.result : this.recordedCodexVersion(provider, kind);
    if (result === undefined) throw new ReplayLaunchForbidden("probe");
    if (kind === "auth" && provider === "claude") {
      const auth = result as { loggedIn: boolean; method?: string };
      return { stdout: JSON.stringify({ loggedIn: auth.loggedIn, authMethod: auth.method }), stderr: "" };
    }
    if (kind === "auth" && provider === "codex") {
      const auth = result as { state: string };
      const output: Record<string, string> = { signed_in: "Logged in", signed_out: "Not logged in", unknown: "" };
      return { stdout: output[auth.state] ?? "", stderr: "" };
    }
    return result as { stdout: string; stderr: string };
  };

  private recordedCodexVersion(provider: string | undefined, kind: string | undefined): { stdout: string; stderr: string } | undefined {
    if (provider !== "codex" || kind !== "version") return undefined;
    // Session initialization records the CLI version even when a standalone probe was not tapped.
    for (const spawn of this.recording.entries) {
      if (spawn.kind !== "spawn" || spawn.provider !== "codex") continue;
      const version = this.laneCodexVersion(this.laneEntries(spawn));
      if (version) return { stdout: `codex-cli ${version}`, stderr: "" };
    }
    return undefined;
  }

  private laneCodexVersion(lane: ProviderRecordingEntry[]): string | undefined {
    const initialize = lane.find((entry) => entry.kind === "in" && JSON.parse(entry.line).method === "initialize");
    if (initialize?.kind !== "in") return undefined;
    const id: unknown = JSON.parse(initialize.line).id;
    const response = lane.find((entry) => entry.kind === "out" && JSON.parse(entry.line).id === id);
    if (response?.kind !== "out") return undefined;
    const agent: unknown = JSON.parse(response.line).result?.userAgent;
    return typeof agent === "string" ? /^[^/]+\/(\d+\.\d+\.\d+)(?:\s|$)/.exec(agent)?.[1] : undefined;
  }

  /** Serves the recorded model picker repeatedly, without opening the catalog app-server. */
  models(): ProviderModelInfo[] {
    const probe = this.recording.entries.find((entry) => entry.kind === "probe" && entry.provider === "codex" && entry.probe === "models");
    return probe?.kind === "probe" ? probe.result as ProviderModelInfo[] : [];
  }

  /** Interactive provider processes have no seam in slice one. */
  open: ProviderProcessPort["open"] = () => { throw new ReplayLaunchForbidden("interactive process"); };
  /** Fake children never have a PID to attach. */
  attach(): void { throw new ReplayLaunchForbidden("process attachment"); }
  /** Fake children never have a process tree to terminate. */
  async terminateTree(): Promise<void> { throw new ReplayLaunchForbidden("process termination"); }
}
