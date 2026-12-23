import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFSPromises from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import type { ProviderProcessPort } from "@mcode/providers";
import { afterEach, expect, it } from "vitest";
import { loadProviderRecording, ProviderRecorder, RecordedProcessPort } from "../provider-recording.js";

let directory: string;
afterEach(async () => { if (directory) await NodeFSPromises.rm(directory, { recursive: true, force: true }); });

const action = { workspaceId: "workspace", provider: "claude" as const, model: "haiku", content: "Synthetic prompt" };
const live: ProviderProcessPort = {
  spawnStdio: (request) => NodeChildProcess.spawn(request.command, [...request.args], { stdio: ["pipe", "pipe", "pipe"] }),
  run: async () => ({ stdout: JSON.stringify({ loggedIn: true, authMethod: "oauth", accessToken: "synthetic-private-token" }), stderr: "" }),
  open: () => { throw new Error("Unexpected interactive launch"); },
  attach: () => {}, terminateTree: async () => {},
};

async function fixture(processPort: ProviderProcessPort = live) {
  directory = await NodeFSPromises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "provider-recorder-"));
  const recorder = new ProviderRecorder(directory, "test", "test");
  recorder.begin(action);
  recorder.created("root");
  return { recorder, processes: recorder.wrap(processPort) };
}

async function recordingFile() {
  const [name] = await NodeFSPromises.readdir(directory);
  return NodePath.join(directory, name!);
}

it.each([
  { output: "Logged in using an API key - synthetic-private-token", state: "signed_in", replay: "Logged in" },
  { output: "Not logged in", state: "signed_out", replay: "Not logged in" },
  { output: "Unrecognized response: synthetic-private-token", state: "unknown", replay: "" },
])("records only Codex auth state $state and serves model discovery repeatedly", async ({ output, state, replay }) => {
  const { recorder, processes } = await fixture({ ...live, run: async () => ({ stdout: "", stderr: output }) });
  await processes.run({ command: "codex", args: ["login", "status"], timeout: 100 });
  const models = [{ id: "recorded-codex", name: "Recorded Codex" }];
  recorder.models(models);
  const child = processes.spawnStdio({ command: "node", args: ["-e", "process.exit(0)"], provider: "codex", purpose: "session", threadId: "root" });
  child.stdout.resume();
  await NodeEvents.once(child, "close");
  await recorder.flush();
  const file = await recordingFile();
  expect(await NodeFSPromises.readFile(file, "utf8")).not.toContain("synthetic-private-token");
  const recording = await loadProviderRecording(file);
  expect(recording.entries.find((entry) => entry.kind === "probe" && entry.probe === "auth"))
    .toMatchObject({ provider: "codex", result: { state } });
  const port = new RecordedProcessPort(recording, "/runtime");
  expect(await port.run({ command: "codex", args: ["login", "status"], timeout: 100 }))
    .toEqual({ stdout: replay, stderr: "" });
  expect(port.models()).toEqual([{ id: "recorded-codex", name: "Recorded Codex" }]);
  expect(port.models()).toEqual([{ id: "recorded-codex", name: "Recorded Codex" }]);
});

it("tees a real child intact, joins input chunks, drains after exit and replays the reduced recording", async () => {
  const releaseOutput = Promise.withResolvers<void>();
  const { recorder, processes } = await fixture({ ...live, spawnStdio: (request) => {
    const child = live.spawnStdio(request);
    // Hold the OS pipe at the boundary so process exit reliably precedes its final output.
    const delayed = new NodeStream.Transform({ transform: (chunk, _encoding, done) => {
      void releaseOutput.promise.then(() => { done(null, chunk); });
    } });
    child.stdout.pipe(delayed);
    Object.assign(child, { stdout: delayed });
    return child;
  } });
  await processes.run({ command: "claude", args: ["auth", "status"], timeout: 100 });
  const script = `require('node:readline').createInterface({input:process.stdin}).once('line',()=>{
    process.stdout.write('{"type":"text","text":"first"}\\n{"type":"text","text":"last"}\\n');
    process.stdin.destroy();
  });`;
  const child = processes.spawnStdio({ command: "node", args: ["-e", script], provider: "claude", purpose: "session", threadId: "root", cwd: "/recorded" });
  const closed = NodeEvents.once(child, "close");
  const exitedLive = NodeEvents.once(child, "exit");
  const drained = NodeEvents.once(child.stdout, "end");
  let output = "";
  child.stdout.on("data", (chunk) => { output += String(chunk); });
  child.stdin.write('{"ty');
  child.stdin.write('pe":"user"}\n');
  await exitedLive;
  try {
    await recorder.flush();
    await expect(loadProviderRecording(await recordingFile())).rejects.toThrow(/Incomplete/);
  } finally { releaseOutput.resolve(); }
  await Promise.all([closed, drained]);
  await recorder.flush();
  expect(output).toBe('{"type":"text","text":"first"}\n{"type":"text","text":"last"}\n');
  const file = await recordingFile();
  const recording = await loadProviderRecording(file);
  expect(recording.entries.filter((entry) => entry.kind === "in").map((entry) => entry.line)).toEqual(['{"type":"user"}']);
  expect(recording.entries.filter((entry) => entry.kind === "out" || entry.kind === "exit").map((entry) => entry.kind)).toEqual(["out", "out", "exit"]);
  expect(recording.entries.find((entry) => entry.kind === "probe")).toMatchObject({ probe: "auth", result: { loggedIn: true, method: "oauth" } });
  expect(await NodeFSPromises.readFile(file, "utf8")).not.toContain("synthetic-private-token");
  const saved = await NodeFSPromises.readFile(file, "utf8");
  expect(() => recorder.begin(action)).toThrow(/one recording root/);
  await recorder.flush();
  expect(await NodeFSPromises.readFile(file, "utf8")).toBe(saved);

  const replay = new RecordedProcessPort(recording, "/runtime");
  const replayChild = replay.spawnStdio({ command: "never-execute", args: [], provider: "claude", purpose: "session", threadId: "replay-root" });
  const exited = NodeEvents.once(replayChild, "exit");
  let replayOutput = "";
  replayChild.stdout.on("data", (chunk) => { replayOutput += String(chunk); });
  replayChild.stdin.write('{"type":"user"}\n');
  expect(await exited).toEqual([0, null]);
  expect(replayOutput).toBe(output);
  expect(await replay.run({ command: "claude", args: ["auth", "status"], timeout: 100 })).toEqual({ stdout: '{"loggedIn":true,"authMethod":"oauth"}', stderr: "" });
});

