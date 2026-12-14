#!/usr/bin/env bun
/** Verify the public AgentService runtime contract without exposing runtime credentials. */
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import {
  assertInsideDevDir,
  getRuntimePaths,
  readPortsFile,
  resolveRepoRoot,
} from "../../../../scripts/agent/runtime-contract.mjs";
import {
  fetchOpenCodeHealth,
  findOpenCodeSession,
  listOpenCodeSessions,
  OPENCODE_SDK_LABEL,
  readOpenCodeBinaryVersion,
  startOwnedOpenCodeServe,
  stopOwnedOpenCodeServe,
} from "./opencode-serve.mjs";

const HEALTH_TIMEOUT_MS = 15_000;
const LIVE_TIMEOUT_MS = 120_000;
const POLL_INTERVAL_MS = 250;
const FRESHNESS_TOLERANCE_MS = 2_000;
const MAX_ERROR_CHARS = 640;
const EVIDENCE_DIRECTORY = NodePath.join(".dev", "verification", "agent-runtime");
const WORKTREE_SETUP_ACTIVE_RUN_FILE = "worktree-setup-active-run.json";
const WORKTREE_SETUP_MARKER = ".mcode-worktree-setup-proof";
const WORKTREE_SETUP_PID_FILE = ".mcode-worktree-setup.pid";
const WORKTREE_SETUP_SOURCE_FILES = Object.freeze({
  "checkout-root.txt": "root checkout complete\n",
  "fixtures/nested/checkout-nested.txt": "nested checkout complete\n",
  "fixtures/nested/deep/checkout-deep.txt": "deep checkout complete\n",
});
const WORKTREE_SETUP_SCRIPT_FILE = "verify-checkout.mjs";
const WORKTREE_SETUP_MANIFEST_FILE = "checkout-manifest.json";
const WORKTREE_SETUP_TRACKED_FILES = Object.freeze([
  ...Object.keys(WORKTREE_SETUP_SOURCE_FILES),
  WORKTREE_SETUP_MANIFEST_FILE,
  WORKTREE_SETUP_SCRIPT_FILE,
].sort());
const RUNTIME_SOURCE_DIRECTORIES = [
  ["apps", "server", "src"],
  ["packages", "agent-model", "src"],
  ["packages", "contracts", "src"],
  ["packages", "providers", "src"],
  ["packages", "shared", "src"],
  ["packages", "thread-orchestration", "src"],
];
const PROVIDERS = new Set(["codex", "claude", "cursor", "opencode", "devin"]);
const SCENARIOS = new Set(["completion", "stop", "subagent", "opencode-resume", "opencode-attach", "devin-permission"]);
const OPENCODE_RESUME_MODEL = "opencode/muse-spark-1.3-contributor-free";
const OPENCODE_RESUME_WORKSPACE_NAME = "Verify OpenCode resume";
const OPENCODE_SESSION_INVALIDATED_SUBTYPE = "sdk_session_invalidated";
const SCENARIO_REQUIREMENTS = {
  "devin-permission": { provider: "devin" },
  subagent: { provider: "codex", model: "gpt-5.6-terra" },
  "opencode-resume": { provider: "opencode", model: OPENCODE_RESUME_MODEL },
  "opencode-attach": { provider: "opencode" },
};
export const FOCUSED_TEST_FILES = [
  "src/features/agents/composition/__tests__/agent-service-container.test.ts",
  "src/features/agents/orchestration/__tests__/agent-service-child-stop.test.ts",
  "src/features/agents/orchestration/__tests__/agent-service-existing-worktree.test.ts",
  "src/features/agents/orchestration/__tests__/agent-service-gate.test.ts",
  "src/features/agents/orchestration/__tests__/agent-service-goal-command.test.ts",
  "src/features/agents/orchestration/__tests__/agent-service-goal-lookup.test.ts",
  "src/features/agents/orchestration/__tests__/agent-service-narrative-persist.test.ts",
  "src/features/agents/orchestration/__tests__/agent-service-plan-marker.test.ts",
  "src/features/agents/orchestration/__tests__/provider-agent-error-normalize.test.ts",
  "src/features/agents/orchestration/__tests__/agent-service-session-invalidated.test.ts",
  "src/features/agents/orchestration/__tests__/agent-service-turn-cleanup.test.ts",
  "src/features/agents/orchestration/__tests__/agent-service-turn-started.test.ts",
  "src/features/agents/orchestration/__tests__/subagent-roster-service.test.ts",
  "src/features/agents/transport/__tests__/agent-rpc-route.test.ts",
  "src/features/agents/transport/__tests__/agent-list-running-rpc.test.ts",
  "src/features/agents/turns/__tests__/turn-event-pipeline.test.ts",
  "src/features/agents/turns/__tests__/turn-event-sink.test.ts",
  "src/features/agents/turns/__tests__/turn-runtime.test.ts",
  "src/features/agents/canonical/__tests__/canonical-agent-store.test.ts",
  "src/features/agents/collaboration/adapters/__tests__/codex-collaboration-event-adapter.test.ts",
  "src/features/providers/composition/__tests__/provider-event-ingress.test.ts",
  "src/features/projects/git/__tests__/git-repository-fetch.test.ts",
  "src/features/projects/git/__tests__/git-service-push.test.ts",
];
export const CHECK_PHASES = [
  { selector: "runtime", name: "focused-agent-runtime", args: ["run", "--cwd", "apps/server", "test", "--", ...FOCUSED_TEST_FILES] },
  { selector: "provider", name: "codex-subagent-protocol", args: ["run", "--cwd", "packages/providers", "test", "--", "src/__tests__/codex/codex-app-server-handshake.test.ts", "src/__tests__/codex/codex-provider-subagent-turn.test.ts"] },
  { selector: "acp", name: "acp-narrative-mapping", args: ["run", "--cwd", "packages/providers", "test", "--", "src/private/cursor/acp/__tests__/cursor-acp-event-mapper.test.ts", "src/private/devin/__tests__/devin-acp-event-mapper.test.ts", "src/private/protocols/acp/__tests__/acp-session-runtime.test.ts"] },
  { selector: "contract", name: "subagent-presentation-contract", args: ["run", "--cwd", "packages/contracts", "test", "--", "src/__tests__/subagent-presentation.test.ts"] },
  { selector: "ui", name: "subagent-ui", args: ["run", "--cwd", "apps/web", "test", "--", "src/features/conversation/narrative/__tests__/build-persisted-narrative.test.ts", "src/features/conversation/narrative/__tests__/SubagentRow.test.tsx", "src/features/subagents/list/__tests__/SubagentList.test.tsx", "src/features/subagents/roster/__tests__/SubagentsPanel.real-store.test.tsx"] },
];
const FIXED_PROMPTS = {
  completion: "Reply with exactly: Agent runtime verification complete. Do not edit files or invoke tools.",
  stop: "Inspect this repository with read-only file-search and file-reading tools. Do not write files, change settings, or run mutating commands. Explain the repository structure in detail.",
  subagent: "Use exactly one subagent through provider-native collaboration. Give it this task: VERIFY_SUBAGENT_PARENT_TASK: wait five seconds without modifying files, then reply exactly VERIFY_SUBAGENT_CHILD_MESSAGE. After it finishes, reply exactly VERIFY_SUBAGENT_PARENT_DONE.",
  "opencode-resume": "Reply with exactly: Agent runtime verification complete. Do not edit files or invoke tools.",
  "opencode-attach": "Reply with exactly: Agent runtime verification complete. Do not edit files or invoke tools.",
  "devin-permission": "Run this exact shell command once: mkdir verify_devin_permission_tmp. Do not use file tools or edit files. After the command finishes, reply with exactly: VERIFY_DEVIN_PERMISSION_DONE.",
};

const HELP = `Verify Mcode runtime

Usage:
  bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs runtime <command> [options]

Commands:
  health
      Validate this worktree's .dev/ports.json and GET /health. Does not start a runtime.
  check [--phase <runtime|provider|acp|contract|ui>]
      Run all focused AgentService, provider, contract, and UI tests by default. Repeat --phase to select related areas.
  console-audit [--tree <server|desktop|all>] [--watch <seconds>]
      On Windows, list visible windows owned by descendants of this worktree's
      runtime processes from .dev/pids. The server tree should never own one;
      a visible console window there means a child spawn missed windowsHide.
      --watch polls while the runtime starts or stops to catch transient flashes.
  inspect
      Read active runtime and workspace summaries and require the registered .dev/fixture-repo workspace.
  live --provider <codex|claude|cursor|opencode|devin> --model <id> --scenario <completion|stop|subagent|opencode-resume|opencode-attach|devin-permission> --confirm-provider-call [--keep-thread] [--allow-enable-devin]
      Make one confirmed provider call in .dev/fixture-repo, except opencode-resume uses an owned temporary workspace. Does not start a runtime.
      Devin defaults to disabled; --allow-enable-devin enables it for the proof and restores the original setting.
      The devin-permission scenario runs supervised: it answers Devin's real permission prompt
      with the project-scoped always-allow option, records the .devin config file it writes, and
      removes that grant after the proof.
  worktree-setup --confirm-cleanup
      Create an owned Git project, lose the first create response, retry with the same startup ID, verify held Setup, cancel it, then remove owned state. Does not make a provider call.
  worktree-setup-cleanup --confirm-cleanup
      Remove a retained worktree-setup run after an interrupted proof.
  diagnostics
      Summarize harness receipt metadata without emitting raw contents.
  cleanup
      Remove only harness-created receipts, timelines, and check logs. It does not stop a runtime or reset a database.

Timeouts:
  Health: 15 seconds, from scripts/dev-web.mjs.
  Live: 120 seconds, from scripts/providers/codex/codex-live-verify.mjs.

Live limitation:
  The public subscription RPC requires a thread ID, but agent.createAndSend creates that ID.
  The harness requests retained agent-event replay with cursor 0 immediately after creation. It cannot prove a pre-create subscription until the public contract adds a caller-supplied thread ID or workspace subscription.

Stop proof:
  The stop scenario requires agent.activeCount to reach 0 and agent.listRunning to retain the matching cancelled snapshot for reconnect hydration.

OpenCode resume proof:
  The opencode-resume scenario requires --provider opencode and --model ${OPENCODE_RESUME_MODEL}. It creates and removes an owned temporary workspace, creates two owned direct threads, restarts only this worktree runtime, deletes one owned upstream session, and removes both threads after proof.

OpenCode attach proof:
  live --provider opencode --scenario opencode-attach --confirm-provider-call [--model <id>]
  The model defaults to ${OPENCODE_RESUME_MODEL}. The proof spawns an external opencode serve on a free
  loopback port in an owned temp directory and captures its PID at spawn. It sets provider.opencode.serveUrl
  to that server, runs one turn on a new direct thread in .dev/fixture-repo, and lists the server's sessions
  for the fixture directory as a second client. It restarts only this worktree runtime and checks that the
  same serve PID still answers /global/health. Cleanup restores the prior serveUrl, deletes owned threads,
  stops only the captured serve process tree, and removes its temp directory.`;

async function main() {
  const parsed = parseArguments(process.argv.slice(2));
  if (parsed.help) {
    console.log(HELP);
    return 0;
  }
  const repoRoot = resolveRepoRoot();
  const result = await execute(parsed, repoRoot);
  printJson(result.output);
  return result.exitCode;
}

/** Parses runtime CLI arguments; exported for contract tests. */
export function parseArguments(argv) {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) return { help: true };
  const [command, ...rest] = argv;
  validateCommand(command);
  if (command === "live") return parseLiveArguments(rest);
  if (command === "check") return parseCheckArguments(rest);
  if (command === "console-audit") return parseConsoleAuditArguments(rest);
  if (["worktree-setup", "worktree-setup-cleanup"].includes(command)) return parseCleanupConfirmedCommand(command, rest);
  return parseOptionlessCommand(command, rest);
}

function parseConsoleAuditArguments(rest) {
  const options = { tree: "all", watchSeconds: 0 };
  for (let index = 0; index < rest.length; index += 2) {
    const option = rest[index];
    const value = rest[index + 1];
    if (!value || value.startsWith("--")) throw cliError(`Missing value for ${String(option)}`);
    if (option === "--tree") {
      if (!["server", "desktop", "all"].includes(value)) throw cliError("--tree must be server, desktop, or all");
      options.tree = value;
      continue;
    }
    if (option === "--watch") {
      const seconds = Number(value);
      if (!Number.isInteger(seconds) || seconds < 0 || seconds > 600) throw cliError("--watch must be an integer between 0 and 600 seconds");
      options.watchSeconds = seconds;
      continue;
    }
    throw cliError(`Unknown option ${String(option)}`);
  }
  return { command: "console-audit", ...options };
}

function parseCheckArguments(rest) {
  const phaseSelectors = [];
  for (let index = 0; index < rest.length; index += 2) {
    if (rest[index] !== "--phase") throw cliError(`Unknown option ${String(rest[index])}`);
    const selector = rest[index + 1];
    if (!selector || selector.startsWith("--")) throw cliError("Missing value for --phase");
    if (!CHECK_PHASES.some((phase) => phase.selector === selector)) {
      throw cliError("--phase must be runtime, provider, acp, contract, or ui");
    }
    if (phaseSelectors.includes(selector)) throw cliError(`Duplicate phase ${selector}`);
    phaseSelectors.push(selector);
  }
  return { command: "check", phaseSelectors };
}

function validateCommand(command) {
  if (["health", "check", "inspect", "live", "console-audit", "worktree-setup", "worktree-setup-cleanup", "diagnostics", "cleanup"].includes(command)) return;
  throw cliError(`Unknown command "${String(command)}"`);
}

function parseOptionlessCommand(command, rest) {
  if (rest.length > 0) throw cliError(`${command} does not accept options`);
  return { command };
}

function parseLiveArguments(rest) {
  const options = readLiveOptions(rest);
  const provider = options.get("--provider");
  const scenario = options.get("--scenario");
  const model = options.get("--model") ?? (scenario === "opencode-attach" ? OPENCODE_RESUME_MODEL : undefined);
  validateLiveOptions(options, provider, model, scenario);
  return { command: "live", provider, model, scenario, keepThread: options.has("--keep-thread"), allowEnableDevin: options.has("--allow-enable-devin") };
}

function parseCleanupConfirmedCommand(command, rest) {
  if (rest.length === 1 && rest[0] === "--confirm-cleanup") return { command };
  throw cliError(`${command} requires --confirm-cleanup`);
}

function readLiveOptions(rest) {
  const options = new Map();
  let index = 0;
  while (index < rest.length) {
    index = readLiveOption(rest, index, options);
  }
  return options;
}

function readLiveOption(rest, index, options) {
  const option = rest[index];
  if (["--confirm-provider-call", "--keep-thread", "--allow-enable-devin"].includes(option)) {
    setLiveOption(options, option, true);
    return index + 1;
  }
  if (!["--provider", "--model", "--scenario"].includes(option)) throw cliError(`Unknown option ${String(option)}`);
  const value = rest[index + 1];
  if (!value || value.startsWith("--")) throw cliError(`Missing value for ${option}`);
  setLiveOption(options, option, value);
  return index + 2;
}

function setLiveOption(options, option, value) {
  if (options.has(option)) throw cliError(`Duplicate option ${option}`);
  options.set(option, value);
}

function validateLiveOptions(options, provider, model, scenario) {
  if (!PROVIDERS.has(provider)) throw cliError("--provider must be codex, claude, cursor, opencode, or devin");
  if (options.has("--allow-enable-devin") && provider !== "devin") throw cliError("--allow-enable-devin applies only to --provider devin");
  if (typeof model !== "string" || !/^[^\s]{1,256}$/.test(model)) throw cliError("--model must be a non-empty ID of at most 256 non-space characters");
  validateLiveScenario(provider, model, scenario);
  if (options.has("--confirm-provider-call")) return;
  throw actionable("Provider confirmation is missing", "Add --confirm-provider-call after you choose an available provider and model.");
}

function validateLiveScenario(provider, model, scenario) {
  if (!SCENARIOS.has(scenario)) throw cliError("--scenario must be completion, stop, subagent, opencode-resume, opencode-attach, or devin-permission");
  const required = SCENARIO_REQUIREMENTS[scenario];
  if (!required || (required.provider === provider && (required.model === undefined || required.model === model))) return;
  const flags = required.model ? `--provider ${required.provider} --model ${required.model}` : `--provider ${required.provider}`;
  throw cliError(`the ${scenario} scenario requires ${flags}`);
}

