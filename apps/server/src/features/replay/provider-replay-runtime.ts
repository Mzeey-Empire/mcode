import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { warmCodexProviderVersion, type ProviderProcessPort } from "@mcode/providers";
import type { CreateAndSendInput } from "@mcode/contracts/ws/methods";
import type { ProviderUsageInfo } from "@mcode/contracts/providers/usage";
import type { ProviderModelInfo } from "@mcode/contracts/providers/models";
import type { ApprovalRequest, ApprovalRespondResult } from "@mcode/contracts/models/approval";
import { logger } from "@mcode/shared";
import type { RecordedCompletionContext, RecordedCompletionResult } from "@mcode/contracts/models/provider-recording";
import type { ThreadStartupService } from "../thread-startup/thread-startup-service.js";
import { ProviderRecorder, RecordedProcessPort, ReplayLaunchForbidden, loadProviderRecording } from "./provider-recording.js";
import type { ReplayPacing } from "./replay-pacing.js";
import type { ReplayGeneration } from "@mcode/contracts/models/replay";
import { bindProviderReplayGeneration, retireProviderReplayGeneration } from "./provider-replay-generations.js";

/** Development process mode, selected before provider composition. */
export const providerReplayMode = process.env.NODE_ENV === "development" ? process.env.MCODE_PROVIDER_REPLAY_MODE : undefined;
const replayRoot = NodePath.join(process.env.MCODE_WORKTREE_IDENTITY ?? process.cwd(), ".dev", "replays");
const committedRecordings = NodePath.resolve(replayRoot, "../../fixtures/provider-recordings");

