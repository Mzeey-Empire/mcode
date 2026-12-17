import * as NodePath from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ProviderRecordingEntry } from "@mcode/contracts/models/provider-recording";
import { createMockApproval } from "@mcode/contracts/testing";
import { loadProviderRecording, RecordedProcessPort } from "../provider-recording.js";
import { ProviderReplayDriver } from "../provider-replay-driver.js";
import type { ReplayChild } from "../replay-child.js";
import { remapPaths } from "../replay-child.js";

const fixtures = NodePath.resolve(import.meta.dirname, "../../../../../../fixtures/provider-recordings");
// Codex: one shell command that needs approval, answered by the replay.
const CODEX_APPROVAL = "9e23047c-924f-4318-884d-0bb025246e17";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const dispose of cleanup.splice(0)) dispose(); vi.useRealTimers(); });

type Wire = { id?: number; method?: string; error?: unknown; params?: { threadId?: string; itemId?: string } };

/** Copies every string that differs between a recorded message and the live one, so recorded ids can be sent back as live ids. */
function pairIdentities(recorded: unknown, live: unknown, pairs: Map<string, string>): void {
  if (typeof recorded === "string" && typeof live === "string") { if (recorded !== live) pairs.set(recorded, live); return; }
  if (recorded === null || live === null || typeof recorded !== "object" || typeof live !== "object") return;
  for (const [key, value] of Object.entries(recorded)) pairIdentities(value, (live as Record<string, unknown>)[key], pairs);
}

function translate(value: unknown, pairs: ReadonlyMap<string, string>): unknown {
  if (typeof value === "string") return pairs.get(value) ?? value;
  if (Array.isArray(value)) return value.map((item) => translate(item, pairs));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, translate(item, pairs)]));
}

/**
 * Plays the part of the Codex adapter and the web client against one replayed app-server lane. Each
 * recorded adapter request goes out once every recorded line before it has been read, which is the
 * order the real adapter keeps. The approval reply waits for the approval card, as in the app.
 */
async function startCodexRecording() {
  const recording = await loadProviderRecording(NodePath.join(fixtures, CODEX_APPROVAL + ".mcrec.jsonl"));
  const action = recording.entries.find((entry) => entry.kind === "action" && entry.action === "create-and-send")!;
  const spawn = recording.entries.find((entry) => entry.kind === "spawn" && entry.purpose === "session")!;
  const lane = recording.entries.filter((entry) => "lane" in entry && entry.lane === (spawn as { lane: string }).lane);
  const recordedOuts = lane.filter((entry) => entry.kind === "out");
  const wireOf = (entry: ProviderRecordingEntry) => JSON.parse((entry as { line: string }).line) as Wire & { result?: { decision?: string } };
  // The interrupts at the end of the recording are the adapter shutting down, which this run never does.
  const inputs = lane.filter((entry) => entry.kind === "in" && wireOf(entry).method !== "turn/interrupt");
  const durationMs = Math.max(...recordedOuts.map((entry) => (entry.t - action.t) / 1000));
  // Replies to the shutdown interrupts are never asked for, so they are never delivered.
  const interrupted = lane.find((entry) => entry.kind === "in" && wireOf(entry).method === "turn/interrupt")!;
  const delivered = recordedOuts.filter((entry) => entry.seq < interrupted.seq);

  const received: Wire[] = [];
  const answered: unknown[] = [];
  let nextInput = 0;
  let port!: RecordedProcessPort;
  let child!: ReplayChild;
  let pairs = new Map<string, string>();
  const send = (message: unknown) => child.stdin.write(JSON.stringify(message) + "\n");
  const sendRecorded = (entry: ProviderRecordingEntry) => send(translate(remapPaths(wireOf(entry), recording.header.projectRoot, "/runtime"), pairs));
  const sendReadyInputs = () => {
    while (nextInput < inputs.length) {
      const entry = inputs[nextInput]!;
      if (wireOf(entry).result?.decision) return; // The approval card sends this reply.
      if (received.length < recordedOuts.filter((out) => out.seq < entry.seq).length) return;
      nextInput++;
      sendRecorded(entry);
    }
  };

  const driver: ProviderReplayDriver = new ProviderReplayDriver({
    list: async () => [{ id: CODEX_APPROVAL, rootThread: recording.header.rootThread, title: "Codex approval", durationMs }],
    start: async (_id, pacing) => {
      pacing.origin(action.t);
      port = new RecordedProcessPort(recording, "/runtime", undefined, pacing);
      port.approvalDriver(async (params) => {
        answered.push(params);
        sendRecorded(inputs[nextInput++]!);
        sendReadyInputs();
        return { status: "resolved" };
      });
      port.bindRootThread("root-1");
      child = port.spawnStdio({ command: "never", args: [], provider: "codex", purpose: "session", threadId: "root-1" }) as ReplayChild;
      cleanup.push(() => child.kill("SIGTERM"));
      child.stdout.on("data", (chunk) => {
        for (const line of String(chunk).split("\n").filter(Boolean)) {
          const message = JSON.parse(line) as Wire;
          pairIdentities(wireOf(recordedOuts[received.length]!), message, pairs);
          received.push(message);
          driver.committed("root-1", 1, message.method === "turn/completed" ? true : undefined);
          if (message.method === "item/commandExecution/requestApproval") {
            port.approvalRequested(createMockApproval({ requestId: "card", threadId: "root-1", providerId: "codex",
              toolCallId: message.params!.itemId!, subject: { kind: "tool", toolName: "shell" } }));
          }
        }
        sendReadyInputs();
      });
      sendReadyInputs();
      return { threadId: "root-1", port };
    },
    retire: async () => {}, publish: () => {},
  });
  cleanup.push(() => driver.dispose());
  return { driver, durationMs, delivered, recordedOuts, received, answered, send, liveThreadId: () => pairs.get(wireOf(recordedOuts.find((out) => wireOf(out).id === 2)!).result?.thread?.id ?? "") };
}