async function execute(parsed, repoRoot) {
  try {
    if (parsed.command === "health") return success(await health(repoRoot));
    if (parsed.command === "check") return await check(repoRoot, parsed.phaseSelectors);
    if (parsed.command === "inspect") return success(await inspect(repoRoot));
    if (parsed.command === "live") return await live(repoRoot, parsed);
    if (parsed.command === "console-audit") return await consoleAuditResult(repoRoot, parsed);
    if (parsed.command === "worktree-setup") return await worktreeSetup(repoRoot);
    if (parsed.command === "worktree-setup-cleanup") return success(await worktreeSetupCleanup(repoRoot));
    if (parsed.command === "diagnostics") return success(diagnostics(repoRoot));
    return success(cleanup(repoRoot));
  } catch (error) {
    return failure(parsed.command, error);
  }
}

function success(output) {
  return { exitCode: 0, output: { ok: true, ...output } };
}

function failure(command, error) {
  return {
    exitCode: 1,
    output: { ok: false, command, error: safeError(error) },
  };
}

function readRuntime(repoRoot) {
  try {
    const ports = readPortsFile(repoRoot);
    if (!ports) {
      throw actionable("The runtime contract is missing", "Run bun run agent:setup, then bun run --shell system agent:up in this worktree.");
    }
    return ports;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Condition:")) throw error;
    throw actionable("The runtime contract is invalid", "Run bun run --shell system agent:down, then bun run --shell system agent:up in this worktree.");
  }
}

