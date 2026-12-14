import * as NodeAssertStrict from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { findOpenCodeSession, parseOpenCodeHealth, resolveUpstreamOpenCode } from "./opencode-serve.mjs";
import { CHECK_PHASES, FOCUSED_TEST_FILES, assertRuntimeFreshness, canonicalFrameToLiveEvents, createOpenCodeAttachReport, findLiveWorkspace, hasSharedStopResult, isOpenCodeSessionInvalidatedEvent, isRuntimeHarnessEvidenceFile, openCodeAttachPassed, openVerificationSocketUrl, parseArguments, runBun, stopOutcomesAgree } from "./runtime.mjs";

const CLI = NodePath.join(import.meta.dirname, "verify-mcode.mjs");
const BROWSER_PROOF = NodePath.join(import.meta.dirname, "browser-opencode-proof.mjs");
const BUN = process.env.BUN_EXE || "bun";

NodeTest.test("subagent proof accepts a selected current Codex model and rejects another provider", () => {
  const args = ["live", "--provider", "codex", "--model", "gpt-6.1-terra", "--scenario", "subagent", "--confirm-provider-call"];
  const parsed = parseArguments(args);
  NodeAssertStrict.equal(parsed.provider, "codex");
  NodeAssertStrict.equal(parsed.model, "gpt-6.1-terra");
  NodeAssertStrict.equal(parsed.scenario, "subagent");
  NodeAssertStrict.throws(() => parseArguments(args.map((value) => value === "codex" ? "claude" : value)));
});

NodeTest.test("focused test files exist in each phase's workspace", () => {
  const repoRoot = NodePath.resolve(import.meta.dirname, "../../../..");
  const missingFiles = [];
  for (const phase of CHECK_PHASES) {
    const workspace = phase.args[phase.args.indexOf("--cwd") + 1];
    const testFiles = phase.args.slice(phase.args.indexOf("--") + 1);
    if (phase.selector === "runtime") {
      testFiles.push(...FOCUSED_TEST_FILES);
    }
    for (const testFile of new Set(testFiles)) {
      if (!NodeFS.existsSync(NodePath.resolve(repoRoot, workspace, testFile))) {
        missingFiles.push(NodePath.join(workspace, testFile));
      }
    }
  }
  NodeAssertStrict.deepEqual(missingFiles, [], `Missing focused test files:\n${missingFiles.join("\n")}`);
});