it("plays a Codex recording with an approval to its end on the first play of a fresh driver", async () => {
  vi.useFakeTimers();
  const { driver, durationMs, delivered, received, answered } = await startCodexRecording();
  await driver.command(CODEX_APPROVAL, { type: "play" });
  await vi.advanceTimersByTimeAsync(durationMs + 2000);
  expect(answered).toEqual([{ requestId: "card", choiceId: "allow" }]);
  expect(received).toHaveLength(delivered.length);
  expect(driver.status(CODEX_APPROVAL)).toMatchObject({ playing: false, offsetMs: durationMs });
});

it("keeps playing when the goal is read again while the recording waits for the approval reply", async () => {
  vi.useFakeTimers();
  const { driver, durationMs, delivered, received, answered, send, liveThreadId } = await startCodexRecording();
  await driver.command(CODEX_APPROVAL, { type: "play" });
  // The first read lands before the adapter's own rate-limits read, as on a fresh server.
  await vi.advanceTimersByTimeAsync(1100);
  send({ jsonrpc: "2.0", id: 98, method: "thread/goal/get", params: { threadId: liveThreadId() } });
  // The next recorded input is now the approval reply, which is not a request. A second goal read that
  // arrives there used to fail the write and end the replayed app-server.
  while (!received.some((message) => message.method === "item/commandExecution/requestApproval")) await vi.advanceTimersByTimeAsync(50);
  expect(answered).toEqual([]);
  send({ jsonrpc: "2.0", id: 99, method: "thread/goal/get", params: { threadId: liveThreadId() } });
  await vi.advanceTimersByTimeAsync(durationMs + 2000);
  expect(received.find((message) => message.id === 98)?.error).toBeDefined();
  expect(received.find((message) => message.id === 99)?.error).toBeDefined();
  expect(answered).toEqual([{ requestId: "card", choiceId: "allow" }]);
  expect(received.filter((message) => message.id !== 98 && message.id !== 99)).toHaveLength(delivered.length);
  expect(driver.status(CODEX_APPROVAL)).toMatchObject({ playing: false, offsetMs: durationMs });
});

it("keeps playing when a client asks for the thread goal before the recording reaches that request", async () => {
  vi.useFakeTimers();
  const { driver, durationMs, delivered, received, answered, send, liveThreadId } = await startCodexRecording();
  await driver.command(CODEX_APPROVAL, { type: "play" });
  // The web client opens the new thread and reads its goal just after the turn starts, 80 ms before the
  // recording sends its own next request. The recording never saw a goal read there.
  await vi.advanceTimersByTimeAsync(1100);
  expect(received.some((message) => message.id === 5)).toBe(true);
  send({ jsonrpc: "2.0", id: 99, method: "thread/goal/get", params: { threadId: liveThreadId() } });
  await vi.advanceTimersByTimeAsync(2000);
  // The read is refused, and the transport carries on instead of stopping at that line.
  expect(received.find((message) => message.id === 99)?.error).toBeDefined();
  expect(driver.status(CODEX_APPROVAL).offsetMs).toBeGreaterThan(3000);
  await vi.advanceTimersByTimeAsync(durationMs);
  expect(answered).toEqual([{ requestId: "card", choiceId: "allow" }]);
  expect(received.filter((message) => message.id !== 99)).toHaveLength(delivered.length);
  expect(driver.status(CODEX_APPROVAL)).toMatchObject({ playing: false, offsetMs: durationMs });
});