function resolveOptionalBranch(repoRoot) {
  try {
    const branch = NodeChildProcess.execFileSync("git", ["branch", "--show-current"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    return branch || undefined;
  } catch {
    throw actionable("The current Git branch could not be resolved", "Run git status in this worktree, then retry live verification.");
  }
}

/** Throws when a bundled runtime artifact predates a production source file. */
export function assertRuntimeFreshness(repoRoot) {
  const artifacts = runtimeArtifacts(repoRoot);
  const staleSources = runtimeSourceFiles(repoRoot).filter((source) => sourceIsNewerThanArtifact(source, artifacts.bundle)
    || sourceIsNewerThanArtifact(source, artifacts.ports));
  if (staleSources.length === 0) return;
  throw staleRuntimeError(repoRoot, staleSources, artifacts);
}

function runtimeArtifacts(repoRoot) {
  const runtimePaths = getRuntimePaths(repoRoot);
  return {
    bundle: requiredFileTimestamp(NodePath.join(repoRoot, "apps", "desktop", "dist", "server", "server.cjs"), "runtime server bundle"),
    ports: requiredFileTimestamp(runtimePaths.portsFile, "runtime ports contract"),
  };
}

function requiredFileTimestamp(path, label) {
  if (!NodeFS.existsSync(path) || !NodeFS.statSync(path).isFile()) {
    throw actionable(`The ${label} is missing: ${relativeTo(resolveRepoRoot(), path)}`, "Run bun run agent:setup, then bun run --shell system agent:up in this worktree.");
  }
  return { path, modifiedMs: NodeFS.statSync(path).mtimeMs };
}

function runtimeSourceFiles(repoRoot) {
  return RUNTIME_SOURCE_DIRECTORIES.flatMap((parts) => runtimeSourceFilesUnder(NodePath.join(repoRoot, ...parts)));
}

function runtimeSourceFilesUnder(directory) {
  if (!NodeFS.existsSync(directory)) return [];
  const files = [];
  for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
    const candidate = NodePath.join(directory, entry.name);
    if (entry.isDirectory() && entry.name !== "__tests__") files.push(...runtimeSourceFilesUnder(candidate));
    if (entry.isFile() && !isTestSourceFile(entry.name)) files.push({ path: candidate, modifiedMs: NodeFS.statSync(candidate).mtimeMs });
  }
  return files;
}

function isTestSourceFile(name) {
  return /\.(?:test|spec)\.[^.]+$/i.test(name);
}

function sourceIsNewerThanArtifact(source, artifact) {
  return source.modifiedMs > artifact.modifiedMs + FRESHNESS_TOLERANCE_MS;
}

function staleRuntimeError(repoRoot, staleSources, artifacts) {
  const paths = staleSources.slice(0, 3).map((source) => relativeTo(repoRoot, source.path)).join(", ");
  const artifactPaths = [relativeTo(repoRoot, artifacts.bundle.path), relativeTo(repoRoot, artifacts.ports.path)].join(", ");
  return actionable(`${staleSources.length} runtime source file(s) are newer than ${artifactPaths}: ${paths}`, "Run bun run agent:setup, then bun run --shell system agent:up in this worktree.");
}

async function health(repoRoot) {
  assertRuntimeFreshness(repoRoot);
  const ports = readRuntime(repoRoot);
  let response;
  try {
    response = await fetch(ports.healthUrl, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
  } catch {
    throw actionable("The health request did not complete within 15 seconds", "Run bun run --shell system agent:up in this worktree, then retry health.");
  }
  if (!response.ok) {
    throw actionable(`/health returned HTTP ${response.status}`, "Run bun run --shell system agent:up in this worktree, then retry health.");
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw actionable("/health returned invalid JSON", "Restart this worktree runtime with bun run --shell system agent:down and bun run --shell system agent:up.");
  }
  if (!payload || payload.status !== "ok" || !Number.isInteger(payload.activeAgents) || payload.activeAgents < 0) {
    throw actionable("/health did not return status=ok with a non-negative activeAgents count", "Run bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs runtime diagnostics, then restart this worktree runtime.");
  }
  if (!pathsMatch(ports.worktreeIdentity, repoRoot)) {
    throw actionable("The runtime worktree identity does not match this repository", "Run bun run --shell system agent:down in the mismatched worktree, then start this worktree with bun run --shell system agent:up.");
  }
  return {
    command: "health",
    runtime: {
      healthUrl: ports.healthUrl,
      appUrl: ports.appUrl,
      worktreeIdentity: ports.worktreeIdentity,
      serverPort: ports.serverPort,
      webPort: ports.webPort,
      worktreeIdentityMatchesRepo: pathsMatch(ports.worktreeIdentity, repoRoot),
      status: payload.status,
      activeAgents: payload.activeAgents,
    },
  };
}

/** Opens the authenticated worktree runtime socket for another verifier area. */
export async function openRuntimeVerificationSocket(repoRoot, onPush = () => {}) {
  return await openSocket(repoRoot, readRuntime(repoRoot), onPush);
}

/** Opens a verifier RPC socket for an authenticated desktop server URL. */
export async function openVerificationSocketUrl(repoRoot, serverUrl, onPush = () => {}) {
  const endpoint = new URL(serverUrl);
  if (endpoint.protocol !== "ws:" || !["127.0.0.1", "localhost", "::1"].includes(endpoint.hostname)) {
    throw actionable("The desktop server URL is not a loopback WebSocket URL", "Restart Electron from this worktree, then retry the verification.");
  }
  const token = endpoint.searchParams.get("token");
  if (!token) throw actionable("The desktop server URL lacks its authentication token", "Restart Electron from this worktree, then retry the verification.");
  return await openSocketUrl(repoRoot, endpoint, token, onPush);
}

async function inspect(repoRoot) {
  const healthResult = await health(repoRoot);
  const ports = readRuntime(repoRoot);
  const socket = await openSocket(repoRoot, ports);
  try {
    const [activeCount, running, workspaces] = await Promise.all([
      socket.rpc("agent.activeCount", {}),
      socket.rpc("agent.listRunning", {}),
      socket.rpc("workspace.list", {}),
    ]);
    if (!Array.isArray(running) || !Array.isArray(workspaces) || !Number.isInteger(activeCount) || activeCount < 0) {
      throw actionable("Runtime RPC returned an unexpected active-agent, running-turn, or workspace summary", "Run bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs runtime diagnostics, then retry inspect.");
    }
    const fixtureRepo = getRuntimePaths(repoRoot).fixtureRepoDir;
    const fixtureWorkspaceRegistered = workspaces.some((workspace) => workspace && pathsMatch(workspace.path, fixtureRepo));
    if (!fixtureWorkspaceRegistered) {
      throw actionable(
        "The disposable fixture workspace is not registered",
        "Restart this worktree runtime with bun run --shell system agent:down and bun run --shell system agent:up.",
      );
    }
    return {
      command: "inspect",
      runtime: {
        ...healthResult.runtime,
        activeCount,
        running: running.slice(0, 50).map(redactRuntimeSnapshot),
        runningTruncated: running.length > 50,
      },
      workspaces: {
        count: workspaces.length,
        fixtureWorkspaceRegistered,
      },
    };
  } finally {
    await socket.close();
  }
}

async function check(repoRoot, phaseSelectors = []) {
  const evidenceDirectory = ensureEvidenceDirectory(repoRoot);
  const stamp = fileStamp();
  const phases = phaseSelectors.length === 0
    ? CHECK_PHASES
    : CHECK_PHASES.filter((phase) => phaseSelectors.includes(phase.selector));
  const results = [];
  for (const phase of phases) {
    const logPath = NodePath.join(evidenceDirectory, `${stamp}-${phase.name}.log`);
    const result = await runBun(repoRoot, phase.args, logPath);
    results.push({ name: phase.name, exitCode: result.exitCode, logPath: relativeTo(repoRoot, logPath), decisiveFailure: result.failure });
  }
  const failed = results.find((result) => result.exitCode !== 0);
  return {
    exitCode: failed?.exitCode ?? 0,
    output: {
      ok: !failed,
      command: "check",
      phases: results,
      firstDecisiveFailure: failed?.decisiveFailure ?? null,
    },
  };
}

/** Runs one Bun verification command and records its combined output. */
export async function runBun(repoRoot, args, logPath) {
  let stdout = "";
  let stderr = "";
  let exitCode = 1;
  try {
    const child = Bun.spawn({
      cmd: ["bun", ...args],
      cwd: repoRoot,
      env: childCommandEnvironment(),
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  } catch (error) {
    stderr = safeError(error);
  }
  NodeFS.writeFileSync(logPath, `${stdout}${stderr}`, "utf8");
  return { exitCode: Number.isInteger(exitCode) ? exitCode : 1, failure: exitCode === 0 ? null : firstFailure(stdout, stderr) };
}

function childCommandEnvironment() {
  const environment = { ...process.env };
  return environment;
}

async function live(repoRoot, options) {
  const artifacts = createLiveArtifacts(repoRoot, options);
  const run = {
    report: createLiveReport(options),
    socket: null,
    threadId: null,
    workspace: null,
    ownedWorkspaceId: null,
    proofDeadline: null,
    ownedThreadIds: [],
    eventsByThread: new Map(),
    seenCanonicalEventIds: new Set(),
    opencodeServe: null,
    opencodePriorServeUrl: null,
  };
  try {
    await prepareLiveRun(repoRoot, options, run);
    await proveLiveScenario(repoRoot, options.scenario, run);
  } catch (error) {
    run.report.failure = safeError(error);
  } finally {
    if (options.provider === "devin") await recordDevinModes(run);
    await disposeLiveRun(run, options.keepThread);
  }
  return writeLiveArtifacts(repoRoot, artifacts, run.report);
}

async function worktreeSetup(repoRoot) {
  const run = createWorktreeSetupRun(repoRoot);
  const report = createWorktreeSetupReport();
  const deadline = Date.now() + LIVE_TIMEOUT_MS;
  let socket = null;
  let firstSocket = null;
  try {
    await health(repoRoot);
    firstSocket = await openSocket(repoRoot, readRuntime(repoRoot));
    socket = firstSocket;
    await createWorktreeSetupFixture(run.record);
    const workspace = await createWorktreeSetupWorkspace(socket, run.evidenceDirectory, run.record, deadline);
    await saveWorktreeSetupConfiguration(socket, workspace.id, deadline);
    const request = worktreeSetupCreateRequest(workspace.id, run.record.startupId);
    await firstSocket.sendWithoutResponse("agent.createAndSend", request);
    socket = await openSocket(repoRoot, readRuntime(repoRoot));
    const boundThreadId = await waitForBoundWorktreeSetup(socket, run.record, deadline);
    await firstSocket.close();
    const firstTurn = await waitForWorktreeSetupFirstTurn(socket, boundThreadId, request.content, deadline);
    const thread = await createWorktreeSetupThread(socket, request, deadline);
    if (thread.id !== boundThreadId) {
      throw actionable("The retried create request returned a different thread", "Run worktree-setup-cleanup with --confirm-cleanup, inspect runtime diagnostics, then retry.");
    }
    recordWorktreeSetupThread(run.evidenceDirectory, run.record, thread);
    report.lostResponse = await proveSingleWorktreeSetupCreation(socket, run.record, firstTurn, deadline);
    report.checkout = await proveWorktreeSetup(socket, run.evidenceDirectory, run.record, firstTurn, deadline);
    report.cancellation = await cancelWorktreeSetup(socket, run.record, firstTurn, deadline);
  } catch (error) {
    report.failure = safeError(error);
  } finally {
    try {
      report.cleanup = await cleanupWorktreeSetupRun(socket, run.evidenceDirectory, run.record, Date.now() + LIVE_TIMEOUT_MS);
    } catch (error) {
      report.cleanup.failure = safeError(error);
    }
    await socket?.close();
    if (firstSocket && firstSocket !== socket) await firstSocket.close();
  }
  return writeWorktreeSetupReceipt(repoRoot, run.receiptPath, report);
}

function createWorktreeSetupReport() {
  return {
    command: "worktree-setup",
    lostResponse: null,
    checkout: null,
    cancellation: null,
    cleanup: {
      attempted: false,
      threadDeleted: null,
      worktreeRemoved: null,
      workspaceDeleted: null,
      sourceRepositoryRemoved: false,
      failure: null,
    },
    failure: null,
  };
}

function createWorktreeSetupRun(repoRoot) {
  const evidenceDirectory = ensureEvidenceDirectory(repoRoot);
  if (readWorktreeSetupActiveRun(evidenceDirectory)) {
    throw actionable("A previous worktree Setup proof still owns generated state", "Run bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs runtime worktree-setup-cleanup --confirm-cleanup, then retry.");
  }
  const id = `${fileStamp()}-${NodeCrypto.randomUUID()}`;
  const runsDirectory = NodePath.join(evidenceDirectory, "runs");
  NodeFS.mkdirSync(runsDirectory, { recursive: true });
  assertDirectoryIsNotLinked(runsDirectory, "worktree Setup runs directory");
  const runDirectory = NodePath.join(runsDirectory, id);
  NodeFS.mkdirSync(runDirectory);
  const record = {
    id,
    runDirectory,
    sourceRepositoryPath: NodePath.join(runDirectory, "source"),
    startupId: NodeCrypto.randomUUID(),
    workspaceId: null,
    threadId: null,
    worktreePath: null,
    setupProcessId: null,
  };
  writeWorktreeSetupActiveRun(evidenceDirectory, record);
  return {
    evidenceDirectory,
    record,
    receiptPath: NodePath.join(evidenceDirectory, `${fileStamp()}-worktree-setup-receipt.json`),
  };
}

async function createWorktreeSetupFixture(record) {
  const sourceRepositoryPath = record.sourceRepositoryPath;
  NodeFS.mkdirSync(sourceRepositoryPath);
  await runFixtureGit(sourceRepositoryPath, ["init", "--quiet", "--initial-branch=main"]);
  const hooksDirectory = NodePath.join(sourceRepositoryPath, ".git", "verify-mcode-hooks");
  NodeFS.mkdirSync(hooksDirectory);
  await runFixtureGit(sourceRepositoryPath, ["config", "user.email", "verify-mcode@example.invalid"]);
  await runFixtureGit(sourceRepositoryPath, ["config", "user.name", "Mcode verifier"]);
  await runFixtureGit(sourceRepositoryPath, ["config", "commit.gpgsign", "false"]);
  await runFixtureGit(sourceRepositoryPath, ["config", "core.autocrlf", "false"]);
  await runFixtureGit(sourceRepositoryPath, ["config", "core.hooksPath", hooksDirectory]);
  for (const [relativePath, contents] of Object.entries(WORKTREE_SETUP_SOURCE_FILES)) {
    const path = NodePath.join(sourceRepositoryPath, relativePath);
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, contents, { encoding: "utf8", flag: "wx" });
  }
  NodeFS.writeFileSync(
    NodePath.join(sourceRepositoryPath, WORKTREE_SETUP_MANIFEST_FILE),
    `${JSON.stringify(WORKTREE_SETUP_TRACKED_FILES)}\n`,
    { encoding: "utf8", flag: "wx" },
  );
  NodeFS.writeFileSync(
    NodePath.join(sourceRepositoryPath, WORKTREE_SETUP_SCRIPT_FILE),
    worktreeSetupFixtureScript(),
    { encoding: "utf8", flag: "wx" },
  );
  await runFixtureGit(sourceRepositoryPath, ["add", "."]);
  await runFixtureGit(sourceRepositoryPath, ["commit", "--quiet", "-m", "verification fixture"]);
}

async function runFixtureGit(cwd, args) {
  const child = Bun.spawn({
    cmd: ["git", ...args],
    cwd,
    env: { ...childCommandEnvironment(), GIT_TERMINAL_PROMPT: "0" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode === 0) return stdout;
  throw actionable(`Fixture Git ${args[0]} failed: ${firstFailure(stdout, stderr)}`, "Check the local Git installation, then retry worktree Setup verification.");
}

async function createWorktreeSetupWorkspace(socket, evidenceDirectory, record, deadline) {
  const created = await socket.rpc("workspace.create", {
    name: `Verify worktree Setup ${record.id.slice(-8)}`,
    path: record.sourceRepositoryPath,
  }, deadline);
  const workspace = created?.ok ? created.workspace : null;
  if (!isOwnedWorktreeSetupWorkspace(workspace, record)) {
    throw actionable("workspace.create did not return the owned fixture workspace", "Run worktree-setup-cleanup with --confirm-cleanup, inspect runtime diagnostics, then retry.");
  }
  record.workspaceId = workspace.id;
  writeWorktreeSetupActiveRun(evidenceDirectory, record);
  return workspace;
}

async function saveWorktreeSetupConfiguration(socket, workspaceId, deadline) {
  const saved = await socket.rpc("workspace.environment.save", {
    workspaceId,
    sourceRevision: null,
    document: {
      version: "0.0.1",
      actions: [{ id: "verify-setup", name: "Setup", command: { default: `bun ${WORKTREE_SETUP_SCRIPT_FILE}` }, runOnStartup: true }],
    },
  }, deadline);
  if (saved?.status === "present" && saved?.document?.actions?.some((action) => action.id === "verify-setup"
    && action.runOnStartup === true && action.command.default === `bun ${WORKTREE_SETUP_SCRIPT_FILE}`)) return;
  throw actionable("workspace.environment.save did not retain the automatic Setup script", "Run worktree-setup-cleanup with --confirm-cleanup, then retry.");
}

function worktreeSetupFixtureScript() {
  const expectedContents = JSON.stringify(WORKTREE_SETUP_SOURCE_FILES);
  return [
    'import * as fs from "node:fs";',
    'import * as child from "node:child_process";',
    `const expectedContents = ${expectedContents};`,
    `const expectedFiles = JSON.parse(fs.readFileSync("${WORKTREE_SETUP_MANIFEST_FILE}", "utf8"));`,
    'const trackedFiles = child.execFileSync("git", ["ls-files"], { encoding: "utf8" }).trim().split(/\\r?\\n/).filter(Boolean).sort();',
    'if (JSON.stringify(trackedFiles) !== JSON.stringify(expectedFiles)) throw new Error("checkout fixture is incomplete");',
    'for (const path of expectedFiles) if (!fs.existsSync(path)) throw new Error("checkout fixture is incomplete");',
    'for (const [path, contents] of Object.entries(expectedContents)) if (fs.readFileSync(path, "utf8") !== contents) throw new Error("checkout fixture is incomplete");',
    `fs.writeFileSync("${WORKTREE_SETUP_MARKER}", "ready\\n");`,
    'fs.writeFileSync("' + WORKTREE_SETUP_PID_FILE + '", `${process.pid}\\n`);',
    'await new Promise(() => {});',
    '',
  ].join("\n");
}

function worktreeSetupCreateRequest(workspaceId, startupId) {
  return {
    workspaceId,
    startupId,
    content: "Verify automatic Setup checkout readiness.",
    model: "claude-sonnet-4-6",
    provider: "claude",
    permissionMode: "full",
    mode: "worktree",
    branch: "main",
  };
}

async function waitForBoundWorktreeSetup(socket, record, deadline) {
  while (Date.now() < deadline) {
    const startup = await socket.rpc("thread.startup.get", { startupId: record.startupId }, deadline);
    if (startup?.threadId) {
      if (startup.workspaceId === record.workspaceId && startup.kind === "managed-worktree") return startup.threadId;
      break;
    }
    if (startup && ["failed", "cancelled", "interrupted"].includes(startup.state)) break;
    await delayUntil(deadline);
  }
  throw actionable("The first create request did not bind an owned managed-worktree startup", "Run worktree-setup-cleanup with --confirm-cleanup, inspect runtime diagnostics, then retry.");
}

async function createWorktreeSetupThread(socket, request, deadline) {
  const thread = await socket.rpc("agent.createAndSend", request, deadline);
  if (
    typeof thread?.id !== "string" ||
    typeof thread?.worktree_path !== "string" ||
    thread.mode !== "worktree" ||
    thread.worktree_managed !== true ||
    thread.runtimeSnapshot?.phase !== "idle"
  ) {
    throw actionable("agent.createAndSend did not retain a queued managed worktree turn", "Run worktree-setup-cleanup with --confirm-cleanup, inspect runtime diagnostics, then retry.");
  }
  return thread;
}

async function waitForWorktreeSetupFirstTurn(socket, threadId, prompt, deadline) {
  while (Date.now() < deadline) {
    const messages = await socket.rpc("message.list", { threadId, limit: 10 }, deadline);
    const messageId = messages?.messages?.[0]?.id;
    if (typeof messageId === "string" && hasOnePersistedWorktreeSetupPrompt(messages, messageId, prompt)) {
      return { messageId, prompt };
    }
    await delayUntil(deadline);
  }
  throw actionable("The initial worktree request did not persist one first-turn prompt", "Run worktree-setup-cleanup with --confirm-cleanup, inspect runtime diagnostics, then retry.");
}

async function proveSingleWorktreeSetupCreation(socket, record, firstTurn, deadline) {
  const [threads, startups, automatic, messages] = await Promise.all([
    listWorkspaceThreads(socket, record.workspaceId, deadline),
    socket.rpc("thread.startup.list", { workspaceId: record.workspaceId }, deadline),
    readWorktreeSetupState(socket, record, deadline),
    socket.rpc("message.list", { threadId: record.threadId, limit: 10 }, deadline),
  ]);
  if (!hasOneWorktreeSetupThread(threads, record.threadId)) {
    throw actionable("The lost-response retry did not retain exactly one thread", "Run worktree-setup-cleanup with --confirm-cleanup, inspect runtime diagnostics, then retry.");
  }
  if (!hasOneBoundWorktreeSetup(startups, record)) {
    throw actionable("The lost-response retry did not retain exactly one bound startup", "Run worktree-setup-cleanup with --confirm-cleanup, inspect runtime diagnostics, then retry.");
  }
  if (!hasQueuedFirstTurn(automatic, firstTurn)) {
    throw actionable("The lost-response retry did not retain exactly one queued first Turn", "Run worktree-setup-cleanup with --confirm-cleanup, inspect runtime diagnostics, then retry.");
  }
  if (!hasOnePersistedWorktreeSetupPrompt(messages, firstTurn.messageId, firstTurn.prompt)) {
    throw actionable("The lost-response retry did not retain one durable first-turn prompt", "Run worktree-setup-cleanup with --confirm-cleanup, inspect runtime diagnostics, then retry.");
  }
  const listed = await runFixtureGit(record.sourceRepositoryPath, ["worktree", "list", "--porcelain"]);
  const worktrees = fixtureWorktreePaths(listed).filter((path) => !pathsMatch(path, record.sourceRepositoryPath));
  if (worktrees.length !== 1 || !pathsMatch(worktrees[0], record.worktreePath)) {
    throw actionable("The lost-response retry did not retain exactly one managed worktree", "Run worktree-setup-cleanup with --confirm-cleanup, inspect runtime diagnostics, then retry.");
  }
  return { firstResponseUnavailable: true, sameStartupIdRetried: true, oneBoundStartup: true, oneThread: true, oneWorktree: true, oneQueuedFirstTurn: true, onePersistedPrompt: true };
}

function hasOneWorktreeSetupThread(threads, threadId) {
  return Array.isArray(threads) && threads.length === 1 && threads[0]?.id === threadId;
}

function hasOneBoundWorktreeSetup(startups, record) {
  return Array.isArray(startups?.records) && startups.records.length === 1
    && startups.records[0]?.startupId === record.startupId
    && startups.records[0]?.threadId === record.threadId;
}

function hasOnePersistedWorktreeSetupPrompt(result, messageId, prompt) {
  return Array.isArray(result?.messages) && result.messages.length === 1 && result.hasMore === false
    && result.messages[0]?.id === messageId && result.messages[0]?.role === "user"
    && result.messages[0]?.content === prompt;
}

function recordWorktreeSetupThread(evidenceDirectory, record, thread) {
  record.threadId = thread.id;
  record.worktreePath = thread.worktree_path;
  writeWorktreeSetupActiveRun(evidenceDirectory, record);
}

async function proveWorktreeSetup(socket, evidenceDirectory, record, firstTurn, deadline) {
  const automatic = await waitForRunningAutomaticSetup(socket, record, deadline);
  if (!isRunningWorktreeSetup(automatic, record.worktreePath) || !hasQueuedFirstTurn(automatic, firstTurn)) {
    throw actionable("Automatic Setup did not remain active with its first Turn queued", "Run worktree-setup-cleanup with --confirm-cleanup, inspect runtime diagnostics, then retry.");
  }
  const markerWritten = await waitFor(() => hasCompleteWorktreeCheckout(record.worktreePath), deadline);
  if (!markerWritten) {
    throw actionable("Automatic Setup did not write its checkout proof marker before the live deadline", "Run worktree-setup-cleanup with --confirm-cleanup, then inspect automatic Setup execution.");
  }
  assertCompleteWorktreeCheckout(record.worktreePath);
  const settledAutomatic = await readWorktreeSetupState(socket, record, deadline);
  if (!isRunningWorktreeSetup(settledAutomatic, record.worktreePath) || !hasQueuedFirstTurn(settledAutomatic, firstTurn)) {
    throw actionable("Automatic Setup released its first Turn before cleanup", "Run worktree-setup-cleanup with --confirm-cleanup, then inspect automatic Setup execution.");
  }
  const running = await socket.rpc("agent.listRunning", {}, deadline);
  if (!hasNoRuntimeForThread(running, record.threadId)) {
    throw actionable("The queued first Turn reached an agent runtime", "Run worktree-setup-cleanup with --confirm-cleanup, then inspect automatic Setup execution.");
  }
  const setupProcessId = await waitFor(() => readWorktreeSetupProcessId(record.worktreePath), deadline);
  if (setupProcessId === null) {
    throw actionable("Automatic Setup did not record its process ID before the live deadline", "Run worktree-setup-cleanup with --confirm-cleanup, then inspect automatic Setup execution.");
  }
  record.setupProcessId = setupProcessId;
  writeWorktreeSetupActiveRun(evidenceDirectory, record);
  return {
    setupActionState: settledAutomatic.action.status,
    checkoutPathMatchesWorktree: true,
    trackedFixtureFiles: WORKTREE_SETUP_TRACKED_FILES.length,
    proofMarker: true,
    firstTurnQueued: true,
  };
}

async function cancelWorktreeSetup(socket, record, firstTurn, deadline) {
  const cancelled = await socket.rpc("thread.startup.cancel", { startupId: record.startupId }, deadline);
  if (!isTerminalWorktreeSetupCancellation(cancelled, record)) {
    throw actionable("thread.startup.cancel did not return the terminal cancellation for the held Setup", "Run worktree-setup-cleanup with --confirm-cleanup, inspect runtime diagnostics, then retry.");
  }
  const setupProcessStopped = await waitFor(() => !isRecordedWorktreeSetupProcessAlive(record.setupProcessId), deadline);
  if (!setupProcessStopped) {
    throw actionable("The fixture Setup process remained alive after thread.startup.cancel returned", "Run worktree-setup-cleanup with --confirm-cleanup, then inspect automatic Setup containment.");
  }
  const automatic = await readWorktreeSetupState(socket, record, deadline);
  if (!isInterruptedWorktreeSetup(automatic, record.worktreePath) || !hasQueuedFirstTurn(automatic, firstTurn)) {
    throw actionable("Automatic Setup did not remain interrupted with its first Turn queued after cancellation", "Run worktree-setup-cleanup with --confirm-cleanup, then inspect automatic Setup containment.");
  }
  const running = await socket.rpc("agent.listRunning", {}, deadline);
  if (!hasNoRuntimeForThread(running, record.threadId)) {
    throw actionable("The cancelled queued first Turn reached an agent runtime", "Run worktree-setup-cleanup with --confirm-cleanup, then inspect startup admission.");
  }
  return {
    state: "cancelled",
    cancellation: "requested",
    startupIdMatches: true,
    threadIdMatches: true,
    setupStepCancelled: true,
    agentStepPending: true,
    setupProcessTerminated: true,
    setupActionState: automatic.action.status,
    firstTurnQueued: true,
    noAgentRuntime: true,
    providerCallMade: false,
  };
}

function isTerminalWorktreeSetupCancellation(startup, record) {
  if (!hasTerminalWorktreeSetupShape(startup, record)) return false;
  return hasStartupStep(startup, "setup", "cancelled") && hasStartupStep(startup, "agent", "pending");
}

function hasTerminalWorktreeSetupShape(startup, record) {
  return startup?.startupId === record.startupId
    && startup?.threadId === record.threadId
    && startup?.state === "cancelled"
    && startup?.cancellation === "requested"
    && startup?.phase === "setup";
}

function hasStartupStep(startup, phase, state) {
  return Array.isArray(startup?.steps)
    && startup.steps.some((step) => step?.phase === phase && step.state === state);
}

function isInterruptedWorktreeSetup(automatic, worktreePath) {
  return automatic.startup?.state === "cancelled"
    && hasStartupStep(automatic.startup, "setup", "cancelled")
    && automatic.action?.status === "interrupted"
    && pathsMatch(automatic.action.snapshot.checkoutPath, worktreePath);
}

function readWorktreeSetupProcessId(worktreePath) {
  const path = NodePath.join(worktreePath, WORKTREE_SETUP_PID_FILE);
  const status = readWorktreeSetupPidFileStatus(path);
  if (status === null) return null;
  if (!isBoundedRegularFile(status)) {
    throw actionable("The fixture Setup process ID file is not a bounded regular file", "Run worktree-setup-cleanup with --confirm-cleanup, then retry.");
  }
  return parseWorktreeSetupProcessId(NodeFS.readFileSync(path, "utf8"));
}

function readWorktreeSetupPidFileStatus(path) {
  try {
    return NodeFS.lstatSync(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}

function isBoundedRegularFile(status) {
  return !status.isSymbolicLink() && status.isFile() && status.size >= 2 && status.size <= 12;
}

function parseWorktreeSetupProcessId(contents) {
  if (!/^[1-9]\d{0,9}\r?\n?$/.test(contents)) {
    throw actionable("The fixture Setup process ID file has invalid content", "Run worktree-setup-cleanup with --confirm-cleanup, then retry.");
  }
  const processId = Number(contents.trim());
  if (!isWorktreeSetupProcessId(processId)) {
    throw actionable("The fixture Setup process ID is outside the supported range", "Run worktree-setup-cleanup with --confirm-cleanup, then retry.");
  }
  return processId;
}

function isRecordedWorktreeSetupProcessAlive(processId) {
  if (!isWorktreeSetupProcessId(processId)) {
    throw actionable("The recorded fixture Setup process ID is invalid", "Run worktree-setup-cleanup with --confirm-cleanup, then retry.");
  }
  return isProcessAlive(processId);
}

function isProcessAlive(processId) {
  try {
    process.kill(processId, 0);
    return true;
  } catch (error) {
    const code = errorCode(error);
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
}

function errorCode(error) {
  if (!error || typeof error !== "object" || !("code" in error)) return null;
  return typeof error.code === "string" ? error.code : null;
}

function isWorktreeSetupProcessId(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= 4_294_967_295;
}

function isRunningWorktreeSetup(automatic, worktreePath) {
  return automatic.startup?.state === "running"
    && hasStartupStep(automatic.startup, "setup", "running")
    && automatic.action?.status === "running"
    && pathsMatch(automatic.action.snapshot.checkoutPath, worktreePath);
}

function hasQueuedFirstTurn(automatic, firstTurn) {
  return hasStartupStep(automatic.startup, "agent", "pending")
    && hasOnePersistedWorktreeSetupPrompt(automatic.messages, firstTurn.messageId, firstTurn.prompt);
}

async function readWorktreeSetupState(socket, record, deadline) {
  const [startup, actions, messages] = await Promise.all([
    socket.rpc("thread.startup.get", { startupId: record.startupId }, deadline),
    socket.rpc("workspace.environment.action.list", { threadId: record.threadId }, deadline),
    socket.rpc("message.list", { threadId: record.threadId, limit: 10 }, deadline),
  ]);
  return { startup, action: actions.runs.find((run) => run.actionId === "verify-setup"), messages };
}

function hasNoRuntimeForThread(running, threadId) {
  return Array.isArray(running) && !running.some((snapshot) => snapshot?.threadId === threadId);
}

async function waitForRunningAutomaticSetup(socket, record, deadline) {
  while (Date.now() < deadline) {
    const automatic = await readWorktreeSetupState(socket, record, deadline);
    if (automatic.action?.status === "running") return automatic;
    if (["blocked", "failed", "interrupted", "cancelled"].includes(automatic.startup?.state)) {
      throw actionable(`Automatic Setup reached ${automatic.startup.state}`, "Run worktree-setup-cleanup with --confirm-cleanup, inspect runtime diagnostics, then retry.");
    }
    await delayUntil(deadline);
  }
  throw actionable("Automatic Setup did not begin before the 120-second live deadline", "Run worktree-setup-cleanup with --confirm-cleanup, inspect runtime diagnostics, then retry.");
}

function assertCompleteWorktreeCheckout(worktreePath) {
  if (hasCompleteWorktreeCheckout(worktreePath)) return;
  throw actionable("Automatic Setup ran before the fixture checkout was complete", "Run worktree-setup-cleanup with --confirm-cleanup, then inspect the worktree creation flow.");
}

function hasCompleteWorktreeCheckout(worktreePath) {
  for (const relativePath of WORKTREE_SETUP_TRACKED_FILES) {
    if (!NodeFS.existsSync(NodePath.join(worktreePath, relativePath))) return false;
  }
  for (const [relativePath, expected] of Object.entries(WORKTREE_SETUP_SOURCE_FILES)) {
    const path = NodePath.join(worktreePath, relativePath);
    if (!NodeFS.existsSync(path) || NodeFS.readFileSync(path, "utf8") !== expected) return false;
  }
  const marker = NodePath.join(worktreePath, WORKTREE_SETUP_MARKER);
  return NodeFS.existsSync(marker) && NodeFS.readFileSync(marker, "utf8") === "ready\n";
}

async function cleanupWorktreeSetupRun(socket, evidenceDirectory, record, deadline) {
  const cleanup = {
    attempted: true,
    threadDeleted: null,
    worktreeRemoved: null,
    workspaceDeleted: null,
    sourceRepositoryRemoved: false,
    failure: null,
  };
  if (socket) await removeWorktreeSetupRuntimeResources(socket, evidenceDirectory, record, cleanup, deadline);
  if (!socket && record.workspaceId) {
    throw actionable("The runtime connection ended before generated state could be removed", "Run worktree-setup-cleanup with --confirm-cleanup after the runtime is healthy.");
  }
  await removeOwnedFixtureWorktrees(evidenceDirectory, record, cleanup);
  await removeOwnedWorktreeSetupRunDirectory(evidenceDirectory, record, deadline);
  removeWorktreeSetupActiveRun(evidenceDirectory);
  cleanup.sourceRepositoryRemoved = true;
  return cleanup;
}

async function removeWorktreeSetupRuntimeResources(socket, evidenceDirectory, record, cleanup, deadline) {
  const workspace = await findOwnedWorktreeSetupWorkspace(socket, record, deadline);
  if (!workspace) return;
  record.workspaceId = workspace.id;
  writeWorktreeSetupActiveRun(evidenceDirectory, record);
  await removeOwnedWorktreeSetupThreads(socket, workspace.id, cleanup, deadline);
  const workspaceDeleted = await socket.rpc("workspace.forceDelete", { id: workspace.id }, deadline);
  if (workspaceDeleted !== true) throw actionable("workspace.forceDelete did not confirm removal of the generated workspace", "Run worktree-setup-cleanup with --confirm-cleanup after the runtime is healthy.");
  cleanup.workspaceDeleted = true;
}

async function findOwnedWorktreeSetupWorkspace(socket, record, deadline) {
  const workspaces = await socket.rpc("workspace.list", {}, deadline);
  if (!Array.isArray(workspaces)) throw actionable("workspace.list returned an unexpected value during cleanup", "Run worktree-setup-cleanup with --confirm-cleanup after the runtime is healthy.");
  const owned = workspaces.filter((workspace) => isOwnedWorktreeSetupWorkspace(workspace, record));
  if (owned.length === 0) return null;
  if (owned.length === 1) return owned[0];
  throw actionable("The retained worktree Setup run matches multiple workspaces", "Inspect the verifier evidence before cleanup. Do not delete a workspace by guesswork.");
}

async function removeOwnedWorktreeSetupThreads(socket, workspaceId, cleanup, deadline) {
  const threads = await listWorkspaceThreads(socket, workspaceId, deadline);
  if (!Array.isArray(threads) || threads.some((thread) => typeof thread?.id !== "string")) {
    throw actionable("thread.listAll returned an unexpected value during cleanup", "Run worktree-setup-cleanup with --confirm-cleanup after the runtime is healthy.");
  }
  for (const thread of threads) {
    const deleted = await socket.rpc("thread.delete", { threadId: thread.id, cleanupWorktree: true }, deadline);
    if (deleted !== true) throw actionable("thread.delete did not confirm removal of a generated thread", "Run worktree-setup-cleanup with --confirm-cleanup after the runtime is healthy.");
  }
  const removed = await waitForAsync(async () => {
    const remaining = await listWorkspaceThreads(socket, workspaceId, deadline);
    return Array.isArray(remaining) && remaining.length === 0;
  }, deadline);
  if (!removed) throw actionable("Generated thread cleanup did not finish before the live deadline", "Run worktree-setup-cleanup with --confirm-cleanup after the runtime is healthy.");
  cleanup.threadDeleted = true;
}

async function listWorkspaceThreads(socket, workspaceId, deadline) {
  const threads = await socket.rpc("thread.listAll", {}, deadline);
  return threads.filter((thread) => thread.workspace_id === workspaceId);
}

function isOwnedWorktreeSetupWorkspace(workspace, record) {
  return typeof workspace?.id === "string"
    && workspace.id.length > 0
    && typeof workspace.path === "string"
    && pathsMatch(workspace.path, record.sourceRepositoryPath);
}

async function removeOwnedFixtureWorktrees(evidenceDirectory, record, cleanup) {
  if (!NodeFS.existsSync(NodePath.join(record.sourceRepositoryPath, ".git"))) return;
  const listed = await runFixtureGit(record.sourceRepositoryPath, ["worktree", "list", "--porcelain"]);
  const worktrees = fixtureWorktreePaths(listed).filter((path) => !pathsMatch(path, record.sourceRepositoryPath));
  for (const worktreePath of worktrees) {
    assertOwnedFixtureWorktreePath(evidenceDirectory, worktreePath);
    await runFixtureGit(record.sourceRepositoryPath, ["worktree", "remove", "--force", worktreePath]);
  }
  const remaining = fixtureWorktreePaths(await runFixtureGit(record.sourceRepositoryPath, ["worktree", "list", "--porcelain"]));
  if (remaining.some((path) => !pathsMatch(path, record.sourceRepositoryPath))) {
    throw actionable("A generated fixture worktree remains after cleanup", "Run worktree-setup-cleanup with --confirm-cleanup after the runtime is idle.");
  }
  cleanup.worktreeRemoved = true;
}

function fixtureWorktreePaths(output) {
  return output.split(/\r?\n/)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));
}

function assertOwnedFixtureWorktreePath(evidenceDirectory, worktreePath) {
  const devDirectory = NodePath.resolve(evidenceDirectory, "..", "..");
  if (NodePath.isAbsolute(worktreePath) && isPathInside(NodePath.resolve(worktreePath), devDirectory)) return;
  throw actionable("The owned fixture repository references a worktree outside .dev", "Inspect the verifier evidence before cleanup.");
}

async function worktreeSetupCleanup(repoRoot) {
  const evidenceDirectory = ensureEvidenceDirectory(repoRoot);
  const record = readWorktreeSetupActiveRun(evidenceDirectory);
  if (!record) return { command: "worktree-setup-cleanup", activeRunRemoved: false };
  await health(repoRoot);
  const socket = await openSocket(repoRoot, readRuntime(repoRoot));
  try {
    const cleanup = await cleanupWorktreeSetupRun(socket, evidenceDirectory, record, Date.now() + LIVE_TIMEOUT_MS);
    return { command: "worktree-setup-cleanup", activeRunRemoved: true, cleanup };
  } finally {
    await socket.close();
  }
}

function writeWorktreeSetupReceipt(repoRoot, receiptPath, report) {
  const receipt = {
    ok: report.failure === null && report.cleanup.failure === null,
    command: report.command,
    lostResponse: report.lostResponse,
    checkout: report.checkout,
    cancellation: report.cancellation,
    cleanup: report.cleanup,
    failure: report.failure,
  };
  NodeFS.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
  return {
    exitCode: receipt.ok ? 0 : 1,
    output: { ...receipt, receiptPath: relativeTo(repoRoot, receiptPath) },
  };
}

function writeWorktreeSetupActiveRun(evidenceDirectory, record) {
  assertWorktreeSetupRunRecord(evidenceDirectory, record);
  const path = worktreeSetupActiveRunPath(evidenceDirectory);
  assertWorktreeSetupActiveRunFile(path);
  const temporaryPath = `${path}.${process.pid}.${NodeCrypto.randomUUID()}.tmp`;
  try {
    NodeFS.writeFileSync(temporaryPath, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    assertWorktreeSetupActiveRunFile(path);
    NodeFS.renameSync(temporaryPath, path);
  } finally {
    NodeFS.rmSync(temporaryPath, { force: true });
  }
}

function readWorktreeSetupActiveRun(evidenceDirectory) {
  const path = worktreeSetupActiveRunPath(evidenceDirectory);
  if (!assertWorktreeSetupActiveRunFile(path)) return null;
  let record;
  try {
    record = JSON.parse(NodeFS.readFileSync(path, "utf8"));
  } catch {
    throw actionable("The retained worktree Setup run record is not valid JSON", "Inspect the verifier evidence before cleanup.");
  }
  return assertWorktreeSetupRunRecord(evidenceDirectory, record);
}

function removeWorktreeSetupActiveRun(evidenceDirectory) {
  const path = worktreeSetupActiveRunPath(evidenceDirectory);
  if (!assertWorktreeSetupActiveRunFile(path)) return;
  NodeFS.rmSync(path);
}

function worktreeSetupActiveRunPath(evidenceDirectory) {
  return NodePath.join(evidenceDirectory, WORKTREE_SETUP_ACTIVE_RUN_FILE);
}

function assertWorktreeSetupActiveRunFile(path) {
  let status;
  try {
    status = NodeFS.lstatSync(path);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
  if (status.isSymbolicLink() || !status.isFile()) {
    throw actionable("The retained worktree Setup run record is not a regular file", "Inspect the verifier evidence before cleanup.");
  }
  return true;
}

function assertWorktreeSetupRunRecord(evidenceDirectory, record) {
  const normalized = normalizeLegacyWorktreeSetupRunRecord(record);
  assertWorktreeSetupRunShape(normalized);
  assertWorktreeSetupRunIdentity(normalized);
  assertWorktreeSetupRunThread(normalized);
  assertWorktreeSetupRunDirectory(evidenceDirectory, normalized);
  return normalized;
}

function normalizeLegacyWorktreeSetupRunRecord(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return record;
  const legacyKeys = ["id", "runDirectory", "sourceRepositoryPath", "threadId", "workspaceId", "worktreePath"];
  if (Object.keys(record).sort().join(",") !== legacyKeys.sort().join(",")) return record;
  return { ...record, startupId: null, setupProcessId: null };
}

function assertWorktreeSetupRunShape(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw actionable("The retained worktree Setup run record must be an object", "Inspect the verifier evidence before cleanup.");
  }
  const keys = ["id", "runDirectory", "sourceRepositoryPath", "startupId", "threadId", "workspaceId", "worktreePath", "setupProcessId"];
  if (Object.keys(record).sort().join(",") !== keys.sort().join(",")) {
    throw actionable("The retained worktree Setup run record has an unexpected shape", "Inspect the verifier evidence before cleanup.");
  }
}

function assertWorktreeSetupRunIdentity(record) {
  if (!isWorktreeSetupRunId(record.id) || !isOptionalUuid(record.startupId) || !isAbsolutePath(record.runDirectory) || !isAbsolutePath(record.sourceRepositoryPath)) {
    throw actionable("The retained worktree Setup run record has invalid paths or identity", "Inspect the verifier evidence before cleanup.");
  }
  if (!isOptionalWorktreeSetupId(record.workspaceId) || !isOptionalWorktreeSetupId(record.threadId)) {
    throw actionable("The retained worktree Setup run record has invalid workspace or thread identity", "Inspect the verifier evidence before cleanup.");
  }
}

function assertWorktreeSetupRunThread(record) {
  if (!isOptionalAbsolutePath(record.worktreePath) || (record.setupProcessId !== null && !isWorktreeSetupProcessId(record.setupProcessId))) {
    throw actionable("The retained worktree Setup run record has an invalid worktree identity", "Inspect the verifier evidence before cleanup.");
  }
  if (record.threadId === null && record.worktreePath !== null) {
    throw actionable("The retained worktree Setup run record has an invalid worktree identity", "Inspect the verifier evidence before cleanup.");
  }
  if (record.threadId !== null && record.worktreePath === null) {
    throw actionable("The retained worktree Setup run record has an invalid worktree identity", "Inspect the verifier evidence before cleanup.");
  }
  if (record.workspaceId !== null) return;
  if (record.threadId === null) return;
  throw actionable("The retained worktree Setup run record has a thread without its workspace", "Inspect the verifier evidence before cleanup.");
}

function assertWorktreeSetupRunDirectory(evidenceDirectory, record) {
  const runsDirectory = NodePath.resolve(evidenceDirectory, "runs");
  const expectedRunDirectory = NodePath.resolve(runsDirectory, record.id);
  const expectedSourcePath = NodePath.resolve(expectedRunDirectory, "source");
  if (!pathsMatch(record.runDirectory, expectedRunDirectory)) {
    throw actionable("The retained worktree Setup run record points outside its owned fixture directory", "Inspect the verifier evidence before cleanup.");
  }
  if (!pathsMatch(record.sourceRepositoryPath, expectedSourcePath)) {
    throw actionable("The retained worktree Setup run record points outside its owned fixture directory", "Inspect the verifier evidence before cleanup.");
  }
}

function isWorktreeSetupRunId(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9-]{36}$/i.test(value);
}

function isUuid(value) {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function isOptionalUuid(value) {
  return value === null || isUuid(value);
}

function isOptionalWorktreeSetupId(value) {
  return value === null || (typeof value === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(value));
}

function isOptionalAbsolutePath(value) {
  return value === null || isAbsolutePath(value);
}

function isAbsolutePath(value) {
  return typeof value === "string" && NodePath.isAbsolute(value);
}

function assertDirectoryIsNotLinked(path, label) {
  const status = NodeFS.lstatSync(path);
  if (status.isSymbolicLink() || !status.isDirectory()) {
    throw actionable(`The ${label} is not a real directory`, "Replace it with a directory inside .dev, then retry.");
  }
}

async function removeOwnedWorktreeSetupRunDirectory(evidenceDirectory, record, deadline) {
  assertWorktreeSetupRunRecord(evidenceDirectory, record);
  const runsDirectory = NodePath.join(evidenceDirectory, "runs");
  assertDirectoryIsNotLinked(runsDirectory, "worktree Setup runs directory");
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      if (NodeFS.existsSync(record.runDirectory)) {
        assertDirectoryIsNotLinked(record.runDirectory, "worktree Setup run directory");
        NodeFS.rmSync(record.runDirectory, { recursive: true, force: true });
      }
      if (NodeFS.readdirSync(runsDirectory).length === 0) NodeFS.rmdirSync(runsDirectory);
      return;
    } catch (error) {
      if (!isRetryableRunRemovalError(error)) throw error;
      lastError = error;
      await delayUntil(deadline);
    }
  }
  throw lastError ?? actionable("The generated worktree Setup run directory could not be removed", "Run worktree-setup-cleanup with --confirm-cleanup after the runtime is idle.");
}

function isRetryableRunRemovalError(error) {
  return error && typeof error === "object" && "code" in error && ["EBUSY", "ENOTEMPTY", "EPERM"].includes(error.code);
}

function createLiveArtifacts(repoRoot, options) {
  const evidenceDirectory = ensureEvidenceDirectory(repoRoot);
  const stamp = fileStamp();
  return {
    receiptPath: NodePath.join(evidenceDirectory, `${stamp}-${options.scenario}-receipt.json`),
    timelinePath: NodePath.join(evidenceDirectory, `${stamp}-${options.scenario}-timeline.html`),
  };
}

function createLiveReport(options) {
  return {
    command: "live",
    provider: options.provider,
    model: options.model,
    scenario: options.scenario,
    subscription: null,
    coverageGap: "The public API cannot subscribe to an unknown thread before agent.createAndSend creates it.",
    terminalEvent: null,
    conversationAssistant: false,
    messageAssistant: false,
    subagentActiveSeen: false,
    subagentCompleted: false,
    subagentTaskRetained: false,
    subagentParentMessageRetained: false,
    subagentParentMessagePromptAbsent: false,
    subagentMessageRetained: false,
    opencodeResume: null,
    opencodeAttach: null,
    stopResults: [],
    sharedStopResult: null,
    activeCountCleared: false,
    cancelledSnapshotRetained: false,
    devinOriginalEnabled: null,
    devinRestorePending: false,
    devinPermission: null,
    devinAdvertisedModes: null,
    cleanup: { attempted: false, deleted: null, workspaceDeleted: null, devinRestored: null, retained: options.keepThread },
    events: [],
    failure: null,
  };
}

async function prepareLiveRun(repoRoot, options, run) {
  await health(repoRoot);
  run.socket = await openSocket(repoRoot, readRuntime(repoRoot), (push) => recordPush(run, push));
  await prepareDevinForLive(run.socket, options, run);
  await prepareOpenCodeAttach(run.socket, options, run);
  run.proofDeadline = Date.now() + LIVE_TIMEOUT_MS;
  const workspace = await findLiveWorkspace(run.socket, repoRoot, options.scenario, run);
  run.workspace = workspace;
  run.threadId = await createLiveThread(run.socket, workspace, options, run.proofDeadline);
  trackLiveThread(run, run.threadId);
  run.report.thread = fingerprint(run.threadId);
  const subscription = await subscribeToLiveThread(run.socket, run.threadId, run.proofDeadline);
  run.report.subscription = subscription;
  if (subscription.hydrationRequired) {
    throw actionable("The retained event journal requires hydration for the created thread", "Run bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs runtime inspect, then retry live verification after hydration is available.");
  }
}

async function createLiveThread(socket, workspace, options, deadline) {
  const created = await socket.rpc("agent.createAndSend", {
    workspaceId: workspace.id,
    content: FIXED_PROMPTS[options.scenario],
    model: options.model,
    provider: options.provider,
    mode: "direct",
    branch: resolveOptionalBranch(workspace.path),
    // devin-permission needs a prompting access mode; every other scenario runs
    // bypass. `accept-edits` is used because live sessions do not advertise `normal`.
    ...(options.scenario === "devin-permission"
      ? { permissionMode: "supervised", devinMode: "accept-edits" }
      : { permissionMode: "full" }),
  }, deadline);
  if (typeof created?.id === "string" && created.id.length > 0) return created.id;
  throw actionable("agent.createAndSend did not return a thread ID", "Run bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs runtime diagnostics, then inspect the server response.");
}

async function subscribeToLiveThread(socket, threadId, deadline) {
  const subscription = await socket.rpc("push.setThreadSubscriptions", {
    threadIds: [threadId],
    cursors: { [threadId]: 0 },
  }, deadline);
  return summarizeSubscription(subscription, threadId);
}

function trackLiveThread(run, threadId) {
  if (run.ownedThreadIds.includes(threadId)) return;
  run.ownedThreadIds.push(threadId);
  run.eventsByThread.set(threadId, []);
}

async function proveLiveScenario(repoRoot, scenario, run) {
  if (scenario === "devin-permission") return proveDevinPermission(run);
  if (scenario === "completion") return proveCompletion(run);
  if (scenario === "subagent") return proveSubagent(run);
  if (scenario === "opencode-resume") return proveOpenCodeResume(repoRoot, run);
  if (scenario === "opencode-attach") return proveOpenCodeAttach(repoRoot, run);
  return proveStop(run);
}

/** Selects the fixture workspace or creates the owned OpenCode resume workspace. */
export async function findLiveWorkspace(socket, repoRoot, scenario, run) {
  if (scenario === "opencode-resume") return createOpenCodeResumeWorkspace(socket, repoRoot, run);
  const fixtureRepo = getRuntimePaths(repoRoot).fixtureRepoDir;
  const workspaces = await socket.rpc("workspace.list", {});
  const workspace = Array.isArray(workspaces)
    ? workspaces.find((candidate) => candidate && pathsMatch(candidate.path, fixtureRepo))
    : null;
  if (workspace) return workspace;
  throw actionable(
    "The disposable fixture workspace is not registered",
    "Restart this worktree runtime with bun run --shell system agent:down and bun run --shell system agent:up.",
  );
}

async function proveSubagent(run) {
  const lifecycle = observeSubagentLifecycle(run);
  await requireTerminalEvent(run.report, run.proofDeadline);
  await requireDurableAssistant(run.socket, run.threadId, run.report, run.proofDeadline);
  await lifecycle;
}

async function observeSubagentLifecycle(run) {
  let childThreadId = null;
  const verified = await waitForAsync(async () => {
    const roster = await run.socket.rpc("subagent.roster", {
      owningParentThreadId: run.threadId,
    }, run.proofDeadline);
    const children = Array.isArray(roster?.entries) ? roster.entries.filter((row) => row?.childThreadId) : [];
    if (children.some((row) => row.status === "running")) run.report.subagentActiveSeen = true;
    const child = children.find((row) => row.status === "done");
    if (!child) return false;
    childThreadId = child.childThreadId;
    return recordSubagentChildReport(run, child);
  }, run.proofDeadline);
  if (verified) return;
  throw actionable(
    `The Codex subagent workflow was incomplete${childThreadId ? " for the recorded child" : ""}`,
    "Inspect the redacted receipt, Codex protocol trace, and subagent roster before retrying with Terra.",
  );
}

async function recordSubagentChildReport(run, child) {
  run.report.subagentCompleted = true;
  run.report.subagentTaskRetained = hasDescriptiveSubagentTask(child);
  const conversation = await run.socket.rpc("conversation.page", { threadId: child.childThreadId, limit: 100 }, run.proofDeadline);
  run.report.subagentParentMessageRetained = hasMessageText(
    conversation,
    "user",
    "VERIFY_SUBAGENT_PARENT_TASK",
  );
  run.report.subagentMessageRetained = hasAssistantText(conversation, "VERIFY_SUBAGENT_CHILD_MESSAGE");
  if (!run.report.subagentParentMessageRetained) {
    // The V2 subAgentActivity spawn never carries the delegated prompt, so no
    // child user message can be synthesized. Require retention only when the
    // delegation call itself carried the prompt (V1 collabAgentToolCall).
    run.report.subagentParentMessagePromptAbsent = !(await delegationPromptCarried(run, child.childThreadId));
  }
  return run.report.subagentActiveSeen
    && run.report.subagentTaskRetained
    && (run.report.subagentParentMessageRetained || run.report.subagentParentMessagePromptAbsent)
    && run.report.subagentMessageRetained;
}

function hasDescriptiveSubagentTask(child) {
  if (typeof child?.title !== "string") return false;
  const task = child.title.trim().toLowerCase();
  const identity = typeof child.subagentType === "string" ? child.subagentType.trim().toLowerCase() : "subagent";
  return task.includes("verify") && task !== identity && task !== "subagent";
}

async function proveCompletion(run) {
  await requireTerminalEvent(run.report, run.proofDeadline);
  await requireDurableAssistant(run.socket, run.threadId, run.report, run.proofDeadline);
}

/**
 * Drives a supervised Devin turn into a real permission prompt, answers it with
 * the project-scoped always-allow option, then records which `.devin/` config
 * file the CLI wrote so the adapter's allow_always target is verified live.
 */
async function proveDevinPermission(run) {
  const devinDir = NodePath.join(run.workspace.path, ".devin");
  const existedBefore = NodeFS.existsSync(devinDir);
  const filesBefore = existedBefore ? NodeFS.readdirSync(devinDir) : [];
  const proof = {
    requestSeen: false,
    pickedOptionId: null,
    allowAlwaysConfigFile: null,
    allowAlwaysGrantRemoved: false,
  };
  run.report.devinPermission = proof;
  try {
    const request = await waitFor(() => findPermissionRequest(run), run.proofDeadline);
    if (!request) {
      throw actionable("No permission.request arrived before the live deadline", "Inspect the redacted receipt; Devin may not prompt for this prompt's tools in supervised mode.");
    }
    proof.requestSeen = true;
    const option = pickAllowAlwaysOption(request.options);
    if (!option) {
      throw actionable("The permission request offered no project-scoped allow-always option", "Inspect the request options in the redacted receipt, then update the adapter's option table.");
    }
    proof.pickedOptionId = option.id;
    await run.socket.rpc("permission.respond", {
      requestId: request.requestId,
      decision: "allow",
      optionId: option.id,
    }, run.proofDeadline);
    await requireTerminalEvent(run.report, run.proofDeadline);
    await requireDurableAssistant(run.socket, run.threadId, run.report, run.proofDeadline);
    proof.allowAlwaysConfigFile = findAllowAlwaysConfigFile(devinDir, filesBefore);
  } finally {
    proof.allowAlwaysGrantRemoved = removeVerifierAllowAlwaysGrant(devinDir, filesBefore, existedBefore);
  }
  if (!proof.allowAlwaysConfigFile) {
    throw actionable("Devin wrote no project-scoped allow-always config file", "Inspect the session worktree's .devin directory; the adapter docs assume config.local.json.");
  }
}

function findPermissionRequest(run) {
  const events = run.eventsByThread.get(run.threadId) ?? [];
  const found = events.find((event) => event.kind === "permission");
  return found ? { requestId: found.requestId, options: found.options ?? [] } : null;
}

/**
 * Picks the project-scoped always-allow option. Session and global grants share
 * the `allow_always` kind, so only the literal `allow_always` id targets the
 * project config file.
 */
function pickAllowAlwaysOption(options) {
  return options.find((option) => option?.id === "allow_always") ?? null;
}

/** Reports which .devin config file appeared after the always-allow decision. */
function findAllowAlwaysConfigFile(devinDir, filesBefore) {
  if (!NodeFS.existsSync(devinDir)) return null;
  const filesAfter = NodeFS.readdirSync(devinDir);
  return filesAfter.find((name) => !filesBefore.includes(name) && name.endsWith(".json")) ?? null;
}

/** Removes the allow-always grant the proof created, restoring prior state. */
function removeVerifierAllowAlwaysGrant(devinDir, filesBefore, existedBefore) {
  if (!NodeFS.existsSync(devinDir)) return true;
  try {
    for (const name of NodeFS.readdirSync(devinDir)) {
      if (!filesBefore.includes(name)) NodeFS.rmSync(NodePath.join(devinDir, name), { force: true });
    }
    if (!existedBefore && NodeFS.readdirSync(devinDir).length === 0) NodeFS.rmdirSync(devinDir);
    return true;
  } catch {
    return false;
  }
}

async function proveOpenCodeResume(repoRoot, run) {
  const workspace = run.workspace;
  if (!workspace) throw new Error("OpenCode resume workspace is unavailable");
  const primaryThreadId = run.threadId;
  const primaryInitialOutcome = await requireThreadCompletion(run, primaryThreadId, 0, run.proofDeadline);
  await requireDurableAssistant(run.socket, primaryThreadId, run.report, run.proofDeadline);
  const primaryInitialSession = await requireOpenCodeSessionId(run.socket, workspace.id, primaryThreadId, run.proofDeadline);
  const otherThreadId = await createLiveThread(run.socket, workspace, run.report, run.proofDeadline);
  trackLiveThread(run, otherThreadId);
  await subscribeToLiveThreads(run.socket, run.ownedThreadIds, run.proofDeadline);
  const otherInitialOutcome = await requireThreadCompletion(run, otherThreadId, 0, run.proofDeadline);
  const otherInitialSession = await requireOpenCodeSessionId(run.socket, workspace.id, otherThreadId, run.proofDeadline);

  const resume = {
    initialCompletion: primaryInitialOutcome !== null,
    otherInitialCompletion: otherInitialOutcome !== null,
    runtimeRestarted: false,
    resumedSameSession: false,
    deletedUpstreamSession: false,
    recreatedNoticeSeen: false,
    recreatedSessionChanged: false,
    otherThreadSessionRetained: false,
  };
  run.report.opencodeResume = resume;

  await restartLiveRuntime(repoRoot, run);
  resume.runtimeRestarted = true;
  const primaryResumeStart = liveEventCount(run, primaryThreadId);
  await sendLiveMessage(run.socket, primaryThreadId, run.proofDeadline, run.report);
  await requireThreadCompletion(run, primaryThreadId, primaryResumeStart, run.proofDeadline);
  const primaryResumedSession = await requireOpenCodeSessionId(run.socket, workspace.id, primaryThreadId, run.proofDeadline);
  resume.resumedSameSession = primaryResumedSession === primaryInitialSession;

  await deleteOwnedOpenCodeSession(repoRoot, otherInitialSession);
  resume.deletedUpstreamSession = true;
  const otherRecreatedStart = liveEventCount(run, otherThreadId);
  await sendLiveMessage(run.socket, otherThreadId, run.proofDeadline, run.report);
  await requireThreadCompletion(run, otherThreadId, otherRecreatedStart, run.proofDeadline);
  const otherRecreatedSession = await requireOpenCodeSessionId(run.socket, workspace.id, otherThreadId, run.proofDeadline);
  const primaryFinalSession = await requireOpenCodeSessionId(run.socket, workspace.id, primaryThreadId, run.proofDeadline);
  const recreatedEvents = liveEventsAfter(run, otherThreadId, otherRecreatedStart);
  resume.recreatedNoticeSeen = recreatedEvents.some(isOpenCodeSessionInvalidatedEvent);
  resume.recreatedSessionChanged = otherRecreatedSession !== otherInitialSession;
  resume.otherThreadSessionRetained = primaryFinalSession === primaryInitialSession;

  if (resume.resumedSameSession
    && resume.recreatedNoticeSeen
    && resume.recreatedSessionChanged
    && resume.otherThreadSessionRetained) return;
  throw actionable(
    "The OpenCode restart, recreated-session, or thread-isolation proof did not complete",
    "Inspect the redacted receipt, then retry with an authenticated OpenCode account.",
  );
}

/** Creates the redacted attach receipt block; every assertion starts unproven. */
export function createOpenCodeAttachReport(upstream) {
  return {
    upstream,
    assertions: {
      turnCompletedWithDurableAssistant: false,
      sessionVisibleToSecondClient: false,
      sessionDirectoryMatchesThreadCwd: false,
      serveSurvivedRuntimeRestart: false,
    },
    cleanup: { serveUrlRestored: null, externalServeStopped: null, tempDirectoryRemoved: null },
  };
}

/** True only when every attach assertion passed. */
export function openCodeAttachPassed(report) {
  return Boolean(report) && Object.values(report.assertions).every((value) => value === true);
}

function openCodeServeUrlFromSettings(settings, method) {
  const serveUrl = settings?.provider?.opencode?.serveUrl;
  if (typeof serveUrl === "string") return serveUrl;
  throw actionable(`${method} returned no provider.opencode.serveUrl`, "Rebuild and restart this worktree runtime with bun run agent:setup and bun run --shell system agent:up, then retry the attach proof.");
}

/** Spawns the owned external serve and points provider.opencode.serveUrl at it before the thread exists. */
async function prepareOpenCodeAttach(socket, options, run) {
  if (options.scenario !== "opencode-attach") return;
  const settings = await socket.rpc("settings.get", {});
  // A disabled provider fails createAndSend server-side, which the harness would only see as a silent 120-second timeout.
  if (settings?.provider?.enabled?.opencode !== true) {
    throw actionable("OpenCode is disabled in this runtime", "Enable OpenCode in Settings > Providers, then retry the attach proof.");
  }
  const priorServeUrl = openCodeServeUrlFromSettings(settings, "settings.get");
  const binaryVersion = readOpenCodeBinaryVersion();
  run.opencodeServe = await startOwnedOpenCodeServe({ env: childCommandEnvironment() });
  run.report.opencodeAttach = createOpenCodeAttachReport({ binaryVersion, serverVersion: run.opencodeServe.version, sdk: OPENCODE_SDK_LABEL });
  run.opencodePriorServeUrl = priorServeUrl;
  const updated = await socket.rpc("settings.update", { provider: { opencode: { serveUrl: run.opencodeServe.url } } });
  if (openCodeServeUrlFromSettings(updated, "settings.update") === run.opencodeServe.url) return;
  throw actionable("settings.update did not store the external OpenCode serve URL", "Inspect the OpenCode serveUrl setting contract, then retry the attach proof.");
}

async function proveOpenCodeAttach(repoRoot, run) {
  const attach = run.report.opencodeAttach;
  const serve = run.opencodeServe;
  await proveCompletion(run);
  attach.assertions.turnCompletedWithDurableAssistant = true;
  const sessionId = await requireOpenCodeSessionId(run.socket, run.workspace.id, run.threadId, run.proofDeadline);
  const threadCwd = run.workspace.path;
  const session = findOpenCodeSession(await listOpenCodeSessions(serve.url, threadCwd), sessionId, threadCwd, pathsMatch);
  attach.assertions.sessionVisibleToSecondClient = session.visible;
  attach.assertions.sessionDirectoryMatchesThreadCwd = session.directoryMatches;
  await restartLiveRuntime(repoRoot, run);
  const serverVersionAfterRestart = await fetchOpenCodeHealth(serve.url).catch(() => null);
  attach.assertions.serveSurvivedRuntimeRestart = isProcessAlive(serve.pid) && serverVersionAfterRestart === attach.upstream.serverVersion;
  if (openCodeAttachPassed(attach)) return;
  throw actionable(
    "The OpenCode attach turn, second-client session listing, directory routing, or restart survival proof did not pass",
    "Inspect opencodeAttach.assertions in the redacted receipt, then retry with an authenticated OpenCode account.",
  );
}

/** Restores the serveUrl captured before the proof whenever this proof may have changed it. */
async function restoreOpenCodeServeUrl(run) {
  if (run.opencodePriorServeUrl === null || !run.report.opencodeAttach) return;
  const cleanup = run.report.opencodeAttach.cleanup;
  try {
    if (!run.socket) throw actionable("No runtime socket was available to restore provider.opencode.serveUrl", "Set the OpenCode serve URL back in Mcode Settings.");
    const updated = await run.socket.rpc("settings.update", { provider: { opencode: { serveUrl: run.opencodePriorServeUrl } } });
    cleanup.serveUrlRestored = openCodeServeUrlFromSettings(updated, "settings.update") === run.opencodePriorServeUrl;
    if (!cleanup.serveUrlRestored) run.report.cleanup.failure ??= safeError(actionable("settings.update did not restore the prior OpenCode serve URL", "Set the OpenCode serve URL back in Mcode Settings."));
  } catch (error) {
    cleanup.serveUrlRestored = false;
    run.report.cleanup.failure ??= safeError(error);
  }
}

/** Stops only the serve process tree this proof spawned and removes its temp directory. */
async function stopOpenCodeAttachServe(run) {
  if (!run.opencodeServe) return;
  const stopped = await stopOwnedOpenCodeServe(run.opencodeServe);
  run.opencodeServe = null;
  if (run.report.opencodeAttach) {
    run.report.opencodeAttach.cleanup.externalServeStopped = stopped.stopped;
    run.report.opencodeAttach.cleanup.tempDirectoryRemoved = stopped.tempDirectoryRemoved;
  }
  if (!stopped.stopped || !stopped.tempDirectoryRemoved) {
    run.report.cleanup.failure ??= safeError(actionable("The verifier-owned opencode serve did not stop or its temp directory remains", "Stop only the PID this proof spawned, then remove its mcode-verify-opencode-serve temp directory."));
  }
}

async function createOpenCodeResumeWorkspace(socket, repoRoot, run) {
  const name = `${OPENCODE_RESUME_WORKSPACE_NAME} ${fileStamp()}`;
  const created = await socket.rpc("workspace.create", { name, path: repoRoot }, run.proofDeadline);
  const workspace = created?.ok ? created.workspace : null;
  if (typeof workspace?.id !== "string" || workspace.id.length === 0 || workspace.name !== name || !pathsMatch(workspace.path, repoRoot)) {
    throw actionable("workspace.create did not return the owned OpenCode resume workspace", "Run runtime diagnostics, then remove the named verification workspace before retrying.");
  }
  run.ownedWorkspaceId = workspace.id;
  return workspace;
}

async function sendLiveMessage(socket, threadId, deadline, { model, provider }) {
  await socket.rpc("agent.send", {
    threadId,
    content: FIXED_PROMPTS.completion,
    model,
    provider,
    permissionMode: "full",
  }, deadline);
}

async function requireThreadCompletion(run, threadId, startAt, deadline) {
  const outcome = await waitFor(() => findCompletionOutcome(liveEventsAfter(run, threadId, startAt)), deadline);
  if (!outcome) {
    throw actionable("No terminal provider event arrived before the live deadline", "Inspect the redacted receipt, then retry with an available model.");
  }
  if (!outcome.succeeded) {
    throw actionable(`The target thread ended with ${outcome.label} before successful completion`, "Inspect the redacted receipt, then retry with an available model.");
  }
  return outcome.label;
}

function liveEventCount(run, threadId) {
  return run.eventsByThread.get(threadId)?.length ?? 0;
}

function liveEventsAfter(run, threadId, startAt) {
  return (run.eventsByThread.get(threadId) ?? []).slice(startAt);
}

async function requireOpenCodeSessionId(socket, workspaceId, threadId, deadline) {
  let sessionId = null;
  const found = await waitForAsync(async () => {
    const threads = await listWorkspaceThreads(socket, workspaceId, deadline);
    const thread = Array.isArray(threads) ? threads.find((candidate) => candidate?.id === threadId) : null;
    if (typeof thread?.sdk_session_id !== "string" || !thread.sdk_session_id.startsWith("ses_")) return false;
    sessionId = thread.sdk_session_id;
    return true;
  }, deadline);
  if (found && sessionId) return sessionId;
  throw actionable("The OpenCode thread did not persist its upstream session ID", "Inspect the redacted receipt, then retry with an authenticated OpenCode account.");
}

async function restartLiveRuntime(repoRoot, run) {
  await run.socket?.close();
  run.socket = null;
  await runWorktreeRuntimeCommand(repoRoot, "agent:down");
  await runWorktreeRuntimeCommand(repoRoot, "agent:up");
  // agent:up returns once it writes ports.json, before the server answers health.
  // A loaded host has measured past agent:ready's fixed 30-second CLI budget, so
  // readiness shares the proof deadline instead.
  const { agentReady } = await import("../../../../scripts/agent/agent-ready.mjs");
  await agentReady(repoRoot, { timeoutMs: Math.max(HEALTH_TIMEOUT_MS, run.proofDeadline - Date.now()) });
  await health(repoRoot);
  run.socket = await openSocket(repoRoot, readRuntime(repoRoot), (push) => recordPush(run, push));
  const subscription = await run.socket.rpc("push.setThreadSubscriptions", {
    threadIds: run.ownedThreadIds,
    cursors: Object.fromEntries(run.ownedThreadIds.map((threadId) => [threadId, 0])),
  }, run.proofDeadline);
  const hydrationRequired = Array.isArray(subscription?.hydrationRequiredThreadIds)
    && subscription.hydrationRequiredThreadIds.some((threadId) => run.ownedThreadIds.includes(threadId));
  if (!hydrationRequired) return;
  throw actionable("The restarted runtime requires hydration for an OpenCode proof thread", "Run runtime inspect, then retry the OpenCode proof.");
}

async function runWorktreeRuntimeCommand(repoRoot, script) {
  const child = Bun.spawn({
    cmd: ["bun", "run", "--shell", "system", script],
    cwd: repoRoot,
    env: childCommandEnvironment(),
    stdout: "ignore",
    stderr: "ignore",
  });
  if (await child.exited === 0) return;
  throw actionable(`${script} failed for this worktree runtime`, "Run runtime health, then retry the OpenCode proof.");
}

async function deleteOwnedOpenCodeSession(repoRoot, sessionId) {
  const child = Bun.spawn({
    cmd: ["opencode", "session", "delete", sessionId],
    cwd: repoRoot,
    env: childCommandEnvironment(),
    stdout: "ignore",
    stderr: "ignore",
  });
  if (await child.exited === 0) return;
  throw actionable("OpenCode did not delete the verifier-owned upstream session", "Inspect the OpenCode CLI login, then retry the OpenCode resume proof.");
}

async function subscribeToLiveThreads(socket, threadIds, deadline) {
  await socket.rpc("push.setThreadSubscriptions", {
    threadIds,
    cursors: Object.fromEntries(threadIds.map((threadId) => [threadId, 0])),
  }, deadline);
}

async function requireTerminalEvent(report, deadline) {
  const outcome = await waitFor(() => findCompletionOutcome(report.events), deadline);
  if (!outcome) {
    throw actionable("No terminal provider event arrived before the 120-second live deadline", "Run bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs runtime diagnostics, then inspect the receipt and retry with an available model.");
  }
  if (!outcome.succeeded) {
    throw actionable(`The target thread ended with ${outcome.label} before successful completion`, "Inspect the redacted receipt and provider availability, then retry with an available model.");
  }
  report.terminalEvent = outcome.label;
}

function findCompletionOutcome(events) {
  for (const event of events) {
    const outcome = event.kind === "agent" ? agentEventOutcome(event) : statusEventOutcome(event);
    if (outcome) return outcome;
  }
  return null;
}

function agentEventOutcome(event) {
  if (event.type === "turnComplete") return { succeeded: true, label: event.type };
  // A stopped turn publishes only `ended`, so its outcome decides success.
  if (event.type === "ended") {
    return isCompletedOutcome(event.outcome) ? { succeeded: true, label: event.type } : { succeeded: false, label: event.outcome };
  }
  if (event.type === "error") return { succeeded: false, label: "error" };
  return null;
}

function statusEventOutcome(event) {
  if (event.kind === "status" && ["errored", "cancelled", "interrupted", "paused"].includes(event.status)) {
    return { succeeded: false, label: event.status };
  }
  return null;
}

async function requireDurableAssistant(socket, threadId, report, deadline) {
  const durable = await waitForAsync(async () => {
    const [page, messages] = await Promise.all([
      socket.rpc("conversation.page", { threadId, limit: 100 }, deadline),
      socket.rpc("message.list", { threadId, limit: 100 }, deadline),
    ]);
    report.conversationAssistant ||= hasDurableAssistant(page);
    report.messageAssistant ||= hasDurableAssistant(messages);
    return report.conversationAssistant && report.messageAssistant;
  }, deadline);
  if (durable) return;
  throw actionable("Durable assistant data did not appear through both conversation.page and message.list before the 120-second live deadline", "Run bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs runtime diagnostics, then inspect the receipt and retry completion.");
}

async function proveStop(run) {
  await requireTurnStarted(run.report, run.proofDeadline);
  run.report.stopResults = await Promise.all([
    run.socket.rpc("agent.stop", { threadId: run.threadId }, run.proofDeadline),
    run.socket.rpc("agent.stop", { threadId: run.threadId }, run.proofDeadline),
  ]);
  run.report.sharedStopResult = hasSharedStopResult(run.report.stopResults, run.threadId);
  if (!run.report.sharedStopResult) {
    throw actionable("Concurrent agent.stop calls did not return one shared cancelled outcome", "Run bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs runtime diagnostics, then inspect the receipt and retry stop verification.");
  }
  await requireStopOutcomesAgree(run);
  await requireCancelledRuntimeState(run.socket, run.threadId, run.report, run.proofDeadline);
}

async function requireTurnStarted(report, deadline) {
  const started = await waitFor(() => report.events.some((event) => event.kind === "agent" && event.type === "turnStarted"), deadline);
  if (started) return;
  throw actionable("No turnStarted event arrived before the 120-second live deadline", "Run bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs runtime diagnostics, then inspect the receipt and retry stop verification.");
}

async function requireStopOutcomesAgree(run) {
  const turnExecutionId = cancelledStopResult(run.report.stopResults, run.threadId).turnExecutionId;
  let storedOutcome;
  const agreed = await waitForAsync(async () => {
    const recovery = await run.socket.rpc("push.setThreadSubscriptions", {
      threadIds: run.ownedThreadIds,
      revisions: Object.fromEntries(run.ownedThreadIds.map((threadId) => [threadId, {
        conversationRevision: Number.MAX_SAFE_INTEGER, rosterRevision: Number.MAX_SAFE_INTEGER,
      }])),
    }, run.proofDeadline);
    const durable = recovery.canonicalRecoveries.find((frame) => frame.threadId === run.threadId)?.durable;
    const turns = durable?.mode === "snapshot" ? Object.values(durable.snapshot.state.turns) : [];
    const turn = turns.find((candidate) => candidate.threadId === run.threadId && candidate.executionId === turnExecutionId);
    storedOutcome = turn?.ending?.outcome;
    return stopOutcomesAgree(run.report.events, turnExecutionId, storedOutcome);
  }, run.proofDeadline);
  if (agreed) return;
  const published = run.report.events.filter((event) => event.kind === "agent" && event.type === "ended"
    && event.turnExecutionId === turnExecutionId).map((event) => event.outcome ?? "missing");
  throw actionable(`Stop outcomes disagree for ${turnExecutionId}: published ${published.join(", ") || "missing"}, stored ${storedOutcome ?? "missing"}; expected both cancelled`, "Run bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs runtime diagnostics, then inspect the receipt and retry stop verification.");
}

/** Whether the stopped execution's published Ended and durable ending both say cancelled. */
export function stopOutcomesAgree(events, turnExecutionId, storedOutcome) {
  const ended = events.filter((event) => event.kind === "agent" && event.type === "ended"
    && event.turnExecutionId === turnExecutionId && event.outcome !== undefined);
  return storedOutcome === "cancelled" && ended.length > 0
    && ended.every((event) => event.outcome === "cancelled");
}

function isCompletedOutcome(outcome) {
  return outcome === undefined || outcome === "completed";
}

/** Whether two concurrent agent.stop results describe one cancelled stop of the same execution. */
export function hasSharedStopResult(stopResults, threadId) {
  if (!Array.isArray(stopResults) || stopResults.length !== 2) return false;
  const cancelled = cancelledStopResult(stopResults, threadId);
  return cancelled !== null
    && stopResults.every((result) => isSharedStopPeer(result, cancelled, threadId) || isTerminalStopPeer(result, cancelled, threadId));
}

// The server shares one in-flight stop per thread, so a caller that arrives while it runs
// receives its own copy of the same cancelled result.
function isSharedStopPeer(result, cancelled, threadId) {
  return isCancelledStopResult(result, threadId) && result.turnExecutionId === cancelled.turnExecutionId;
}

function cancelledStopResult(stopResults, threadId) {
  if (!Array.isArray(stopResults)) return null;
  return stopResults.find((result) => isCancelledStopResult(result, threadId)) ?? null;
}

// A caller that arrives after the shared stop settles observes the execution as already terminal.
function isTerminalStopPeer(result, cancelled, threadId) {
  return result?.status === "already-terminal"
    && result.threadId === threadId
    && result.turnExecutionId === cancelled.turnExecutionId
    && result.snapshot?.phase === "cancelled";
}

function isCancelledStopResult(result, threadId) {
  return result?.status === "cancelled"
    && result.threadId === threadId
    && typeof result.turnExecutionId === "string"
    && result.turnExecutionId.length > 0
    && result.snapshot?.phase === "cancelled"
    && result.snapshot.turnExecutionId === result.turnExecutionId;
}

async function requireCancelledRuntimeState(socket, threadId, report, deadline) {
  const turnExecutionId = cancelledStopResult(report.stopResults, threadId).turnExecutionId;
  const verified = await waitForAsync(async () => {
    const [activeCount, snapshots] = await Promise.all([
      socket.rpc("agent.activeCount", {}, deadline),
      socket.rpc("agent.listRunning", {}, deadline),
    ]);
    const activeCountCleared = activeCount === 0;
    const cancelledSnapshotRetained = Array.isArray(snapshots) && snapshots.some((snapshot) => (
      snapshot?.threadId === threadId
      && snapshot.turnExecutionId === turnExecutionId
      && snapshot.phase === "cancelled"
    ));
    report.activeCountCleared ||= activeCountCleared;
    report.cancelledSnapshotRetained ||= cancelledSnapshotRetained;
    return activeCountCleared && cancelledSnapshotRetained;
  }, deadline);
  if (verified) return;
  throw actionable("The stopped turn did not clear agent.activeCount while retaining its matching cancelled snapshot before the 120-second live deadline", "Run bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs runtime diagnostics, then inspect teardown and retry stop verification.");
}

async function disposeLiveRun(run, keepThread) {
  try {
    await deleteLiveThread(run, keepThread);
    await deleteLiveWorkspace(run, keepThread);
    await restoreDevinAfterLive(run);
    await restoreOpenCodeServeUrl(run);
  } finally {
    if (run.socket) await run.socket.close();
    await stopOpenCodeAttachServe(run);
  }
}

function devinEnabledFromSettings(settings, method) {
  const enabled = settings?.provider?.enabled?.devin;
  if (typeof enabled === "boolean") return enabled;
  throw new Error(`${method} returned an invalid Devin enabled state`);
}

/** Enables Devin for a live proof only with explicit consent and records a restore handle. */
async function prepareDevinForLive(socket, options, run) {
  if (options.provider !== "devin") return;
  const enabled = devinEnabledFromSettings(await socket.rpc("settings.get", {}), "settings.get");
  run.report.devinOriginalEnabled = enabled;
  if (enabled) return;
  if (!options.allowEnableDevin) {
    throw actionable("Devin is disabled in this runtime", "Pass --allow-enable-devin to enable it temporarily; the verifier restores the original setting after the proof.");
  }
  const updated = await socket.rpc("settings.update", { provider: { enabled: { devin: true } } });
  if (!devinEnabledFromSettings(updated, "settings.update")) {
    throw new Error("settings.update did not enable Devin for live verification");
  }
  run.report.devinRestorePending = true;
}

/** Records the modes Devin advertised over provider.listModes; never fails the run. */
async function recordDevinModes(run) {
  if (!run.socket) return;
  try {
    run.report.devinAdvertisedModes = await run.socket.rpc("provider.listModes", { providerId: "devin" });
  } catch {
    run.report.devinAdvertisedModes = null;
  }
}

/** Restores Devin's disabled state only when this proof enabled it. */
async function restoreDevinAfterLive(run) {
  if (!run.report.devinRestorePending || !run.socket) return;
  try {
    const updated = await run.socket.rpc("settings.update", { provider: { enabled: { devin: false } } });
    run.report.cleanup.devinRestored = devinEnabledFromSettings(updated, "settings.update") === false;
    if (!run.report.cleanup.devinRestored) {
      run.report.cleanup.failure ??= safeError(actionable("settings.update did not restore Devin to its original disabled state", "Re-disable Devin in Mcode Settings, then inspect the retained receipt."));
    }
  } catch (error) {
    run.report.cleanup.devinRestored = false;
    run.report.cleanup.failure ??= safeError(error);
  }
  run.report.devinRestorePending = false;
}

async function deleteLiveThread(run, keepThread) {
  if (!run.threadId || !run.socket || keepThread) return;
  run.report.cleanup.attempted = true;
  let deletedEveryThread = true;
  for (const threadId of run.ownedThreadIds) {
    try {
      const deleted = await run.socket.rpc("thread.delete", { threadId, cleanupWorktree: false });
      if (deleted === true) continue;
      deletedEveryThread = false;
      run.report.cleanup.failure ??= safeError(actionable("thread.delete did not confirm deletion of a harness-created thread", "Inspect the retained thread in Mcode, then delete it before you retry live verification."));
    } catch (error) {
      deletedEveryThread = false;
      run.report.cleanup.failure ??= safeError(error);
    }
  }
  run.report.cleanup.deleted = deletedEveryThread;
}

export async function deleteLiveWorkspace(run, keepThread) {
  if (!run.ownedWorkspaceId || !run.socket || keepThread) return;
  try {
    const deleted = await run.socket.rpc("workspace.forceDelete", { id: run.ownedWorkspaceId });
    run.report.cleanup.workspaceDeleted = deleted === true;
    if (deleted !== true) run.report.cleanup.failure ??= safeError(actionable("workspace.forceDelete did not confirm deletion of the OpenCode resume workspace", "Inspect the named verification workspace in Mcode before retrying."));
  } catch (error) {
    run.report.cleanup.workspaceDeleted = false;
    run.report.cleanup.failure ??= safeError(error);
  }
}

function writeLiveArtifacts(repoRoot, artifacts, report) {
  const receipt = redactReceipt(report);
  NodeFS.writeFileSync(artifacts.receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
  NodeFS.writeFileSync(artifacts.timelinePath, renderTimeline(receipt), "utf8");
  const output = {
    ...receipt,
    receiptPath: relativeTo(repoRoot, artifacts.receiptPath),
    timelinePath: relativeTo(repoRoot, artifacts.timelinePath),
  };
  return { exitCode: receipt.ok ? 0 : 1, output };
}

function recordPush(run, push) {
  const threadId = push?.data?.threadId;
  if (typeof threadId !== "string" || !run.ownedThreadIds.includes(threadId)) return;
  const events = run.eventsByThread.get(threadId);
  if (!events) return;
  for (const event of liveEventsFromPush(run, push)) {
    events.push(event);
    if (!includeInReceipt(run, threadId, event)) continue;
    run.report.events.push(event);
    if (run.report.events.length > 400) run.report.events.splice(0, run.report.events.length - 400);
  }
}

function liveEventsFromPush(run, push) {
  if (push.channel === "agent.canonical") {
    // Saved and recovery frames repeat accepted events, and a restarted runtime
    // replays them from cursor 0, so one event ID records only once per run.
    const unseen = canonicalFrameToLiveEvents(push.data).filter((event) => !run.seenCanonicalEventIds.has(event.eventId));
    for (const event of unseen) run.seenCanonicalEventIds.add(event.eventId);
    return unseen.map((event) => ({
      kind: "agent",
      type: event.type,
      turnExecutionId: event.turnExecutionId,
      subtype: event.subtype === OPENCODE_SESSION_INVALIDATED_SUBTYPE ? event.subtype : undefined,
      outcome: event.outcome,
      elapsedMs: Date.now(),
    }));
  }
  const event = liveEventFromPush(push);
  return event ? [event] : [];
}

/**
 * Reads the renderer-facing agent events that one `agent.canonical` frame publishes.
 * Each record keeps the envelope's event ID so callers can drop the repeats that
 * saved and recovery frames carry. Frames mirrored to a child subscriber
 * (`ownerThreadId` set) and publications routed to another thread or execution
 * are skipped, matching the web client's publication route.
 */
export function canonicalFrameToLiveEvents(frame) {
  if (!frame || typeof frame !== "object" || frame.ownerThreadId !== undefined) return [];
  return canonicalFrameEnvelopes(frame).flatMap((envelope) => {
    const event = routedPublication(envelope, frame.threadId);
    if (!event) return [];
    return [{
      eventId: envelope.eventId,
      threadId: event.threadId,
      type: event.type,
      ...optionalString("subtype", event.subtype),
      ...optionalString("outcome", event.outcome),
      ...optionalString("turnExecutionId", event.turnExecutionId),
    }];
  });
}

function canonicalFrameEnvelopes(frame) {
  if (frame.phase !== "recovery") return frame.events ?? [];
  const durable = frame.durable?.mode === "delta" ? frame.durable.events : [];
  return [...durable, ...(frame.retained ?? [])];
}

function routedPublication(envelope, threadId) {
  const event = envelope?.payload?.type === "publication.recorded" ? envelope.payload.event : null;
  if (typeof event?.type !== "string" || event.threadId !== threadId) return null;
  return publicationMatchesRoute(event, envelope.routing, threadId) ? event : null;
}

function publicationMatchesRoute(event, routing, threadId) {
  return routing?.threadId === threadId
    && (event.turnExecutionId === undefined || event.turnExecutionId === routing.executionId);
}

function optionalString(key, value) {
  return typeof value === "string" ? { [key]: value } : {};
}

function liveEventFromPush(push) {
  if (push.channel === "thread.status" && typeof push.data.status === "string") {
    return { kind: "status", status: push.data.status, elapsedMs: Date.now() };
  }
  if (push.channel === "permission.request" && typeof push.data.requestId === "string") {
    return {
      kind: "permission",
      requestId: push.data.requestId,
      options: summarizePermissionOptions(push.data.options),
      elapsedMs: Date.now(),
    };
  }
  return null;
}

/** Keeps only the safe identity fields of provider-native permission options. */
function summarizePermissionOptions(options) {
  if (!Array.isArray(options)) return [];
  return options.map((option) => ({
    id: typeof option?.id === "string" ? option.id : "",
    label: typeof option?.label === "string" ? option.label : "",
    kind: typeof option?.kind === "string" ? option.kind : "",
  }));
}

function includeInReceipt(run, threadId, event) {
  return threadId === run.threadId || event.subtype === OPENCODE_SESSION_INVALIDATED_SUBTYPE;
}

/** True when a recorded runtime event is the provider-neutral session reset notice. */
export function isOpenCodeSessionInvalidatedEvent(event) {
  return event?.type === "system" && event.subtype === OPENCODE_SESSION_INVALIDATED_SUBTYPE;
}

/** Whether the parent delegation record for this child carried the task prompt. */
async function delegationPromptCarried(run, childThreadId) {
  const page = await run.socket.rpc("conversation.page", { threadId: run.threadId, limit: 100 }, run.proofDeadline);
  const messages = Array.isArray(page?.messages) ? page.messages : [];
  const childKey = `mcode:subagent:v1:child:${childThreadId}`;
  for (const message of messages) {
    if (!message?.id) continue;
    const records = await run.socket.rpc("toolCallRecord.list", { messageId: message.id }, run.proofDeadline);
    if (delegationRecordCarriesPrompt(records, childKey)) return true;
  }
  return false;
}

// The prompt lives in subagent_prompt (input.prompt, up to 4000 chars).
// input_summary only holds the truncated description line, so the marker
// can never appear there.
function delegationRecordCarriesPrompt(records, childKey) {
  for (const record of records ?? []) {
    const key = record.subagent_identity_key ?? record.subagentIdentityKey;
    if (key !== childKey) continue;
    const prompt = record.subagent_prompt ?? record.subagentPrompt ?? "";
    return typeof prompt === "string" && prompt.includes("VERIFY_SUBAGENT_PARENT_TASK");
  }
  return false;
}

function hasDurableAssistant(value) {
  return Array.isArray(value?.messages)
    && value.messages.some((message) => message?.role === "assistant"
      && typeof message.content === "string"
      && message.content.trim().length > 0);
}

function hasAssistantText(value, expectedText) {
  return hasMessageText(value, "assistant", expectedText);
}

function hasMessageText(value, role, expectedText) {
  return Array.isArray(value?.messages)
    && value.messages.some((message) => message?.role === role
      && typeof message.content === "string"
      && message.content.includes(expectedText));
}

function summarizeSubscription(subscription, threadId) {
  if (!subscription || typeof subscription !== "object" || Array.isArray(subscription)) {
    throw actionable("push.setThreadSubscriptions returned an unexpected replay result", "Run bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs runtime diagnostics, then retry live verification.");
  }
  const hydrationRequiredThreadIds = Array.isArray(subscription.hydrationRequiredThreadIds)
    ? subscription.hydrationRequiredThreadIds
    : [];
  const replayedThrough = subscription.replayedThrough && typeof subscription.replayedThrough === "object"
    ? subscription.replayedThrough[threadId]
    : null;
  const canonicalRecoveries = Array.isArray(subscription.canonicalRecoveries)
    ? subscription.canonicalRecoveries.length
    : null;
  return {
    cursor: 0,
    hydrationRequired: hydrationRequiredThreadIds.includes(threadId),
    replayedThrough: Number.isInteger(replayedThrough) ? replayedThrough : null,
    canonicalRecoveryCount: canonicalRecoveries,
  };
}

function redactReceipt(report) {
  const startedAt = report.events[0]?.elapsedMs ?? null;
  return {
    ok: report.failure === null && report.cleanup.failure === undefined,
    command: report.command,
    provider: report.provider,
    model: report.model,
    scenario: report.scenario,
    thread: report.thread ?? null,
    subscription: report.subscription,
    coverageGap: report.coverageGap,
    terminalEvent: report.terminalEvent,
    conversationAssistant: report.conversationAssistant,
    messageAssistant: report.messageAssistant,
    subagentActiveSeen: report.subagentActiveSeen,
    subagentCompleted: report.subagentCompleted,
    subagentTaskRetained: report.subagentTaskRetained,
    subagentParentMessageRetained: report.subagentParentMessageRetained,
    subagentParentMessagePromptAbsent: report.subagentParentMessagePromptAbsent,
    subagentMessageRetained: report.subagentMessageRetained,
    opencodeResume: report.opencodeResume,
    opencodeAttach: report.opencodeAttach,
    stopResults: report.stopResults.map((result) => ({ status: result?.status ?? null, phase: result?.snapshot?.phase ?? null, dispatchState: result?.dispatchState ?? null })),
    sharedStopResult: report.sharedStopResult,
    activeCountCleared: report.activeCountCleared,
    cancelledSnapshotRetained: report.cancelledSnapshotRetained,
    devinPermission: report.devinPermission,
    devinAdvertisedModes: report.devinAdvertisedModes,
    cleanup: report.cleanup,
    failure: report.failure,
    events: report.events.map((event) => ({ ...event, elapsedMs: startedAt === null ? 0 : event.elapsedMs - startedAt })),
  };
}

function renderTimeline(receipt) {
  const rows = receipt.events.map((event) => `<tr><td>${event.elapsedMs}</td><td>${escapeHtml(event.kind)}</td><td>${escapeHtml(event.type ?? event.status ?? "")}</td></tr>`).join("");
  const result = receipt.ok ? "passed" : receipt.failure ?? receipt.cleanup.failure ?? "failed";
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>Agent runtime verification timeline</title><style>body{font:14px system-ui;margin:2rem;color:#172033}table{border-collapse:collapse}td,th{border:1px solid #cbd5e1;padding:.4rem .7rem;text-align:left}code{background:#eef2ff;padding:.15rem .3rem}</style><h1>Agent runtime verification timeline</h1><p>Scenario: <code>${escapeHtml(receipt.scenario)}</code>. Provider: <code>${escapeHtml(receipt.provider)}</code>. Thread: <code>${escapeHtml(receipt.thread ?? "unavailable")}</code>.</p><p>Result: <code>${escapeHtml(result)}</code>.</p><table><thead><tr><th>Elapsed ms</th><th>Channel</th><th>Event</th></tr></thead><tbody>${rows}</tbody></table></html>`;
}

function diagnostics(repoRoot) {
  const evidenceDirectory = resolveEvidenceDirectory(repoRoot, false);
  return {
    command: "diagnostics",
    receipts: summarizeFiles(evidenceDirectory, 20),
    note: "Receipt file names, sizes, and modification times are shown. Raw receipt contents are not emitted.",
  };
}

const CONSOLE_AUDIT_SCRIPT = NodePath.join(import.meta.dirname, "console-audit.ps1");

/** A visible descendant window is a defect, so findings yield a nonzero exit. */
async function consoleAuditResult(repoRoot, parsed) {
  const audit = await consoleAudit(repoRoot, parsed);
  const ok = audit.findings.length === 0;
  return { exitCode: ok ? 0 : 1, output: { ok, ...audit } };
}

/**
 * Lists visible windows owned by descendants of this worktree's runtime
 * processes. The server is spawned console-less, so any visible window in its
 * tree means a child process spawn missed windowsHide.
 */
async function consoleAudit(repoRoot, options) {
  if (process.platform !== "win32") {
    return { command: "console-audit", skipped: "non-Windows platform", findings: [] };
  }
  const paths = getRuntimePaths(repoRoot);
  const names = options.tree === "all" ? ["server", "desktop"] : [options.tree];
  const trees = [];
  const missingPidFiles = [];
  for (const name of names) {
    const pid = readRuntimePidFile(NodePath.join(paths.pidsDir, `${name}.pid`));
    if (pid) trees.push({ name, pid });
    else missingPidFiles.push(name);
  }
  if (trees.length === 0) {
    throw actionable(
      "No runtime PID files found for the requested tree",
      "Start this worktree runtime with bun run --shell system agent:up, then retry.",
    );
  }
  const audit = await runConsoleAudit(trees.map((tree) => tree.pid), options.watchSeconds);
  return {
    command: "console-audit",
    trees,
    missingPidFiles,
    watchSeconds: options.watchSeconds,
    findings: audit.findings,
    consoleWindowSightings: audit.consoleWindowSightings,
    note: "findings are visible windows attributed to the audited tree; sightings are new console-class windows anywhere in the session, needing manual correlation",
  };
}

function readRuntimePidFile(pidFile) {
  try {
    const pid = Number(NodeFS.readFileSync(pidFile, "utf8").trim());
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

async function runConsoleAudit(rootPids, watchSeconds) {
  const args = [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-File", CONSOLE_AUDIT_SCRIPT,
    "-RootPids", rootPids.join(","),
    "-WatchSeconds", String(watchSeconds),
  ];
  const result = NodeChildProcess.spawnSync("powershell.exe", args, {
    encoding: "utf8",
    timeout: Math.max(15_000, watchSeconds * 1_000 + 15_000),
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Console audit failed: ${String(result.stderr || result.stdout).slice(0, MAX_ERROR_CHARS)}`);
  }
  const parsed = JSON.parse(result.stdout.trim() || "{}");
  return {
    findings: Array.isArray(parsed?.findings) ? parsed.findings : [],
    consoleWindowSightings: Array.isArray(parsed?.consoleWindowSightings) ? parsed.consoleWindowSightings : [],
  };
}

function cleanup(repoRoot) {
  const evidenceDirectory = resolveEvidenceDirectory(repoRoot, false);
  if (!NodeFS.existsSync(evidenceDirectory)) {
    return { command: "cleanup", removed: [], removedCount: 0, directoryRemoved: false, runtimeStopped: false, databaseReset: false };
  }
  const removed = [];
  for (const entry of NodeFS.readdirSync(evidenceDirectory, { withFileTypes: true })) {
    if (!entry.isFile() || !isRuntimeHarnessEvidenceFile(entry.name)) continue;
    const candidate = NodePath.join(evidenceDirectory, entry.name);
    NodeFS.rmSync(candidate);
    removed.push(relativeTo(repoRoot, candidate));
  }
  const directoryRemoved = NodeFS.readdirSync(evidenceDirectory).length === 0;
  if (directoryRemoved) NodeFS.rmdirSync(evidenceDirectory);
  return {
    command: "cleanup",
    removed,
    removedCount: removed.length,
    directoryRemoved,
    runtimeStopped: false,
    databaseReset: false,
  };
}

/** Return true only for evidence files the runtime verifier created. */
export function isRuntimeHarnessEvidenceFile(name) {
  const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-/;
  if (!timestamp.test(name)) return false;
  return /^(?:\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-(?:completion|stop|opencode-resume|opencode-attach)-(?:receipt\.json|timeline\.html)|\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-worktree-setup-receipt\.json|\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-(?:focused-agent-runtime|lint)\.log)$/.test(name);
}

function ensureEvidenceDirectory(repoRoot) {
  return resolveEvidenceDirectory(repoRoot, true);
}

function resolveEvidenceDirectory(repoRoot, createDirectory) {
  const runtimePaths = getRuntimePaths(repoRoot);
  const evidenceDirectory = NodePath.join(repoRoot, EVIDENCE_DIRECTORY);
  assertInsideDevDir(evidenceDirectory, runtimePaths.devDir);
  assertEvidenceComponentsAreNotLinks(runtimePaths.devDir, evidenceDirectory);
  if (!createDirectory && !NodeFS.existsSync(evidenceDirectory)) return evidenceDirectory;
  NodeFS.mkdirSync(evidenceDirectory, { recursive: true });
  assertEvidenceComponentsAreNotLinks(runtimePaths.devDir, evidenceDirectory);
  assertRealEvidenceDirectory(runtimePaths.devDir, evidenceDirectory);
  return evidenceDirectory;
}

function assertEvidenceComponentsAreNotLinks(devDirectory, evidenceDirectory) {
  const verificationDirectory = NodePath.join(devDirectory, "verification");
  for (const component of [devDirectory, verificationDirectory, evidenceDirectory]) {
    let status;
    try {
      status = NodeFS.lstatSync(component);
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") continue;
      throw error;
    }
    if (!status.isSymbolicLink()) continue;
    throw actionable(`Evidence directory component is a symbolic link or junction: ${relativePath(component)}`, "Replace the linked .dev verification path with directories inside this worktree, then retry.");
  }
}

function assertRealEvidenceDirectory(devDirectory, evidenceDirectory) {
  const realDevDirectory = NodeFS.realpathSync.native(devDirectory);
  const realEvidenceDirectory = NodeFS.realpathSync.native(evidenceDirectory);
  if (isPathInside(realEvidenceDirectory, realDevDirectory)) return;
  throw actionable("The evidence directory resolves outside the real .dev directory", "Replace the .dev verification path with directories inside this worktree, then retry.");
}

function isPathInside(candidate, directory) {
  const relative = NodePath.relative(directory, candidate);
  return relative === "" || (!relative.startsWith(`..${NodePath.sep}`) && relative !== ".." && !NodePath.isAbsolute(relative));
}

function relativePath(path) {
  return NodePath.relative(resolveRepoRoot(), path).replace(/\\/g, "/");
}

async function openSocket(repoRoot, ports, onPush = () => {}) {
  const endpoint = new URL(`ws://127.0.0.1:${ports.serverPort}/`);
  endpoint.searchParams.set("instanceToken", ports.instanceToken);
  endpoint.searchParams.set("worktree", ports.worktreeIdentity);
  return await openSocketUrl(repoRoot, endpoint, ports.seedLogin.token, onPush);
}

async function openSocketUrl(repoRoot, endpoint, token, onPush = () => {}) {
  const serverRequire = NodeModule.createRequire(NodePath.join(repoRoot, "apps", "server", "package.json"));
  const { WebSocket } = serverRequire("ws");
  const ws = new WebSocket(endpoint, { headers: { Authorization: `Bearer ${token}` } });
  const pending = new Map();
  const state = { failure: null, closing: false, counter: 0, openState: WebSocket.OPEN };
  attachSocketHandlers(ws, state, pending, onPush);
  await waitForSocketOpen(ws, state, pending);
  return createSocketClient(ws, state, pending);
}

function attachSocketHandlers(ws, state, pending, onPush) {
  ws.on("error", () => failSocket(ws, state, pending, socketFailure("The WebSocket connection failed", "Run bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs runtime health, then retry inspect or live.")));
  ws.on("close", () => {
    if (!state.closing) failSocket(ws, state, pending, socketFailure("The WebSocket closed unexpectedly", "Run bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs runtime health, then retry inspect or live."));
  });
  ws.on("message", (raw) => handleSocketMessage(ws, state, pending, onPush, raw));
}

function handleSocketMessage(ws, state, pending, onPush, raw) {
  let message;
  try { message = JSON.parse(raw.toString()); } catch { return; }
  if (message?.type === "refusal") {
    failSocket(ws, state, pending, refusalFailure(message));
    return;
  }
  if (message?.type === "push") {
    onPush(message);
    return;
  }
  settleRpcResponse(pending, message);
}

function refusalFailure(message) {
  const code = typeof message?.error?.code === "string" ? message.error.code : "UNKNOWN";
  return socketFailure(`The WebSocket attachment was refused (${code})`, "Start the runtime for this worktree, then retry inspect or live.");
}

function settleRpcResponse(pending, message) {
  const entry = pending.get(message?.id);
  if (!entry) return;
  clearTimeout(entry.timer);
  pending.delete(message.id);
  if (message.error) {
    entry.reject(actionable(`RPC ${entry.method} failed (${String(message.error.code ?? "UNKNOWN")})`, "Run bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs runtime diagnostics, then retry the command."));
    return;
  }
  entry.resolve(message.result);
}

async function waitForSocketOpen(ws, state, pending) {
  if (state.failure) throw state.failure;
  await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => {
      const error = socketFailure("The WebSocket did not connect within 15 seconds", "Run bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs runtime health, then retry inspect or live.");
      failSocket(ws, state, pending, error);
      finish(error);
    }, HEALTH_TIMEOUT_MS);
    ws.once("open", () => finish(null));
    ws.once("error", () => finish(state.failure));
    ws.once("close", () => finish(state.failure));
  });
}

function createSocketClient(ws, state, pending) {
  return {
    rpc: (method, params, deadline) => sendSocketRpc(ws, state, pending, method, params, deadline),
    sendWithoutResponse: (method, params) => sendSocketRpcWithoutResponse(ws, state, method, params),
    close: () => closeSocketClient(ws, state, pending),
  };
}

function sendSocketRpcWithoutResponse(ws, state, method, params) {
  if (state.failure) return Promise.reject(state.failure);
  if (ws.readyState !== state.openState) {
    return Promise.reject(socketFailure("The WebSocket is not open", "Run bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs runtime health, then retry the command."));
  }
  const id = `verify-${++state.counter}`;
  return new Promise((resolve, reject) => {
    ws.send(JSON.stringify({ id, method, params }), (error) => {
      if (error) reject(socketFailure(`RPC ${method} could not be sent`, "Run bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs runtime health, then retry the command."));
      else resolve();
    });
  });
}

function sendSocketRpc(ws, state, pending, method, params, deadline) {
  if (state.failure) return Promise.reject(state.failure);
  if (ws.readyState !== state.openState) {
    return Promise.reject(socketFailure("The WebSocket is not open", "Run bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs runtime health, then retry the command."));
  }
  const id = `verify-${++state.counter}`;
  const timeout = deadline === undefined ? HEALTH_TIMEOUT_MS : Math.max(1, deadline - Date.now());
  const timeoutDescription = deadline === undefined ? "within 15 seconds" : "before the live deadline";
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(actionable(`RPC ${method} did not respond ${timeoutDescription}`, "Run bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs runtime diagnostics, then retry the command."));
    }, timeout);
    pending.set(id, { method, resolve, reject, timer });
    try {
      ws.send(JSON.stringify({ id, method, params }));
    } catch {
      clearTimeout(timer);
      pending.delete(id);
      reject(socketFailure(`RPC ${method} could not be sent`, "Run bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs runtime health, then retry the command."));
    }
  });
}

function failSocket(ws, state, pending, error) {
  if (state.failure || state.closing) return;
  state.failure = error;
  rejectPendingRpc(pending, error);
  try { ws.terminate(); } catch { /* The socket can already be closed. */ }
}

function rejectPendingRpc(pending, error) {
  for (const entry of pending.values()) {
    clearTimeout(entry.timer);
    entry.reject(error);
  }
  pending.clear();
}

function closeSocketClient(ws, state, pending) {
  state.closing = true;
  rejectPendingRpc(pending, socketFailure("The WebSocket closed before the RPC completed", "Retry the command after the runtime is healthy."));
  if (ws.readyState === 3) return Promise.resolve();
  if (ws.readyState === 2) {
    ws.terminate();
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (ws.readyState !== 3) ws.terminate();
      resolve();
    }, 1_000);
    ws.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
    ws.close();
  });
}

function socketFailure(condition, action) {
  return actionable(condition, action);
}

async function waitFor(predicate, deadline) {
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await delayUntil(deadline);
  }
  return null;
}