async function recordingFiles(): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const directory of [NodePath.join(replayRoot, "recordings"), committedRecordings]) {
    let names: string[];
    try { names = await NodeFS.promises.readdir(directory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
    for (const name of names.filter((name) => name.endsWith(".mcrec.jsonl"))) files.set(name, NodePath.join(directory, name));
  }
  return files;
}
let recorder: ProviderRecorder | undefined;
let playback: RecordedProcessPort | undefined;
let selected: Awaited<ReturnType<typeof loadProviderRecording>> | undefined;
const replayThreads = new Set<string>();
const threadPlaybacks = new Map<string, RecordedProcessPort>();
const playbackGenerations = new WeakMap<RecordedProcessPort, ReplayGeneration>();
let startups: Pick<ThreadStartupService, "findByThreadId"> | undefined;
const taskForThread = (threadId: string) => startups?.findByThreadId(threadId)?.startupId;

/** Resolves delegated launches through the authoritative startup binding. */
export function bindProviderReplayStartups(service: Pick<ThreadStartupService, "findByThreadId">): void { startups = service; }

/** Re-reads the local recording catalogue, so recording files can be added without restarting. */
export async function listProviderRecordings(): Promise<{ id: string; rootThread: string; title: string; durationMs: number }[]> {
  await NodeFS.promises.mkdir(NodePath.join(replayRoot, "recordings"), { recursive: true });
  const files = await recordingFiles();
  const recordings = await Promise.all([...files].map(async ([name, file]) => {
      let recording: Awaited<ReturnType<typeof loadProviderRecording>>;
      try { recording = await loadProviderRecording(file); }
      catch (error) {
        logger.warn("Skipping unplayable provider recording", { file: name, reason: error instanceof Error ? error.message : "Invalid recording" });
        return undefined;
      }
      const { header, entries } = recording;
      const sessions = new Set(entries.flatMap((entry) => entry.kind === "spawn" && entry.purpose === "session" ? [entry.lane] : []));
      const action = entries.find((entry) => entry.kind === "action" && entry.action === "create-and-send");
      const durationMs = Math.max(0, ...entries.filter((entry) => "lane" in entry && sessions.has(entry.lane) && ["out", "mcp", "err"].includes(entry.kind))
        .map((entry) => ((entry.kind === "mcp" ? entry.tEnd : entry.t) - (action?.t ?? 0)) / 1000));
      return { id: header.id, rootThread: header.rootThread, complete: header.complete,
        title: `${action?.action === "create-and-send" ? action.params.provider : "Recording"}: ${String(action?.action === "create-and-send" ? action.params.content : header.id).split("\n")[0]!.slice(0, 96)}`, durationMs };
    }));
  return recordings.filter((recording): recording is NonNullable<typeof recording> => recording !== undefined);
}

/** Opens a complete recording and starts its lane ordinals afresh for create-and-send. */
export async function selectProviderRecording(id: string, pacing?: ReplayPacing, generation?: ReplayGeneration): Promise<CreateAndSendInput> {
  if (providerReplayMode !== "replay") throw new Error("Provider playback requires --replay");
  if (!/^[a-zA-Z0-9-]+$/.test(id)) throw new Error("Invalid recording id");
  const file = (await recordingFiles()).get(id + ".mcrec.jsonl");
  if (!file) throw new Error("Provider recording not found");
  selected = await loadProviderRecording(file);
  playback = new RecordedProcessPort(selected, NodePath.join(replayRoot, "project"), taskForThread, pacing);
  if (generation) playbackGenerations.set(playback, generation);
  // Selection also clears a prior Codex recording's version when this recording has none.
  await warmCodexProviderVersion("codex", playback.run);
  const action = selected.entries.find((entry) => entry.kind === "action");
  if (!action || action.kind !== "action" || action.action !== "create-and-send") throw new Error("Recording has no create-and-send action");
  pacing?.origin(action.t);
  // Adding a startup id would move a legacy direct send into the asynchronous startup flow.
  return { ...action.params, startupId: action.params.startupId ? crypto.randomUUID() : undefined };
}

/** The selected process authority is captured by the driver before starting another generation. */
export function selectedProviderPlayback(): RecordedProcessPort {
  return currentPlayback();
}

function currentPlayback(threadId?: string): RecordedProcessPort {
  const bound = threadId ? threadPlaybacks.get(threadId) : undefined;
  if (bound) return bound;
  if (!playback) throw new ReplayLaunchForbidden("no recording selected");
  return playback;
}

/** Prepares the stub and startup probes before providers can be resolved. */
export async function initializeProviderReplay(): Promise<void> {
  if (providerReplayMode !== "replay") return;
  const file = replayClaudeExecutable();
  await NodeFS.promises.mkdir(NodePath.dirname(file), { recursive: true });
  await NodeFS.promises.writeFile(file, 'throw new Error("Replay executable must never run");\n');
  const first = (await listProviderRecordings())[0];
  if (first) await selectProviderRecording(first.id);
}

/** Completes asynchronous recording writes before server exit. */
export async function flushProviderRecording(): Promise<void> { await recorder?.flush(); }

/** Keeps model discovery idempotent in replay without opening a real catalog connection. */
export async function providerRecordedCodexModels(live: () => Promise<ProviderModelInfo[]>): Promise<ProviderModelInfo[]> {
  if (providerReplayMode === "replay") return currentPlayback().models();
  const models = await live();
  recorder?.models(models);
  return models;
}

/** Substitutes the complete process authority in replay mode, including buffered and interactive probes. */
export function providerRecordingProcesses(live: ProviderProcessPort): ProviderProcessPort {
  if (providerReplayMode === "record") {
    recorder ??= new ProviderRecorder(NodePath.join(replayRoot, "recordings"), process.env.MCODE_REPLAY_REVISION ?? "unknown", process.env.MCODE_REPLAY_SDK_VERSION ?? "unknown", taskForThread);
    return recorder.wrap(live);
  }
  if (providerReplayMode !== "replay") return live;
  return {
    spawnStdio: (request) => {
      const port = currentPlayback(request.threadId);
      const child = port.spawnStdio(request);
      if (request.purpose === "session" && request.threadId) {
        threadPlaybacks.set(request.threadId, port);
        replayThreads.add(request.threadId);
        const tag = playbackGenerations.get(port);
        if (tag) bindProviderReplayGeneration(request.threadId, tag);
      }
      return child;
    },
    run: (request) => currentPlayback().run(request),
    open: () => { throw new ReplayLaunchForbidden("interactive process"); },
    attach: () => { throw new ReplayLaunchForbidden("process attachment"); },
    terminateTree: async () => { throw new ReplayLaunchForbidden("process termination"); },
    acknowledgeOutput: (threadId, drain) => threadPlaybacks.get(threadId)?.acknowledgeOutput(threadId, drain),
  };
}

/** Captures the one supported client action at the same handler used by live clients. */
export function beginProviderRecording(params: CreateAndSendInput): void { recorder?.begin(params); }
/** Records real HTTP MCP work without copying transport credentials into the recording. */
export function recordProviderMcp(threadId: string, tool: string, callId: string, args: Record<string, unknown>, deliver: Parameters<ProviderRecorder["mcp"]>[4]): ReturnType<ProviderRecorder["mcp"]> {
  return recorder ? recorder.mcp(threadId, tool, callId, args, deliver) : deliver();
}
/** Records decisions at the same RPC boundary used by the replay driver. */
export function recordProviderApproval(params: Parameters<ProviderRecorder["approval"]>[1], pending: () => ApprovalRequest[], deliver: () => Promise<ApprovalRespondResult>): Promise<ApprovalRespondResult> {
  if (!recorder) return deliver();
  const request = pending().find((item) => item.requestId === params.requestId);
  return request ? recorder.approval(request, params, deliver) : deliver();
}
/** Attaches this selection's real approval RPC handler before create-and-send launches its lane. */
export function providerApprovalDriver(answer: Parameters<RecordedProcessPort["approvalDriver"]>[0]): void { playback?.approvalDriver(answer); }
/** Observes the real card publication, preserving the normal approval service and UI path. */
export function providerApprovalRequested(request: ApprovalRequest): void { threadPlaybacks.get(request.threadId)?.approvalRequested(request); }
/** Binds the normal handler's result and protects replay threads from additional user turns. */
export function providerThreadCreated(id: string, coordinatorThreadId?: string): void {
  if (!coordinatorThreadId) recorder?.created(id);
  if (providerReplayMode === "replay") {
    replayThreads.add(id);
    const port = currentPlayback(coordinatorThreadId ?? id);
    if (!coordinatorThreadId) port.bindRootThread(id);
    threadPlaybacks.set(id, port);
    const tag = playbackGenerations.get(port);
    if (tag) bindProviderReplayGeneration(id, tag);
  }
}

/** Forget deleted families so repeated loops retain only the current recording's process port. */
export function retireProviderReplayThreads(ids: string[]): { owners: number; threadPlaybacks: number; replayThreads: number } {
  for (const id of ids) {
    if (threadPlaybacks.get(id) === playback) { playback = undefined; selected = undefined; }
    threadPlaybacks.delete(id);
    replayThreads.delete(id);
  }
  return { owners: retireProviderReplayGeneration(ids), threadPlaybacks: threadPlaybacks.size, replayThreads: replayThreads.size };
}

/** Replays utility results before settings, availability checks or provider resolution can launch work. */
export async function providerRecordedCompletion(context: RecordedCompletionContext, live: () => Promise<RecordedCompletionResult>): Promise<RecordedCompletionResult> {
  // Fixture recording spends tokens only on the scripted scenario, never generated titles or recaps.
  if (process.env.MCODE_FIXTURE_RECORDER === "auth-only-v1") throw new Error("Auxiliary completions are disabled while authoring fixtures");
  if (providerReplayMode === "replay") {
    const port = currentPlayback(context.threadId);
    const result = port.complete(context);
    if (context.threadId) threadPlaybacks.set(context.threadId, port);
    return result;
  }
  return recorder ? recorder.complete(context, live) : live();
}
/** Rejects client edits to a replay family before the adapter receives divergent input. */
export function assertProviderReplayMutable(id: string): void {
  if (replayThreads.has(id)) throw new Error("Replay threads cannot be edited");
}

/** Replaces credential-backed usage requests with their recorded response. */
export async function providerRecordedUsage(live: () => Promise<ProviderUsageInfo>, provider: "claude" | "codex" = "claude"): Promise<ProviderUsageInfo> {
  if (providerReplayMode === "replay") {
    currentPlayback();
    const probe = selected!.entries.find((entry) => entry.kind === "probe" && entry.provider === provider && entry.probe === "usage");
    if (!probe || probe.kind !== "probe") throw new ReplayLaunchForbidden("usage probe");
    return probe.result as ProviderUsageInfo;
  }
  const result = await live();
  recorder?.usage(result, provider);
  return result;
}

/** Points executable validation at an inert local file. The replay port never executes it. */
export function replayClaudeExecutable(): string {
  return NodePath.join(replayRoot, "bin", "claude-replay.js");
}
