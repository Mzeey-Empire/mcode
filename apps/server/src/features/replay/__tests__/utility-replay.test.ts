import "reflect-metadata";
import * as NodeFSPromises from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeEvents from "node:events";
import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import { afterEach, expect, it, vi } from "vitest";
import { ProviderRecorder } from "../provider-recording.js";

let directory: string | undefined;

async function playbackFixture() {
  directory = await NodeFSPromises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "playback-routing-"));
  const recordings = NodePath.join(directory, ".dev", "replays", "recordings");
  await NodeFSPromises.mkdir(recordings, { recursive: true });
  const header = { v: 1, id: "routing", appRevision: "test", wallStart: "2026-12-16T00:00:00Z", complete: true,
    rootThread: "live-thread", projectRoot: "/recorded", providers: [{ id: "claude", cliVersion: "test", sdkVersion: "test" }] };
  const entries = [
    { kind: "action", action: "create-and-send", thread: "live-thread", params: { workspaceId: "workspace", provider: "claude", model: "haiku", content: "Synthetic prompt" } },
    { kind: "completion", ordinal: 0, context: { purpose: "title", threadId: "live-thread" }, result: { text: "First title", provider: "codex", model: "gpt-5" } },
    { kind: "completion", ordinal: 1, context: { purpose: "title", threadId: "live-thread" }, result: { text: "Second title", provider: "claude", model: "haiku" } },
    { kind: "spawn", lane: "root", provider: "claude", purpose: "session", thread: "live-thread", argvShape: [] },
    { kind: "out", lane: "root", line: '{"type":"text","text":"Synthetic output"}' },
    { kind: "exit", lane: "root", code: 0, signal: null },
  ];
  await NodeFSPromises.writeFile(NodePath.join(recordings, header.id + ".mcrec.jsonl"),
    [header, ...entries.map((entry, seq) => ({ ...entry, seq, t: 0 }))].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("MCODE_PROVIDER_REPLAY_MODE", "replay");
  vi.stubEnv("MCODE_WORKTREE_IDENTITY", directory);
  vi.resetModules();
  return { runtime: await import("../provider-replay-runtime.js"),
    routeMessage: async (...args: Parameters<typeof import("../../../application/transport/ws-router.js")["routeMessage"]>) =>
      (await import("../../../application/transport/ws-router.js")).routeMessage(...args), id: header.id };
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
  if (directory) await NodeFSPromises.rm(directory, { recursive: true, force: true });
});

it("binds an unspawned delegated child to its parent's generation and releases retired ownership", async () => {
  const { runtime, id } = await playbackFixture();
  const generations = await import("../provider-replay-generations.js");
  const tag = { fixtureId: id, generation: 1 };
  await runtime.selectProviderRecording(id, undefined, tag);
  runtime.providerThreadCreated("parent");
  runtime.providerThreadCreated("unspawned-child", "parent");
  expect(generations.providerReplayGeneration("unspawned-child")).toEqual(tag);
  generations.fenceProviderReplayGeneration(tag);
  runtime.selectedProviderPlayback().fence();
  await runtime.selectProviderRecording(id, undefined, { fixtureId: id, generation: 2 });
  runtime.providerThreadCreated("late-child", "parent");
  expect(generations.providerReplayGeneration("late-child")).toEqual(tag);
  expect(generations.providerReplayPublicationAllowed("late-child")).toBe(false);
  const forbidden = () => { throw new Error("live process reached"); };
  const processes = runtime.providerRecordingProcesses({ spawnStdio: forbidden, run: forbidden, open: forbidden, attach: forbidden, terminateTree: forbidden });
  expect(() => processes.spawnStdio({ command: "never", args: [], purpose: "session", provider: "claude", threadId: "unspawned-child" })).toThrow("fenced generation");
  expect(runtime.retireProviderReplayThreads(["parent", "unspawned-child", "late-child"])).toEqual({ owners: 0, threadPlaybacks: 0, replayThreads: 0 });
  expect(generations.providerReplayGeneration("unspawned-child")).toBeUndefined();
}, 15_000);

it("rescans the catalogue and excludes a complete recording whose delegated child lane cannot load", async () => {
  const { runtime, id } = await playbackFixture();
  expect((await runtime.listProviderRecordings()).map((entry) => entry.id)).toEqual([id]);
  const file = NodePath.join(directory!, ".dev/replays/recordings", id + ".mcrec.jsonl");
  await NodeFSPromises.appendFile(file, JSON.stringify({ kind: "mcp", seq: 6, t: 0, tEnd: 0, lane: "root", callId: "delegate", tool: "delegate_task", args: {}, resultIds: { taskId: "missing" } }) + "\n");
  const { loadProviderRecording } = await import("../provider-recording.js");
  await expect(loadProviderRecording(file)).rejects.toThrow("missing child lane");
  expect(await runtime.listProviderRecordings()).toEqual([]);
}, 15_000);