async function waitForAsync(predicate, deadline) {
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await delayUntil(deadline);
  }
  return false;
}

function delayUntil(deadline) {
  return delay(Math.min(POLL_INTERVAL_MS, Math.max(0, deadline - Date.now())));
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function pathsMatch(left, right) {
  return normalizePath(left) === normalizePath(right);
}

function normalizePath(value) {
  let resolved = NodePath.resolve(String(value));
  try { resolved = NodeFS.realpathSync.native(resolved); } catch { /* The workspace path may not exist after removal. */ }
  resolved = resolved.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function redactRuntimeSnapshot(snapshot) {
  return { thread: fingerprint(snapshot?.threadId), phase: snapshot?.phase ?? null, savingStatus: snapshot?.savingStatus ?? null, hasExecution: Boolean(snapshot?.turnExecutionId) };
}

function fingerprint(value) {
  return typeof value === "string" ? `sha256:${NodeCrypto.createHash("sha256").update(value).digest("hex").slice(0, 12)}` : null;
}

function summarizeFiles(directory, limit) {
  if (!NodeFS.existsSync(directory)) return [];
  return NodeFS.readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const stat = NodeFS.statSync(NodePath.join(directory, entry.name));
      return { name: entry.name, bytes: stat.size, modifiedAt: stat.mtime.toISOString() };
    })
    .sort((left, right) => right.modifiedAt.localeCompare(left.modifiedAt))
    .slice(0, limit);
}

