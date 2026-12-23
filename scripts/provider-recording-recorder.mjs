import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeChildProcess from "node:child_process";
import { readPortsFile } from "./agent/runtime-contract.mjs";
import { checkBuildStamp } from "./agent/build-stamp.mjs";

/** Records a named scenario through the app with auth-only disposable CLI profiles. */
export async function recordScenario(name, destination) {
  const { Database } = await import("bun:sqlite");
  const { refreshRuntimeDatabase } = await import("./agent/agent-setup.mjs");
  const root = process.cwd();
  if (checkBuildStamp(root).status !== "current") throw new Error("Recorder requires current bundles; run bun run agent:setup before recording");
  const scenarios = JSON.parse(await NodeFSPromises.readFile("fixtures/provider-recordings/scenarios.json", "utf8"));
  const scenario = scenarios[name];
  if (!scenario) throw new TypeError("Unknown fixture scenario");
  const profileRoot = NodePath.join(root, ".dev", "recording-profiles");
  await NodeFSPromises.mkdir(profileRoot, { recursive: true });
  const output = NodePath.resolve(destination);
  await NodeFSPromises.mkdir(output, { recursive: true });
  const log = await NodeFSPromises.open(NodePath.join(output, "recorder.log"), "wx");
  const profile = await NodeFSPromises.mkdtemp(NodePath.join(profileRoot, "profile-"));
  const env = recorderEnvironment(profile, name);
  const run = (args) => new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(process.execPath, args, { cwd: root, env, windowsHide: true, stdio: ["ignore", log.fd, log.fd] });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`Recorder runtime command failed (${code}); inspect recorder.log locally`)));
  });
  let socket;
  let started = false;
  let db;
  try {
    const repo = await prepareProfile(root, profile);
    await prepareScenarioRepository(repo, name);
    // Restored sessions from earlier captures would contaminate this recording's family.
    refreshRuntimeDatabase(root);
    await run(["run", "--shell", "system", "agent:up", "--record"]); started = true;
    await run(["run", "agent:ready"]);
    const ports = readPortsFile(root);
    const url = new URL(`ws://127.0.0.1:${ports.serverPort}/`);
    url.searchParams.set("token", ports.seedLogin.token);
    url.searchParams.set("instanceToken", ports.instanceToken);
    url.searchParams.set("worktree", ports.worktreeIdentity);
    socket = new WebSocket(url);
    await new Promise((resolve, reject) => { socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", () => reject(new Error("Recorder runtime connection failed")), { once: true }); });
    const rpc = recorderRpc(socket);
    const created = await rpc("workspace.create", { path: repo, name: "fixture-repo" });
    if (!created.ok) throw new Error("Fixture workspace creation failed");
    const thread = await rpc("agent.createAndSend", { ...scenario.params, workspaceId: created.workspace.id });
    db = new Database(NodePath.join(root, ".dev", "db", "app.sqlite"), { readonly: true });
    await captureLiveRows(db, rpc, thread.id, name, output);
    socket.close(); socket = undefined; db.close(); db = undefined;
    await run(["run", "--shell", "system", "agent:down"]); started = false;
    return await collectRecording(root, thread.id, name, output);
  } finally {
    socket?.close(); db?.close();
    try {
      if (started) await run(["run", "--shell", "system", "agent:down"]);
    } finally {
      await log.close();
      await removeProfile(profileRoot, profile);
    }
  }
}

async function removeProfile(profileRoot, profile) {
  if (NodePath.dirname(profile) !== profileRoot) throw new Error("Invalid disposable profile path");
  await NodeFSPromises.rm(profile, { recursive: true });
}

function recorderEnvironment(profile, name) {
  const env = {};
  for (const key of ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "COMSPEC", "ComSpec", "PATHEXT", "TEMP", "TMP", "WINDIR"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  Object.assign(env, { HOME: profile, USERPROFILE: profile, APPDATA: NodePath.join(profile, "AppData", "Roaming"),
    LOCALAPPDATA: NodePath.join(profile, "AppData", "Local"), CLAUDE_CONFIG_DIR: NodePath.join(profile, ".claude"),
    CODEX_HOME: NodePath.join(profile, ".codex"), MCODE_FIXTURE_RECORDER: "auth-only-v1", MCODE_FIXTURE_SCENARIO: name });
  return env;
}

async function prepareProfile(root, profile) {
  for (const [directory, file] of [[".claude", ".credentials.json"], [".codex", "auth.json"]]) {
    await NodeFSPromises.mkdir(NodePath.join(profile, directory), { recursive: true });
    // No config, hook, plugin, skill, or instruction files cross the profile boundary.
    await NodeFSPromises.copyFile(NodePath.join(NodeOS.homedir(), directory, file), NodePath.join(profile, directory, file));
  }
  const repo = NodePath.join(root, ".dev", "fixture-repo");
  for (const forbidden of [".claude", ".codex", ".mcp.json", "CLAUDE.md", "AGENTS.md"]) {
    try { await NodeFSPromises.access(NodePath.join(repo, forbidden)); }
    catch (error) { if (error.code === "ENOENT") continue; throw error; }
    throw new Error("Fixture repository contains provider configuration");
  }
  return repo;
}

function recorderRpc(socket) {
  return (method, params) => new Promise((resolve, reject) => {
      const id = crypto.randomUUID();
      const timeout = setTimeout(() => { socket.removeEventListener("message", receive); reject(new Error(`${method} timed out`)); }, 60_000);
      function receive(event) {
        const response = JSON.parse(String(event.data));
        if (response.id !== id) return;
        clearTimeout(timeout); socket.removeEventListener("message", receive);
        if (response.error) reject(new Error(`Recorder RPC failed: ${method}`)); else resolve(response.result);
      }
      socket.addEventListener("message", receive); socket.send(JSON.stringify({ id, method, params }));
    });
}

function assertScenarioTurns(turns) {
  if (turns.some(turn => ["Errored", "Interrupted"].includes(turn.status))) throw new Error("Scripted provider scenario failed");
}

function scenarioComplete(name, family, turns) {
  const enough = name === "claude-child" ? family.length === 2 && turns.length >= 5 : turns.length === 1;
  return enough && turns.every(turn => turn.status === "Completed");
}

async function captureLiveRows(db, rpc, threadId, name, output) {
  const deadline = Date.now() + 240_000;
  let settled;
  while (Date.now() < deadline) {
    await approveScenarioRequests(rpc, threadId);
    const family = [threadId, ...db.query("SELECT id FROM threads WHERE delegation_coordinator_thread_id=? ORDER BY created_at").all(threadId).map(row => row.id)];
    const turns = family.flatMap(id => db.query("SELECT status FROM canonical_agent_turns WHERE thread_id=? ORDER BY rowid").all(id));
    assertScenarioTurns(turns);
    const complete = scenarioComplete(name, family, turns);
    if (complete) {
      settled ??= Date.now();
      if (Date.now() - settled > 5000) {
        const rows = family.map(id => ({ thread: db.query("SELECT provider,model FROM threads WHERE id=?").get(id),
          canonical_agent_turns: db.query("SELECT status FROM canonical_agent_turns WHERE thread_id=? ORDER BY rowid").all(id),
          canonical_agent_items: db.query("SELECT kind,payload_json FROM canonical_agent_items WHERE thread_id=? ORDER BY rowid").all(id) }));
        await NodeFSPromises.writeFile(NodePath.join(output, "live-rows.json"), JSON.stringify(rows));
        break;
      }
    } else settled = undefined;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  if (!settled || Date.now() - settled <= 5000) throw new Error("Scripted provider scenario did not complete");
}

async function collectRecording(root, threadId, name, output) {
  const recordings = NodePath.join(root, ".dev", "replays", "recordings");
  let captured;
  for (const file of await NodeFSPromises.readdir(recordings)) {
    if (!file.endsWith(".mcrec.jsonl")) continue;
    const text = await NodeFSPromises.readFile(NodePath.join(recordings, file), "utf8");
    const header = JSON.parse(text.split("\n")[0]);
    if (header.rootThread !== threadId) continue;
    if (!header.complete || header.recorder?.scenario !== name) throw new Error("Hermetic recording is incomplete or lacks provenance");
    assertRecordedApproval(text.trim().split("\n").map(JSON.parse), name);
    captured = NodePath.join(output, "recording.mcrec.jsonl");
    await NodeFSPromises.writeFile(captured, text, { flag: "wx" });
  }
  if (!captured) throw new Error("Provider recorder produced no fixture");
  return captured;
}

/** Removes only the scripted output so Write reaches permission checking on repeated captures. */
export async function prepareScenarioRepository(repo, name) {
  const target = { "claude-approval": "replay-approval.txt", "codex-approval": "codex-replay.txt" }[name];
  if (target) await NodeFSPromises.rm(NodePath.join(repo, target), { force: true });
}

/** Refuses approval fixtures that completed without exercising the native approval boundary. */
export function assertRecordedApproval(rows, name) {
  if (!name.endsWith("-approval")) return;
  const decision = rows.some(row => row.kind === "action" && row.action === "approval");
  const request = rows.some(row => {
    if (row.kind !== "out") return false;
    const payload = JSON.parse(row.line);
    return name === "claude-approval" ? payload.request?.subtype === "can_use_tool"
      : payload.method === "item/commandExecution/requestApproval";
  });
  if (!request || !decision) throw new Error("Approval scenario lacks a native request and recorded decision");
}

/** Answers only an advertised allow-once choice and requires acknowledged delivery. */
export async function approveScenarioRequests(rpc, threadId) {
  for (const approval of await rpc("approval.listPending", { threadId })) {
    const choice = approval.choices.find(choice => choice.intent === "allow_once");
    if (!choice) throw new Error("Scenario approval has no allow-once choice");
    const result = await rpc("approval.respond", { requestId: approval.requestId, choiceId: choice.id });
    if (result.status !== "resolved") throw new Error("Scenario approval was not accepted");
  }
}