it("releases all runtime port references and generation owners when a family is retired", async () => {
  const { runtime, id } = await playbackFixture();
  await runtime.selectProviderRecording(id, undefined, { fixtureId: id, generation: 1 });
  runtime.providerThreadCreated("retiring-root");
  runtime.providerThreadCreated("retiring-child", "retiring-root");
  expect(() => runtime.assertProviderReplayMutable("retiring-child")).toThrow("cannot be edited");
  expect(runtime.retireProviderReplayThreads(["retiring-root", "retiring-child"])).toEqual({ owners: 0, threadPlaybacks: 0, replayThreads: 0 });
  expect(() => runtime.assertProviderReplayMutable("retiring-child")).not.toThrow();
}, 15_000);

it("replays utilities in invocation order for the matching purpose and thread without resolving a provider", async () => {
  directory = await NodeFSPromises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "utility-replay-"));
  const recordings = NodePath.join(directory, ".dev", "replays", "recordings");
  const recorder = new ProviderRecorder(recordings, "test", "test");
  recorder.begin({ workspaceId: "workspace", provider: "claude", model: "claude-haiku-4-5", content: "A text turn" });
  recorder.created("live-thread");
  let resolveFirst!: (value: { text: string; provider: "codex"; model: string }) => void;
  const first = recorder.complete({ purpose: "title", threadId: "live-thread" }, () => new Promise((resolve) => { resolveFirst = resolve; }));
  await recorder.complete({ purpose: "title", threadId: "live-thread" }, async () => ({ text: "Second title", provider: "claude", model: "haiku" }));
  await recorder.complete({ purpose: "recap", threadId: "live-thread" }, async () => ({ text: "Recorded recap", provider: "codex", model: "gpt-5" }));
  resolveFirst({ text: "First title", provider: "codex", model: "gpt-5" });
  await first;
  await recorder.flush();
  const [filename] = await NodeFSPromises.readdir(recordings);
  const file = NodePath.join(recordings, filename!);
  const lines = (await NodeFSPromises.readFile(file, "utf8")).trim().split("\n");
  // This utility-only fixture has no provider session. The production recorder correctly leaves it incomplete.
  const header = JSON.parse(lines[0]!);
  expect(header.complete).toBe(false);
  lines[0] = JSON.stringify({ ...header, complete: true, projectRoot: "/recorded" });
  await NodeFSPromises.writeFile(file, lines.join("\n") + "\n");

  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("MCODE_PROVIDER_REPLAY_MODE", "replay");
  vi.stubEnv("MCODE_WORKTREE_IDENTITY", directory);
  vi.resetModules();
  const runtime = await import("../provider-replay-runtime.js");
  const { UtilityCompletionService } = await import("../../../shared/completion/utility-completion-service.js");
  const unavailable = () => { throw new Error("Replay reached live provider resolution"); };
  const service = new UtilityCompletionService({ get: unavailable } as never, { resolve: unavailable } as never, { assertUsable: unavailable } as never);

  for (let replay = 0; replay < 2; replay++) {
    const threadId = `replay-thread-${replay}`;
    const action = await runtime.selectProviderRecording(header.id);
    expect(action.startupId).toBeUndefined();
    runtime.providerThreadCreated(threadId);
    await expect(service.complete("ignored", "/replay", { purpose: "title", threadId: "wrong-thread" })).rejects.toMatchObject({ name: "ReplayLaunchForbidden" });
    await expect(service.complete("ignored", "/replay", { purpose: "title", threadId })).resolves.toEqual({ text: "First title", provider: "codex", model: "gpt-5" });
    await expect(service.complete("ignored", "/replay", { purpose: "title", threadId })).resolves.toEqual({ text: "Second title", provider: "claude", model: "haiku" });
    await expect(service.complete("ignored", "/replay", { purpose: "title", threadId })).rejects.toMatchObject({ name: "ReplayLaunchForbidden" });
    await expect(service.complete("ignored", "/replay", { purpose: "recap", threadId })).resolves.toEqual({ text: "Recorded recap", provider: "codex", model: "gpt-5" });
    await expect(service.complete("ignored", "/replay", { purpose: "pr-draft" })).rejects.toMatchObject({ name: "ReplayLaunchForbidden" });
  }

  const actionIndex = lines.findIndex((line) => JSON.parse(line).kind === "action");
  const action = JSON.parse(lines[actionIndex]!);
  const recordedStartupId = "a4ff0be4-97e9-4656-b25b-cf35600b7f76";
  action.params.startupId = recordedStartupId;
  lines[actionIndex] = JSON.stringify(action);
  await NodeFSPromises.writeFile(file, lines.join("\n") + "\n");
  const firstReplay = await runtime.selectProviderRecording(header.id);
  const secondReplay = await runtime.selectProviderRecording(header.id);
  expect(firstReplay.startupId).toMatch(/^[0-9a-f-]{36}$/);
  expect(firstReplay.startupId).not.toBe(recordedStartupId);
  expect(secondReplay.startupId).not.toBe(firstReplay.startupId);

  const { CodexCatalogService } = await import("../../providers/catalog/codex-catalog-service.js");
  const catalog = new CodexCatalogService({ get: unavailable } as never, {} as never, {} as never, { create: unavailable } as never, {} as never, {} as never);
  expect(await catalog.listModels()).toEqual([]);
  expect(await catalog.refresh("/replay")).toMatchObject({ skills: [], plugins: [], prompts: [], agents: [], diagnostics: [], skillsAvailable: false, promptsAvailable: false });
}, 15_000);