function runBunCommand(args, cwd) {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(BUN, args, { cwd, stdout: "pipe", stderr: "pipe", windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

NodeTest.test("runtime cleanup preserves evidence and leaves an absent evidence directory absent", async () => {
  const scratchRoot = NodePath.resolve(import.meta.dirname, "../../../../.dev/verification");
  NodeFS.mkdirSync(scratchRoot, { recursive: true });
  const repo = NodeFS.mkdtempSync(NodePath.join(scratchRoot, "runtime-cleanup-test-"));
  try {
    const initialized = NodeChildProcess.spawnSync("git", ["init", "--quiet", repo], { windowsHide: true });
    NodeAssertStrict.equal(initialized.status, 0);
    const evidenceDirectory = NodePath.join(repo, ".dev/verification/agent-runtime");
    const absent = await runBunCommand([CLI, "runtime", "cleanup"], repo);
    NodeAssertStrict.equal(absent.code, 0, absent.stderr);
    NodeAssertStrict.equal(NodeFS.existsSync(evidenceDirectory), false);

    NodeFS.mkdirSync(evidenceDirectory, { recursive: true });
    const empty = await runBunCommand([CLI, "runtime", "cleanup"], repo);
    NodeAssertStrict.equal(empty.code, 0, empty.stderr);
    NodeAssertStrict.deepEqual(NodeFS.readdirSync(evidenceDirectory), []);
    const files = {
      "2026-12-14T12-00-00-000Z-completion-receipt.json": "{\"ok\":false}\n",
      "2026-12-14T12-00-00-000Z-completion-timeline.html": "<p>failed drive</p>\n",
      "2026-12-14T12-00-00-000Z-focused-agent-runtime.log": "retained failure\n",
      "operator-notes.md": "inspect before retry\n",
    };
    for (const [name, content] of Object.entries(files)) NodeFS.writeFileSync(NodePath.join(evidenceDirectory, name), content);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await runBunCommand([CLI, "runtime", "cleanup"], repo);
      NodeAssertStrict.equal(result.code, 0, result.stderr);
      NodeAssertStrict.equal(JSON.parse(result.stdout).removedCount, 0);
      NodeAssertStrict.deepEqual(NodeFS.readdirSync(evidenceDirectory).sort(), Object.keys(files).sort());
      for (const [name, content] of Object.entries(files)) {
        NodeAssertStrict.equal(NodeFS.readFileSync(NodePath.join(evidenceDirectory, name), "utf8"), content);
      }
    }
  } finally {
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("completion selects the fixture workspace without registering the worktree root", async () => {
  const repoRoot = NodePath.resolve("runtime-live-workspace");
  const fixturePath = NodePath.join(repoRoot, ".dev", "fixture-repo");
  const socket = {
    rpc: async () => [
      { id: "unrelated-workspace", path: NodePath.join(repoRoot, "other-repo") },
      { id: "fixture-workspace", path: fixturePath },
    ],
  };

  const workspace = await findLiveWorkspace(socket, repoRoot, "completion");

  NodeAssertStrict.equal(workspace.id, "fixture-workspace");
  NodeAssertStrict.equal(workspace.path, fixturePath);
});

NodeTest.test("completion rejects a registered worktree root when the fixture workspace is missing", async () => {
  const repoRoot = NodePath.resolve("runtime-live-workspace");
  const socket = {
    rpc: async () => [{ id: "worktree-workspace", path: repoRoot }],
  };

  await NodeAssertStrict.rejects(
    () => findLiveWorkspace(socket, repoRoot, "completion"),
    /The disposable fixture workspace is not registered/,
  );
});

NodeTest.test("accepts concurrent stops that joined one cancelled stop of the same execution", () => {
  const cancelled = (turnExecutionId) => ({
    status: "cancelled", threadId: "thread-1", turnExecutionId, snapshot: { phase: "cancelled", turnExecutionId },
  });
  const alreadyTerminal = { status: "already-terminal", threadId: "thread-1", turnExecutionId: "exec-1", snapshot: { phase: "cancelled" } };
  NodeAssertStrict.equal(hasSharedStopResult([cancelled("exec-1"), cancelled("exec-1")], "thread-1"), true);
  NodeAssertStrict.equal(hasSharedStopResult([cancelled("exec-1"), alreadyTerminal], "thread-1"), true);
  NodeAssertStrict.equal(hasSharedStopResult([cancelled("exec-1"), cancelled("exec-2")], "thread-1"), false);
  NodeAssertStrict.equal(hasSharedStopResult([cancelled("exec-1"), { ...alreadyTerminal, turnExecutionId: "exec-2" }], "thread-1"), false);
});

NodeTest.test("accepts matching published and stored cancelled stop outcomes", () => {
  const events = [{ kind: "agent", type: "ended", turnExecutionId: "exec-1", outcome: "cancelled" }];
  NodeAssertStrict.equal(stopOutcomesAgree(events, "exec-1", "cancelled"), true);
});

NodeTest.test("rejects a published interruption when the stored stop outcome is cancelled", () => {
  const events = [{ kind: "agent", type: "ended", turnExecutionId: "exec-1", outcome: "interrupted" }];
  NodeAssertStrict.equal(stopOutcomesAgree(events, "exec-1", "cancelled"), false);
});

NodeTest.test("rejects contradictory Ended outcomes for the same stopped execution", () => {
  const events = [
    { kind: "agent", type: "ended", turnExecutionId: "exec-1", outcome: "interrupted" },
    { kind: "agent", type: "ended", turnExecutionId: "exec-1", outcome: "cancelled" },
  ];
  NodeAssertStrict.equal(stopOutcomesAgree(events, "exec-1", "cancelled"), false);
});

NodeTest.test("ignores outcome-less Ended and other executions when checking cancelled stop outcomes", () => {
  const events = [
    { kind: "agent", type: "ended", turnExecutionId: "exec-1" },
    { kind: "agent", type: "ended", turnExecutionId: "exec-2", outcome: "interrupted" },
    { kind: "agent", type: "ended", turnExecutionId: "exec-1", outcome: "cancelled" },
  ];
  NodeAssertStrict.equal(stopOutcomesAgree(events, "exec-1", "cancelled"), true);
});

NodeTest.test("rejects a stop without a published Ended even when the thread status is interrupted", () => {
  const events = [{ kind: "status", status: "interrupted" }];
  NodeAssertStrict.equal(stopOutcomesAgree(events, "exec-1", "cancelled"), false);
});

NodeTest.test("ignores a cancelled Ended for another execution", () => {
  const events = [{ kind: "agent", type: "ended", turnExecutionId: "exec-2", outcome: "cancelled" }];
  NodeAssertStrict.equal(stopOutcomesAgree(events, "exec-1", "cancelled"), false);
});

NodeTest.test("rejects a cancelled Ended without a stored cancelled outcome", () => {
  const events = [{ kind: "agent", type: "ended", turnExecutionId: "exec-1", outcome: "cancelled" }];
  for (const storedOutcome of [undefined, null, "interrupted"]) {
    NodeAssertStrict.equal(stopOutcomesAgree(events, "exec-1", storedOutcome), false);
  }
});

NodeTest.test("lists every runtime command through the public wrapper help", async () => {
  const help = await runBunCommand([CLI, "--help"]);

  NodeAssertStrict.equal(help.code, 0);
  NodeAssertStrict.equal(help.stderr, "");
  NodeAssertStrict.match(
    help.stdout,
    /^  runtime <health\|check\|console-audit\|inspect\|live\|worktree-setup\|worktree-setup-cleanup\|diagnostics\|cleanup>$/m,
  );
});

NodeTest.test("lists and validates the OpenCode resume proof contract without a provider call", async () => {
  const help = await runBunCommand([CLI, "runtime", "--help"]);
  const invalid = await runBunCommand([
    CLI,
    "runtime",
    "live",
    "--provider", "opencode",
    "--model", "opencode/not-muse",
    "--scenario", "opencode-resume",
    "--confirm-provider-call",
  ]);

  NodeAssertStrict.equal(help.code, 0);
  NodeAssertStrict.match(help.stdout, /opencode-resume/);
  NodeAssertStrict.equal(invalid.code, 1);
  NodeAssertStrict.match(invalid.stdout, /opencode\/muse-spark-1\.3-contributor-free/);
});

NodeTest.test("rejects invalid runtime check phases before any check runs", async () => {
  const unknown = await runBunCommand([CLI, "runtime", "check", "--phase", "unknown"]);
  const missing = await runBunCommand([CLI, "runtime", "check", "--phase"]);
  const repeated = await runBunCommand([CLI, "runtime", "check", "--phase", "contract", "--phase", "contract"]);

  NodeAssertStrict.equal(unknown.code, 1);
  NodeAssertStrict.match(unknown.stdout, /--phase must be runtime, provider, acp, contract, or ui/);
  NodeAssertStrict.equal(missing.code, 1);
  NodeAssertStrict.match(missing.stdout, /Missing value for --phase/);
  NodeAssertStrict.equal(repeated.code, 1);
  NodeAssertStrict.match(repeated.stdout, /Duplicate phase contract/);
});

NodeTest.test("hides Windows consoles for verification check subprocesses", async () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "runtime-run-bun-"));
  const logPath = NodePath.join(directory, "check.log");
  const bun = globalThis.Bun;
  let options;
  globalThis.Bun = {
    ...bun,
    spawn(value) {
      options = value;
      return {
        stdout: new Response("").body,
        stderr: new Response("").body,
        exited: Promise.resolve(0),
      };
    },
  };

  try {
    const result = await runBun(directory, ["--version"], logPath);
    NodeAssertStrict.equal(result.exitCode, 0);
    NodeAssertStrict.equal(options.windowsHide, true);
  } finally {
    globalThis.Bun = bun;
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

NodeTest.test("runtime freshness includes bundled workspace dependencies but ignores test-only and unrelated files", () => {
  const repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "runtime-freshness-"));
  const now = Date.now();
  const bundle = NodePath.join(repo, "apps", "desktop", "dist", "server", "server.cjs");
  const ports = NodePath.join(repo, ".dev", "ports.json");
  const threadDependency = NodePath.join(repo, "packages", "thread-orchestration", "src", "guide.ts");
  const modelDependency = NodePath.join(repo, "packages", "agent-model", "src", "guide.ts");
  const dependencyTest = NodePath.join(repo, "packages", "agent-model", "src", "guide.test.ts");
  const unrelated = NodePath.join(repo, "packages", "unrelated", "src", "guide.ts");

  try {
    writeTimestampedFile(bundle, now);
    writeTimestampedFile(ports, now);
    writeTimestampedFile(threadDependency, now + 5_000);
    NodeAssertStrict.throws(() => assertRuntimeFreshness(repo), /packages\/thread-orchestration\/src\/guide\.ts/);

    NodeFS.rmSync(threadDependency);
    writeTimestampedFile(modelDependency, now);
    NodeAssertStrict.doesNotThrow(() => assertRuntimeFreshness(repo));
    writeTimestampedFile(modelDependency, now + 5_000);
    NodeAssertStrict.throws(() => assertRuntimeFreshness(repo), /packages\/agent-model\/src\/guide\.ts/);

    NodeFS.rmSync(modelDependency);
    writeTimestampedFile(dependencyTest, now + 5_000);
    writeTimestampedFile(unrelated, now + 5_000);
    NodeAssertStrict.doesNotThrow(() => assertRuntimeFreshness(repo));
  } finally {
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("requires confirmation before the browser proof starts Electron", async () => {
  const help = await runBunCommand([BROWSER_PROOF, "--help"]);
  const missingConfirmation = await runBunCommand([BROWSER_PROOF]);

  NodeAssertStrict.equal(help.code, 0);
  NodeAssertStrict.match(help.stdout, /--confirm-provider-call/);
  NodeAssertStrict.notEqual(missingConfirmation.code, 0);
  NodeAssertStrict.match(missingConfirmation.stderr, /--confirm-provider-call is required/);
});

NodeTest.test("identifies OpenCode resume evidence created by the runtime verifier", () => {
  NodeAssertStrict.equal(isRuntimeHarnessEvidenceFile("2026-09-04T12-34-56-789Z-opencode-resume-receipt.json"), true);
  NodeAssertStrict.equal(isRuntimeHarnessEvidenceFile("2026-09-04T12-34-56-789Z-opencode-resume-timeline.html"), true);
  NodeAssertStrict.equal(isRuntimeHarnessEvidenceFile("2026-09-04T12-34-56-789Z-opencode-resume-notes.txt"), false);
});

NodeTest.test("parses the OpenCode attach scenario with its default model and rejects other providers", () => {
  NodeAssertStrict.deepEqual(parseArguments(["live", "--provider", "opencode", "--scenario", "opencode-attach", "--confirm-provider-call"]), {
    command: "live",
    provider: "opencode",
    model: "opencode/muse-spark-1.3-contributor-free",
    scenario: "opencode-attach",
    keepThread: false,
    allowEnableDevin: false,
  });
  NodeAssertStrict.equal(parseArguments(["live", "--provider", "opencode", "--model", "opencode/other", "--scenario", "opencode-attach", "--confirm-provider-call"]).model, "opencode/other");
  NodeAssertStrict.throws(() => parseArguments(["live", "--provider", "codex", "--scenario", "opencode-attach", "--confirm-provider-call"]), /opencode-attach scenario requires --provider opencode/);
  NodeAssertStrict.throws(() => parseArguments(["live", "--provider", "opencode", "--scenario", "opencode-attach"]), /Provider confirmation is missing/);
  NodeAssertStrict.throws(() => parseArguments(["live", "--provider", "opencode", "--scenario", "completion", "--confirm-provider-call"]), /--model must be a non-empty ID/);
});

NodeTest.test("identifies OpenCode attach evidence created by the runtime verifier", () => {
  NodeAssertStrict.equal(isRuntimeHarnessEvidenceFile("2026-10-06T12-34-56-789Z-opencode-attach-receipt.json"), true);
  NodeAssertStrict.equal(isRuntimeHarnessEvidenceFile("2026-10-06T12-34-56-789Z-opencode-attach-timeline.html"), true);
  NodeAssertStrict.equal(isRuntimeHarnessEvidenceFile("2026-10-06T12-34-56-789Z-opencode-attach-serve.log"), false);
});

NodeTest.test("passes the attach receipt only when every assertion is proven", () => {
  const report = createOpenCodeAttachReport({ binaryVersion: "1.18.28", serverVersion: "1.18.28", sdk: "none (hand-written HTTP client)" });
  NodeAssertStrict.equal(openCodeAttachPassed(report), false);
  report.assertions.turnCompletedWithDurableAssistant = true;
  report.assertions.sessionVisibleToSecondClient = true;
  report.assertions.sessionDirectoryMatchesThreadCwd = true;
  NodeAssertStrict.equal(openCodeAttachPassed(report), false);
  report.assertions.serveSurvivedRuntimeRestart = true;
  NodeAssertStrict.equal(openCodeAttachPassed(report), true);
  NodeAssertStrict.deepEqual(report.upstream, { binaryVersion: "1.18.28", serverVersion: "1.18.28", sdk: "none (hand-written HTTP client)" });
  NodeAssertStrict.deepEqual(report.cleanup, { serveUrlRestored: null, externalServeStopped: null, tempDirectoryRemoved: null });
});

NodeTest.test("reads the OpenCode server version only from a healthy /global/health payload", () => {
  NodeAssertStrict.equal(parseOpenCodeHealth({ healthy: true, version: "1.18.28" }), "1.18.28");
  NodeAssertStrict.throws(() => parseOpenCodeHealth({ healthy: false, version: "1.18.28" }), /did not report healthy/);
  NodeAssertStrict.throws(() => parseOpenCodeHealth({ healthy: true }), /did not report healthy/);
});

NodeTest.test("finds the thread session in a second client's listing and checks its directory", () => {
  const sameDirectory = (left, right) => left.toLowerCase() === right.toLowerCase();
  const sessions = [{ id: "ses_other", directory: "C:/elsewhere" }, { id: "ses_thread", directory: "C:/Fixture-Repo" }];
  NodeAssertStrict.deepEqual(findOpenCodeSession(sessions, "ses_thread", "c:/fixture-repo", sameDirectory), { visible: true, directoryMatches: true });
  NodeAssertStrict.deepEqual(findOpenCodeSession(sessions, "ses_other", "c:/fixture-repo", sameDirectory), { visible: true, directoryMatches: false });
  NodeAssertStrict.deepEqual(findOpenCodeSession(sessions, "ses_missing", "c:/fixture-repo", sameDirectory), { visible: false, directoryMatches: false });
});

NodeTest.test("records upstream OpenCode versions from an attached URL, a probe serve, or a blocker", async () => {
  const attached = await resolveUpstreamOpenCode({ attachedUrl: "http://127.0.0.1:4096", readBinaryVersion: () => "1.18.28", readServerVersion: async (url) => url === "http://127.0.0.1:4096" ? "1.18.27" : "wrong" });
  NodeAssertStrict.deepEqual(attached, { binaryVersion: "1.18.28", serverVersion: "1.18.27", sdk: "none (hand-written HTTP client)", serverSource: "attached serve" });

  const stopped = [];
  const probed = await resolveUpstreamOpenCode({ readBinaryVersion: () => "1.18.28", startServe: async () => ({ pid: 7, version: "1.18.28" }), stopServe: async (serve) => { stopped.push(serve.pid); } });
  NodeAssertStrict.deepEqual(probed, { binaryVersion: "1.18.28", serverVersion: "1.18.28", sdk: "none (hand-written HTTP client)", serverSource: "verifier-owned probe serve" });
  NodeAssertStrict.deepEqual(stopped, [7]);

  const missing = await resolveUpstreamOpenCode({ readBinaryVersion: () => { throw new Error("spawn opencode ENOENT"); } });
  NodeAssertStrict.equal(missing.binaryVersion, null);
  NodeAssertStrict.equal(missing.serverVersion, null);
  NodeAssertStrict.match(missing.auditBlocker, /opencode --version failed: spawn opencode ENOENT/);
});

NodeTest.test("recognizes the provider-neutral OpenCode session invalidation subtype", () => {
  NodeAssertStrict.equal(isOpenCodeSessionInvalidatedEvent({ type: "system", subtype: "sdk_session_invalidated" }), true);
  NodeAssertStrict.equal(isOpenCodeSessionInvalidatedEvent({ type: "system", subtype: "opencode:session-recreated" }), false);
});

const THREAD = "e2487eb3-3152-4bfb-b466-1aec64ef7ec5";
const CHILD = "7c0f2d64-1b5e-4c55-9d0b-3f5a1f0e9b21";
const EXECUTION = "660e1a9f-f474-4e6e-8c13-ac64abd4dace";
const EPOCH = "5d3d286f-a6d0-4cdc-b734-2d9fb26eb0d3:a9eafe97-3bdc-4701-ab55-345856cdf877";

// Mirrors one `AcceptedCanonicalAgentEventEnvelopeSchema` envelope captured from a live Claude turn.
function canonicalEnvelope(eventId, sequence, payload, routingThreadId = THREAD) {
  return {
    eventId,
    routing: { threadId: routingThreadId, turnId: "1fe19a18-e38b-4696-853d-8809a04e4a9e", executionId: EXECUTION },
    sourceProviderId: "claude",
    sourceIdentities: [],
    acceptedSequence: sequence,
    serverTimestamps: { acceptedAt: "2026-10-06T09:37:20.543Z" },
    payload,
    progressPosition: { epoch: EPOCH, sequence },
  };
}

function publication(eventId, sequence, event, routingThreadId) {
  return canonicalEnvelope(eventId, sequence, { type: "publication.recorded", publicationId: String(sequence), event: { ...event, publicationId: String(sequence) } }, routingThreadId);
}

NodeTest.test("reads terminal publications from an accepted canonical frame and ignores semantic payloads", () => {
  const frame = {
    phase: "accepted", threadId: THREAD, epoch: EPOCH, from: 26, through: 28,
    events: [
      canonicalEnvelope("e:27", 27, { type: "turn.completed", endedAt: "2026-10-06T09:37:20.543Z" }),
      publication("e:28", 28, { type: "turnComplete", threadId: THREAD, reason: "end_turn", providerId: "claude", turnExecutionId: EXECUTION }),
    ],
  };

  NodeAssertStrict.deepEqual(canonicalFrameToLiveEvents(frame), [
    { eventId: "e:28", threadId: THREAD, type: "turnComplete", turnExecutionId: EXECUTION },
  ]);
});

NodeTest.test("reads stop outcomes and session notices from saved frames", () => {
  const frame = {
    phase: "saved", threadId: THREAD, epoch: EPOCH, through: 9,
    revision: { conversationRevision: 9, rosterRevision: 0 },
    events: [
      { ...publication("e:8", 8, { type: "system", threadId: THREAD, subtype: "sdk_session_invalidated" }), durableRevision: 8 },
      { ...publication("e:9", 9, { type: "ended", threadId: THREAD, turnExecutionId: EXECUTION, outcome: "interrupted" }), durableRevision: 9 },
    ],
  };

  NodeAssertStrict.deepEqual(canonicalFrameToLiveEvents(frame), [
    { eventId: "e:8", threadId: THREAD, type: "system", subtype: "sdk_session_invalidated" },
    { eventId: "e:9", threadId: THREAD, type: "ended", outcome: "interrupted", turnExecutionId: EXECUTION },
  ]);
});

NodeTest.test("reads a recovery frame's durable delta before its retained suffix", () => {
  const frame = {
    phase: "recovery", threadId: THREAD, epoch: EPOCH, acceptedThrough: 2, savedThrough: 1, loss: "none",
    durable: {
      mode: "delta", threadId: THREAD,
      from: { conversationRevision: 0, rosterRevision: 0 }, through: { conversationRevision: 1, rosterRevision: 0 },
      events: [{ ...publication("e:1", 1, { type: "turnStarted", threadId: THREAD, turnExecutionId: EXECUTION }), durableRevision: 1 }],
    },
    retained: [publication("e:2", 2, { type: "turnComplete", threadId: THREAD, turnExecutionId: EXECUTION })],
  };

  NodeAssertStrict.deepEqual(canonicalFrameToLiveEvents(frame).map((event) => event.type), ["turnStarted", "turnComplete"]);
});

NodeTest.test("skips mirrored child frames and publications routed to another thread or execution", () => {
  const events = [
    publication("e:1", 1, { type: "turnComplete", threadId: THREAD, turnExecutionId: EXECUTION }),
    publication("e:2", 2, { type: "turnComplete", threadId: CHILD, turnExecutionId: EXECUTION }),
    publication("e:3", 3, { type: "turnComplete", threadId: THREAD, turnExecutionId: "0b6b2c7e-8f1d-4c3a-9e5f-2a7d4c1b8e90" }),
  ];
  const owned = { phase: "accepted", threadId: THREAD, epoch: EPOCH, from: 0, through: 3, events };

  NodeAssertStrict.deepEqual(canonicalFrameToLiveEvents(owned).map((event) => event.eventId), ["e:1"]);
  NodeAssertStrict.deepEqual(canonicalFrameToLiveEvents({ ...owned, threadId: CHILD, ownerThreadId: THREAD }), []);
});

NodeTest.test("rejects desktop verification sockets without loopback authentication", async () => {
  await NodeAssertStrict.rejects(openVerificationSocketUrl(process.cwd(), "ws://example.test/?token=token"), /loopback WebSocket URL/);
  await NodeAssertStrict.rejects(openVerificationSocketUrl(process.cwd(), "ws://localhost/"), /lacks its authentication token/);
});

NodeTest.test("lost RPC response does not satisfy the next request on the same socket", async () => {
  const serverRequire = NodeModule.createRequire(NodePath.join(process.cwd(), "apps", "server", "package.json"));
  const { WebSocketServer } = serverRequire("ws");
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  let socket;
  try {
    await new Promise((resolve) => server.once("listening", resolve));
    server.on("connection", (connection) => {
      connection.on("message", (raw) => {
        const request = JSON.parse(raw.toString());
        connection.send(JSON.stringify({ id: request.id, result: request.method }));
      });
    });
    socket = await openVerificationSocketUrl(process.cwd(), `ws://127.0.0.1:${server.address().port}/?token=fixture`);
    await socket.sendWithoutResponse("agent.createAndSend", { startupId: "fixture" });
    NodeAssertStrict.equal(await socket.rpc("thread.startup.get", { startupId: "fixture" }), "thread.startup.get");
  } finally {
    await socket?.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

function writeTimestampedFile(path, modifiedMs) {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, "fixture\n");
  NodeFS.utimesSync(path, modifiedMs / 1_000, modifiedMs / 1_000);
}