function firstFailure(stdout, stderr) {
  const line = `${stderr}\n${stdout}`.split(/\r?\n/).find((candidate) => candidate.trim().length > 0) ?? "Command failed without output";
  return safeText(line);
}

function cliError(condition) {
  return actionable(condition, "Run bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs runtime --help.");
}

function actionable(condition, nextAction) {
  return new Error(`Condition: ${condition}. Next action: ${nextAction}`);
}

function safeError(error) {
  const message = safeText(error instanceof Error ? error.message : String(error));
  return message.startsWith("Condition:")
    ? message
    : `Condition: ${message} Next action: Run bun .agents/skills/verify-mcode/scripts/verify-mcode.mjs runtime --help.`;
}

function safeText(value) {
  return String(value)
    .replace(/Bearer\s+[^\s]+/gi, "Bearer [redacted]")
    .replace(/(token|cookie|instanceToken|authHeader)\s*[=:]\s*[^\s,}]+/gi, "$1=[redacted]")
    .replace(/[\r\n\t]+/g, " ")
    .slice(0, MAX_ERROR_CHARS);
}

function relativeTo(repoRoot, path) {
  return NodePath.relative(repoRoot, path).replace(/\\/g, "/");
}

function fileStamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
}

function printJson(value) {
  console.log(JSON.stringify(value, null, 2));
}

if (import.meta.main) {
  try {
    process.exitCode = await main();
  } catch (error) {
    printJson({ ok: false, error: safeError(error) });
    process.exitCode = 1;
  }
}