it("returns an empty Devin catalogue at the router without scheduling refresh or executing a CLI", async () => {
  const { routeMessage } = await playbackFixture();
  const unavailable = () => { throw new Error("Replay reached a live catalogue"); };
  // Native ESM namespaces are immutable; observe the underlying Node module.
  const childProcesses = NodeModule.createRequire(import.meta.url)("node:child_process") as typeof NodeChildProcess;
  const execFile = vi.spyOn(childProcesses, "execFile");
  const refresh = vi.fn(unavailable);
  const request = vi.fn(unavailable);
  const catalogResponse = await routeMessage(JSON.stringify({ id: "catalog", method: "provider.catalog", params: { providerId: "devin" } }), {
    providerRegistry: { resolveAll: () => [{ id: "claude" }] },
    devinCatalogService: { refresh }, providerCatalogService: { request }, skillService: { list: unavailable },
  } as never);
  expect(catalogResponse).toMatchObject({ id: "catalog", result: { providerId: "devin", entries: [], selectableAgents: [], diagnostics: [] } });
  expect(refresh).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
  expect(execFile).not.toHaveBeenCalled();
}, 15_000);

it("rejects overlapping plays and routes later completions and spawns to each root's own recording", async () => {
  const { runtime, routeMessage, id: recordingId } = await playbackFixture();
  const unavailable = () => { throw new Error("Replay reached live completion"); };
  const held = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let calls = 0;
  const deps = { agentService: { createAndSend: async () => {
    const id = ++calls === 1 ? "first-play" : "second-play";
    expect(await runtime.providerRecordedCompletion({ purpose: "title", threadId: id }, unavailable)).toEqual({ text: "First title", provider: "codex", model: "gpt-5" });
    if (id === "first-play") { entered.resolve(); await held.promise; }
    return { id, mode: "direct", worktree_path: null };
  } } };
  const play = () => routeMessage(JSON.stringify({ id: "play", method: "providerReplay.play", params: { id: recordingId, workspaceId: "workspace" } }), deps as never);
  const firstPlay = play();
  await entered.promise;
  try {
    const overlapping = await play();
    expect(overlapping.error).toMatchObject({ message: expect.stringMatching(/in progress/) });
    expect(calls).toBe(1);
  } finally { held.resolve(); }
  expect(await firstPlay).toMatchObject({ result: { id: "first-play" } });
  expect(await play()).toMatchObject({ result: { id: "second-play" } });
  const processes = runtime.providerRecordingProcesses({} as never);
  for (const threadId of ["first-play", "second-play"]) {
    expect(await runtime.providerRecordedCompletion({ purpose: "title", threadId }, unavailable)).toEqual({ text: "Second title", provider: "claude", model: "haiku" });
    const child = processes.spawnStdio({ command: "never-execute", args: [], provider: "claude", purpose: "session", threadId });
    const exited = NodeEvents.once(child, "exit");
    let output = "";
    child.stdout.on("data", (chunk) => { output += String(chunk); });
    expect(await exited).toEqual([0, null]);
    expect(output).toBe('{"type":"text","text":"Synthetic output"}\n');
  }

}, 15_000);