it.each(["stdout", "stdin", "second-root"])("refuses a recording left incomplete by %s", async (failure) => {
  const { recorder, processes } = await fixture();
  const script = "process.stdin.resume();process.stdin.on('end',()=>process.stdout.write(process.argv[1]));";
  const child = processes.spawnStdio({ command: "node", args: ["-e", script, failure === "stdout" ? '{"type":"text"}' : '{"type":"text"}\n'], provider: "claude", purpose: "session", threadId: "root" });
  const closed = NodeEvents.once(child, "close");
  child.stdout.resume();
  if (failure === "second-root") expect(() => recorder.begin(action)).toThrow(/one recording root/);
  if (failure === "stdin") child.stdin.write('{"type":"user"}');
  child.stdin.end();
  await closed;
  await recorder.flush();
  await expect(loadProviderRecording(await recordingFile())).rejects.toThrow(/Incomplete/);
});

it("leaves native pipe ownership intact while recording a terminated child", async () => {
  let nativeChild!: ReturnType<typeof live.spawnStdio>;
  let nativeStdout!: NodeStream.Readable;
  const { recorder, processes } = await fixture({ ...live, spawnStdio: (request) => {
    nativeChild = live.spawnStdio(request);
    nativeStdout = nativeChild.stdout;
    return nativeChild;
  } });
  const child = processes.spawnStdio({ command: "node", args: ["-e", "process.stdout.write('ready\\n');process.stdin.resume()"],
    provider: "codex", purpose: "session", threadId: "root" });
  const closed = NodeEvents.once(nativeChild, "close");
  const output = NodeEvents.once(child.stdout, "data");
  try {
    expect(String((await output)[0])).toBe("ready\n");
  } finally {
    child.kill("SIGKILL");
    child.stdout.resume();
    await closed;
    await recorder.flush();
  }
  expect(nativeChild.stdout).toBe(nativeStdout);
  const recording = await loadProviderRecording(await recordingFile());
  expect(recording.entries.filter(entry => entry.kind === "out").map(entry => entry.line)).toEqual(["ready"]);
  expect(recording.entries.filter(entry => entry.kind === "exit")).toHaveLength(1);
});

it("marks a delegated task without a child lane incomplete and rejects a truncated complete file at load", async () => {
  const { recorder, processes } = await fixture();
  const child = processes.spawnStdio({ command: "node", args: ["-e", "process.stdin.resume()"], provider: "claude", purpose: "session", threadId: "root" });
  const closed = NodeEvents.once(child, "close");
  child.stdout.resume();
  await recorder.mcp("root", "delegate_task", "1", { prompt: "short child" }, async () => ({ content: [], structuredContent: { taskId: "missing-task", threadId: "missing-child" } }));
  child.stdin.end();
  await closed;
  await recorder.flush();
  const file = await recordingFile();
  const lines = (await NodeFSPromises.readFile(file, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  expect(lines[0].complete).toBe(false);
  await expect(loadProviderRecording(file)).rejects.toThrow(/Incomplete/);
  lines[0].complete = true;
  await NodeFSPromises.writeFile(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  await expect(loadProviderRecording(file)).rejects.toThrow(/unrecorded launch/);
});
