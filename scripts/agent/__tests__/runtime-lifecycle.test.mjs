/**
 * Tests for agent runtime start/stop lifecycle helpers.
 */
import * as NodeTest from "node:test";
import * as NodeAssertStrict from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeEvents from "node:events";

import { agentDown, stopRecordedDesktopPidFile } from "../agent-down.mjs";
import { agentUp, parseAgentUpOptions, setAgentUpTestHooks, waitForDesktopPage } from "../agent-up.mjs";
import { agentReset } from "../agent-reset.mjs";
import { agentSetup, setAgentSetupTestHooks } from "../agent-setup.mjs";
import { seedFixtureRepo } from "../fixture-repo.mjs";
import { markRuntimeDatabase } from "../runtime-database.mjs";
import {
  buildPortsContract,
  getRuntimePaths,
  readPortsFile,
  writePortsFile,
} from "../runtime-contract.mjs";
import { resolveDevSingleInstanceFlag } from "../single-instance-flag.mjs";
import { stopRecordedPidFile } from "../runtime-processes.mjs";
import { startElectron } from "../drive/start-electron.mjs";

NodeTest.test("agentDown posts shutdown with seedLogin.authHeader and cleans only .dev/pids", async () => {
  const repo = makeRepo();
  const originalFetch = globalThis.fetch;
  const fetchCalls = [];
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url, init });
    return new Response("", { status: 200 });
  };

  try {
    const paths = getRuntimePaths(repo);
    const contract = buildPortsContract({
      repoRoot: repo,
      mode: "web",
      serverPort: 41_123,
      webPort: 41_124,
      instanceToken: "instance-token-abc1234567890abc1234567890",
      worktreeIdentity: repo,
      seedLogin: {
        email: "agent@seed.local",
        token: "seed-token",
        authHeader: "Bearer seed-token",
        cookieName: "mcode-auth",
      },
    });
    writePortsFile(contract, repo);
    NodeFS.mkdirSync(paths.pidsDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(paths.pidsDir, "server.pid"), "999998\n");
    NodeFS.writeFileSync(NodePath.join(paths.pidsDir, "web.pid"), "999999\n");
    const outsidePid = NodePath.join(paths.devDir, "web.pid");
    NodeFS.writeFileSync(outsidePid, "999997\n");

    await agentDown(repo, { stop: async () => {} });

    NodeAssertStrict.default.equal(fetchCalls.length, 1);
    NodeAssertStrict.default.equal(fetchCalls[0].url, "http://127.0.0.1:41123/shutdown");
    NodeAssertStrict.default.equal(fetchCalls[0].init.method, "POST");
    NodeAssertStrict.default.equal(fetchCalls[0].init.headers.Authorization, "Bearer seed-token");
    NodeAssertStrict.default.equal(NodeFS.existsSync(NodePath.join(paths.pidsDir, "server.pid")), false);
    NodeAssertStrict.default.equal(NodeFS.existsSync(NodePath.join(paths.pidsDir, "web.pid")), false);
    NodeAssertStrict.default.equal(NodeFS.readFileSync(outsidePid, "utf8"), "999997\n");
  } finally {
    globalThis.fetch = originalFetch;
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

for (const serverPort of [19_504, null]) {
  const name = serverPort === null
    ? "agentDown stops Electron and skips shutdown while the contract is pending"
    : "agentDown stops Electron before asking its server to shut down";
  NodeTest.test(name, async () => {
    const repo = makeRepo();
    const { pidsDir } = getRuntimePaths(repo);
    const originalFetch = globalThis.fetch;
    const events = [];
    globalThis.fetch = async (url, init) => {
      events.push([init.method, url, init.headers.Authorization]);
      return new Response(null, { status: 200 });
    };
    try {
      writeGracefulRuntimeContract(repo, serverPort, "desktop");
      NodeFS.mkdirSync(pidsDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(pidsDir, "desktop.pid"), "999998\n");
      NodeFS.writeFileSync(NodePath.join(pidsDir, "web.pid"), "999999\n");

      await agentDown(repo, {
        stopManagedDesktop: async () => {
          events.push("stop Electron");
          return { status: "stopped" };
        },
        stop: async () => { events.push("stop web"); },
      });

      const expected = ["stop Electron"];
      if (serverPort !== null) {
        expected.push(["POST", "http://127.0.0.1:19504/shutdown", "Bearer seed-token"]);
      }
      expected.push("stop web");
      NodeAssertStrict.default.deepEqual(events, expected);
      NodeAssertStrict.default.deepEqual(NodeFS.readdirSync(pidsDir), []);
    } finally {
      globalThis.fetch = originalFetch;
      NodeFS.rmSync(repo, { recursive: true, force: true });
    }
  });
}

for (const serverLock of [
  { name: "force-stops the server after the grace period", port: 19_504, authToken: "seed-token", forceStop: true, exits: true },
  { name: "ignores a different lock port", port: 19_505, authToken: "seed-token", forceStop: false, exits: false },
  { name: "ignores a different lock token", port: 19_504, authToken: "other-token", forceStop: false, exits: false },
  { name: "reports a server that survives the force-stop as unconfirmed", port: 19_504, authToken: "seed-token", forceStop: true, exits: false },
]) {
  NodeTest.test(`agentDown in desktop mode ${serverLock.name}`, async () => {
    const repo = makeRepo();
    const paths = getRuntimePaths(repo);
    const pidFile = NodePath.join(paths.pidsDir, "desktop.pid");
    const lockPath = NodePath.join(paths.devDir, "server.lock");
    const originalFetch = globalThis.fetch;
    const events = [];
    let clock = 0;
    let serverAlive = true;
    globalThis.fetch = async () => {
      events.push("shutdown request");
      return new Response(null, { status: 200 });
    };
    try {
      writeGracefulRuntimeContract(repo, 19_504, "desktop");
      NodeFS.mkdirSync(paths.pidsDir, { recursive: true });
      NodeFS.writeFileSync(pidFile, "999998\n");
      NodeFS.writeFileSync(lockPath, JSON.stringify({
        port: serverLock.port,
        authToken: serverLock.authToken,
        pid: 700_006,
      }));

      const result = await agentDown(repo, {
        stopManagedDesktop: async () => {
          events.push("stop Electron");
          if (serverLock.exits) NodeFS.rmSync(lockPath);
          return { status: "stopped" };
        },
        serverGraceMs: 25,
        isProcessAlive: () => serverAlive,
        now: () => clock,
        sleep: async (durationMs) => { clock += durationMs; },
        stop: async (pid) => {
          events.push(["force-stop", pid, clock]);
          if (serverLock.exits) serverAlive = false;
        },
      });

      const expected = ["stop Electron", "shutdown request"];
      if (serverLock.forceStop) expected.push(["force-stop", 700_006, 25]);
      const unconfirmed = serverLock.forceStop && !serverLock.exits ? ["desktop.pid"] : [];
      NodeAssertStrict.default.deepEqual(events, expected);
      NodeAssertStrict.default.deepEqual(result, { complete: unconfirmed.length === 0, unconfirmed });
      NodeAssertStrict.default.equal(NodeFS.existsSync(pidFile), unconfirmed.length > 0);
    } finally {
      globalThis.fetch = originalFetch;
      NodeFS.rmSync(repo, { recursive: true, force: true });
    }
  });
}

NodeTest.test("agentDown falls back to PID cleanup when the shutdown request never settles", { timeout: 1_000 }, async () => {
  const repo = makeRepo();
  const originalFetch = globalThis.fetch;
  let stopCalled = false;
  globalThis.fetch = async () => new Promise(() => {});

  try {
    const paths = getRuntimePaths(repo);
    writePortsFile(buildPortsContract({
      repoRoot: repo,
      mode: "web",
      serverPort: 41_125,
      webPort: 41_126,
      instanceToken: "instance-token-abc1234567890abc1234567890",
      worktreeIdentity: repo,
      seedLogin: {
        email: "agent@seed.local",
        token: "seed-token",
        authHeader: "Bearer seed-token",
        cookieName: "mcode-auth",
      },
    }), repo);
    NodeFS.mkdirSync(paths.pidsDir, { recursive: true });
    const pidFile = NodePath.join(paths.pidsDir, "server.pid");
    NodeFS.writeFileSync(pidFile, "999998\n");

    const stopping = agentDown(repo, {
      shutdownTimeoutMs: 25,
      serverGraceMs: 25,
      isProcessAlive: () => !stopCalled,
      stop: async () => {
        stopCalled = true;
      },
    });

    await waitUntil(() => stopCalled, {
      timeoutMs: 250,
      intervalMs: 5,
      message: "PID cleanup did not start after the bounded shutdown timeout",
    });
    await stopping;

    NodeAssertStrict.default.equal(NodeFS.existsSync(pidFile), false);
  } finally {
    globalThis.fetch = originalFetch;
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentDown does not force-stop a server that exits gracefully", async () => {
  const repo = makeRepo();
  const originalFetch = globalThis.fetch;
  let forceStops = 0;
  globalThis.fetch = async () => new Response("", { status: 200 });

  try {
    const paths = getRuntimePaths(repo);
    writeGracefulRuntimeContract(repo, 41_127);
    NodeFS.mkdirSync(paths.pidsDir, { recursive: true });
    const pidFile = NodePath.join(paths.pidsDir, "server.pid");
    NodeFS.writeFileSync(pidFile, "700001\n");

    await agentDown(repo, {
      serverGraceMs: 10,
      isProcessAlive: () => false,
      now: () => 0,
      sleep: async () => {},
      stop: async () => { forceStops += 1; },
    });

    NodeAssertStrict.default.equal(forceStops, 0);
    NodeAssertStrict.default.equal(NodeFS.existsSync(pidFile), false);
  } finally {
    globalThis.fetch = originalFetch;
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentDown lets the server finish after ten seconds but before its shutdown watchdog", async () => {
  const repo = makeRepo();
  const originalFetch = globalThis.fetch;
  let clock = 0;
  let forceStops = 0;
  globalThis.fetch = async () => new Response("", { status: 200 });
  try {
    const paths = getRuntimePaths(repo);
    writeGracefulRuntimeContract(repo, 41_129);
    NodeFS.mkdirSync(paths.pidsDir, { recursive: true });
    const pidFile = NodePath.join(paths.pidsDir, "server.pid");
    NodeFS.writeFileSync(pidFile, "700002\n");
    await agentDown(repo, {
      isProcessAlive: () => forceStops === 0 && clock < 20_000,
      now: () => clock,
      sleep: async (durationMs) => { clock += durationMs; },
      stop: async () => { forceStops++; },
    });
    NodeAssertStrict.default.equal(forceStops, 0);
    NodeAssertStrict.default.equal(clock, 20_000);
    NodeAssertStrict.default.equal(NodeFS.existsSync(pidFile), false);
  } finally {
    globalThis.fetch = originalFetch;
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentDown force-stops a server that ignores graceful shutdown", async () => {
  const repo = makeRepo();
  const originalFetch = globalThis.fetch;
  let forceStops = 0;
  let clock = 0;
  globalThis.fetch = async () => new Response("", { status: 200 });

  try {
    const paths = getRuntimePaths(repo);
    writeGracefulRuntimeContract(repo, 41_129);
    NodeFS.mkdirSync(paths.pidsDir, { recursive: true });
    const pidFile = NodePath.join(paths.pidsDir, "server.pid");
    NodeFS.writeFileSync(pidFile, "700002\n");

    await agentDown(repo, {
      serverGraceMs: 10,
      isProcessAlive: () => forceStops === 0,
      now: () => clock,
      sleep: async (durationMs) => { clock += durationMs; },
      stop: async (pid, signal) => {
        forceStops += 1;
        NodeAssertStrict.default.equal(pid, 700002);
        NodeAssertStrict.default.equal(signal, "SIGTERM");
      },
    });

    NodeAssertStrict.default.equal(forceStops, 1);
    NodeAssertStrict.default.equal(NodeFS.existsSync(pidFile), false);
  } finally {
    globalThis.fetch = originalFetch;
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentDown stops the web process before the server process", async () => {
  const repo = makeRepo();
  const originalFetch = globalThis.fetch;
  const stops = [];
  let clock = 0;
  globalThis.fetch = async () => new Response("", { status: 200 });

  try {
    const paths = getRuntimePaths(repo);
    writeGracefulRuntimeContract(repo, 41_131);
    NodeFS.mkdirSync(paths.pidsDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(paths.pidsDir, "server.pid"), "700003\n");
    NodeFS.writeFileSync(NodePath.join(paths.pidsDir, "web.pid"), "700004\n");

    await agentDown(repo, {
      serverGraceMs: 10,
      isProcessAlive: (pid) => !stops.includes(pid),
      now: () => clock,
      sleep: async (durationMs) => { clock += durationMs; },
      stop: async (pid) => { stops.push(pid); },
    });

    NodeAssertStrict.default.deepEqual(stops, [700004, 700003]);
  } finally {
    globalThis.fetch = originalFetch;
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentDown retains the server PID file until forced termination settles", async () => {
  const repo = makeRepo();
  const originalFetch = globalThis.fetch;
  let releaseStop;
  let stopStarted = false;
  let stopped = false;
  let clock = 0;
  const stopCompletion = new Promise((resolvePromise) => { releaseStop = resolvePromise; });
  globalThis.fetch = async () => new Response("", { status: 200 });

  try {
    const paths = getRuntimePaths(repo);
    writeGracefulRuntimeContract(repo, 41_133);
    NodeFS.mkdirSync(paths.pidsDir, { recursive: true });
    const pidFile = NodePath.join(paths.pidsDir, "server.pid");
    NodeFS.writeFileSync(pidFile, "700005\n");

    const stopping = agentDown(repo, {
      serverGraceMs: 10,
      isProcessAlive: () => !stopped,
      now: () => clock,
      sleep: async (durationMs) => { clock += durationMs; },
      stop: async () => {
        stopStarted = true;
        await stopCompletion;
        stopped = true;
      },
    });

    await waitUntil(() => stopStarted, {
      timeoutMs: 250,
      intervalMs: 5,
      message: "forced server termination did not start",
    });
    NodeAssertStrict.default.equal(NodeFS.existsSync(pidFile), true);

    releaseStop();
    await stopping;
    NodeAssertStrict.default.equal(NodeFS.existsSync(pidFile), false);
  } finally {
    globalThis.fetch = originalFetch;
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentDown still cleans PID files when ports.json is malformed", async () => {
  const repo = makeRepo();
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  globalThis.fetch = async () => {
    throw new Error("fetch must not run for malformed ports.json");
  };
  console.warn = () => {};

  try {
    const paths = getRuntimePaths(repo);
    NodeFS.mkdirSync(paths.devDir, { recursive: true });
    NodeFS.mkdirSync(paths.pidsDir, { recursive: true });
    NodeFS.writeFileSync(paths.portsFile, "{not json");
    NodeFS.writeFileSync(NodePath.join(paths.pidsDir, "server.pid"), "999998\n");

    await agentDown(repo, { stop: async () => {} });

    NodeAssertStrict.default.equal(NodeFS.existsSync(NodePath.join(paths.pidsDir, "server.pid")), false);
  } finally {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentUp removes stale PID files before launching server and web processes", async () => {
  const repo = makeRepo();
  let spawnAttempted = false;
  const restoreHooks = setAgentUpTestHooks({
    stopRecordedRuntimePids: async (receivedRepo) => {
      NodeFS.rmSync(NodePath.join(getRuntimePaths(receivedRepo).pidsDir, "server.pid"), { force: true });
      return { complete: true, unconfirmed: [] };
    },
    computeAvailablePorts: async () => ({ serverPort: 41_223, webPort: 41_224 }),
    getElectronBinary: () => process.execPath,
    spawnLogged: () => {
      spawnAttempted = true;
      NodeAssertStrict.default.equal(NodeFS.existsSync(NodePath.join(getRuntimePaths(repo).pidsDir, "server.pid")), false);
      throw new Error("stop before real launch");
    },
  });

  try {
    provisionRuntime(repo);
    writeGracefulRuntimeContract(repo, null, "desktop");
    const paths = getRuntimePaths(repo);
    NodeFS.mkdirSync(paths.pidsDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(paths.pidsDir, "server.pid"), "999998\n");

    await NodeAssertStrict.default.rejects(() => agentUp(repo), /stop before real launch/);

    NodeAssertStrict.default.equal(spawnAttempted, true);
    NodeAssertStrict.default.equal(NodeFS.existsSync(NodePath.join(paths.pidsDir, "server.pid")), false);
  } finally {
    restoreHooks();
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentUp rejects a live PID in another mode or without a known mode before stopping anything", async () => {
  const repo = makeRepo();
  const paths = getRuntimePaths(repo);
  const pidFile = NodePath.join(paths.pidsDir, "server.pid");
  const restoreHooks = setAgentUpTestHooks({
    stopRecordedRuntimePids: async () => NodeAssertStrict.default.fail("startup must not stop the running runtime"),
    spawnLogged: () => NodeAssertStrict.default.fail("startup must not spawn a process"),
  });

  try {
    provisionRuntime(repo);
    NodeFS.mkdirSync(paths.pidsDir, { recursive: true });
    NodeFS.writeFileSync(pidFile, `${process.pid}\n`);
    await NodeAssertStrict.default.rejects(() => agentUp(repo, { mode: "server" }), {
      message: "A previous runtime is running in this worktree. Run 'bun run --shell system agent:down' first.",
    });

    writeGracefulRuntimeContract(repo, 41_123);
    await NodeAssertStrict.default.rejects(() => agentUp(repo, { mode: "server" }), {
      message: "A web runtime is running in this worktree. Run 'bun run --shell system agent:down' first.",
    });
    NodeAssertStrict.default.equal(NodeFS.readFileSync(pidFile, "utf8"), `${process.pid}\n`);
  } finally {
    restoreHooks();
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentUp stops the recorded runtime before replacing it in the same mode", async () => {
  const repo = makeRepo();
  const paths = getRuntimePaths(repo);
  const pidFile = NodePath.join(paths.pidsDir, "server.pid");
  const launches = [];
  const restoreHooks = setAgentUpTestHooks({
    stopRecordedRuntimePids: async () => {
      NodeFS.unlinkSync(pidFile);
      return { complete: true, unconfirmed: [] };
    },
    computeAvailablePorts: async () => ({ serverPort: 41_223, webPort: 41_224 }),
    getElectronBinary: () => process.execPath,
    spawnLogged: (_command, _args, _options, logFile) => {
      launches.push(NodePath.basename(logFile));
      if (launches.length === 1) NodeAssertStrict.default.equal(NodeFS.existsSync(pidFile), false);
      return { pid: 80_100 + launches.length };
    },
  });

  try {
    provisionRuntime(repo);
    writeGracefulRuntimeContract(repo, 41_123);
    NodeFS.mkdirSync(paths.pidsDir, { recursive: true });
    NodeFS.writeFileSync(pidFile, `${process.pid}\n`);
    await agentUp(repo);
    NodeAssertStrict.default.deepEqual(launches, ["server.log", "web.log"]);
    NodeAssertStrict.default.equal(NodeFS.readFileSync(pidFile, "utf8"), "80101\n");
  } finally {
    restoreHooks();
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentUp refuses a live startup lock before the mode guard, shutdown, or launch", async () => {
  const repo = makeRepo();
  const paths = getRuntimePaths(repo);
  const lockPath = NodePath.join(paths.devDir, "agent-up.lock");
  const restoreHooks = setAgentUpTestHooks({
    stopRecordedRuntimePids: () => NodeAssertStrict.default.fail("startup must not stop the running runtime"),
    spawnLogged: () => NodeAssertStrict.default.fail("startup must not spawn a process"),
  });
  try {
    writeGracefulRuntimeContract(repo, 41_123);
    NodeFS.mkdirSync(paths.pidsDir);
    NodeFS.writeFileSync(NodePath.join(paths.pidsDir, "server.pid"), `${process.pid}\n`);
    NodeFS.writeFileSync(lockPath, `${process.pid}\n`);
    await NodeAssertStrict.default.rejects(() => agentUp(repo, { mode: "server" }), {
      message: new RegExp(`Another agent:up.*PID ${process.pid}`),
    });
    NodeAssertStrict.default.equal(NodeFS.readFileSync(lockPath, "utf8"), `${process.pid}\n`);
  } finally {
    restoreHooks();
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentUp replaces a stale startup lock and removes its own lock after success", async () => {
  const repo = makeRepo();
  const lockPath = NodePath.join(getRuntimePaths(repo).devDir, "agent-up.lock");
  const restoreHooks = setAgentUpTestHooks({
    computeAvailablePorts: async () => ({ serverPort: 41_223 }),
    getElectronBinary: () => process.execPath,
    spawnLogged: () => {
      NodeAssertStrict.default.equal(NodeFS.readFileSync(lockPath, "utf8"), `${process.pid}\n`);
      return { pid: 80_100 };
    },
  });
  try {
    provisionRuntime(repo);
    NodeFS.writeFileSync(lockPath, "2147483647\n");
    const contract = await agentUp(repo, { mode: "server" });
    NodeAssertStrict.default.equal(contract.mode, "server");
    NodeAssertStrict.default.equal(NodeFS.existsSync(lockPath), false);
  } finally {
    restoreHooks();
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentUp removes its startup lock when provisioning validation fails", async () => {
  const repo = makeRepo();
  const lockPath = NodePath.join(getRuntimePaths(repo).devDir, "agent-up.lock");
  try {
    await NodeAssertStrict.default.rejects(() => agentUp(repo), /runtime is not provisioned/);
    NodeAssertStrict.default.equal(NodeFS.existsSync(lockPath), false);
  } finally {
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentUp preserves the database after it stops the prior runtime", async () => {
  const repo = makeRepo();
  const events = [];
  const restoreHooks = setAgentUpTestHooks({
    stopRecordedRuntimePids: async () => {
      events.push("stopped");
      return { complete: true, unconfirmed: [] };
    },
    computeAvailablePorts: async () => ({ serverPort: 41_229, webPort: 41_230 }),
    getElectronBinary: () => {
      NodeAssertStrict.default.deepEqual(events, ["stopped"]);
      return null;
    },
  });

  try {
    provisionRuntime(repo);
    await NodeAssertStrict.default.rejects(() => agentUp(repo), /Electron binary not found/);
  } finally {
    restoreHooks();
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentUp fails fast when the runtime is not provisioned", async () => {
  const repo = makeRepo();
  try {
    await NodeAssertStrict.default.rejects(
      () => agentUp(repo),
      /Agent runtime is not provisioned.*agent:setup/,
    );
  } finally {
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentUp defaults to returning without health checks", async () => {
  const repo = makeRepo();
  const paths = getRuntimePaths(repo);
  const originalFetch = globalThis.fetch;
  let fetchCalled = false;
  const restoreHooks = setAgentUpTestHooks({
    stopRecordedRuntimePids: async () => ({ complete: true, unconfirmed: [] }),
    computeAvailablePorts: async () => ({ serverPort: 41_227, webPort: 41_228 }),
    getElectronBinary: () => process.execPath,
    spawnLogged: () => ({ pid: 80_100 }),
  });
  globalThis.fetch = async () => {
    fetchCalled = true;
    return new Response("", { status: 200 });
  };
  process.argv.push("--quiet");

  try {
    provisionRuntime(repo);
    const contract = await agentUp(repo);

    NodeAssertStrict.default.equal(fetchCalled, false, "default startup does not fetch readiness endpoints");
    NodeAssertStrict.default.equal(NodeFS.existsSync(paths.portsFile), true);
    NodeAssertStrict.default.equal(contract.serverPort, 41_227);
    NodeAssertStrict.default.equal(contract.webPort, 41_228);
    NodeAssertStrict.default.equal(NodeFS.readFileSync(NodePath.join(paths.pidsDir, "server.pid"), "utf8"), "80100\n");
    NodeAssertStrict.default.equal(NodeFS.readFileSync(NodePath.join(paths.pidsDir, "web.pid"), "utf8"), "80100\n");
  } finally {
    process.argv.pop();
    globalThis.fetch = originalFetch;
    restoreHooks();
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentUp prints a redacted startup summary and persists credentials", async () => {
  const repo = makeRepo();
  const originalWrite = process.stdout.write;
  let output = "";
  let quiet = false;
  const restoreHooks = setAgentUpTestHooks({
    stopRecordedRuntimePids: async () => ({ complete: true, unconfirmed: [] }),
    computeAvailablePorts: async () => ({ serverPort: 41_241, webPort: 41_242 }),
    getElectronBinary: () => process.execPath,
    spawnLogged: (_command, _args, _options, logFile) => ({
      pid: NodePath.basename(logFile) === "server.log" ? 80_101 : 80_102,
    }),
  });
  process.stdout.write = (chunk, callback) => {
    output += String(chunk);
    callback?.();
    return true;
  };

  try {
    provisionRuntime(repo);
    const contract = await agentUp(repo);
    const summary = JSON.parse(output);
    const persisted = readPortsFile(repo);

    NodeAssertStrict.default.deepEqual(summary, {
      mode: "web",
      processes: [{ name: "server", pid: 80_101 }, { name: "web", pid: 80_102 }],
      healthUrl: contract.healthUrl,
      appUrl: contract.appUrl,
      worktreeIdentity: contract.worktreeIdentity,
      contractPath: ".dev/ports.json",
    });
    NodeAssertStrict.default.equal(output.split("\n").length, 2);
    NodeAssertStrict.default.doesNotMatch(output, /token|authHeader|instanceToken/i);
    NodeAssertStrict.default.match(persisted.seedLogin.authHeader, /^Bearer /);
    NodeAssertStrict.default.equal(persisted.instanceToken, contract.instanceToken);

    output = "";
    process.argv.push("--quiet");
    quiet = true;
    await agentUp(repo);
    NodeAssertStrict.default.equal(output, "");
  } finally {
    if (quiet) process.argv.pop();
    process.stdout.write = originalWrite;
    restoreHooks();
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentUp CLI options select one start mode and require --wait for blocking startup", () => {
  NodeAssertStrict.default.deepEqual(parseAgentUpOptions([]), { mode: "web", wait: false });
  NodeAssertStrict.default.deepEqual(parseAgentUpOptions(["--desktop"]), { mode: "desktop", wait: false });
  NodeAssertStrict.default.deepEqual(parseAgentUpOptions(["--server", "--wait"]), { mode: "server", wait: true });
  NodeAssertStrict.default.deepEqual(parseAgentUpOptions(["--wait"]), { mode: "web", wait: true });
  NodeAssertStrict.default.throws(() => parseAgentUpOptions(["--desktop", "--server"]), {
    message: "Choose one start mode: --desktop or --server.",
  });
});

NodeTest.test("agentUp timeout reports and saves redacted startup diagnostics before cleanup", async () => {
  const repo = makeRepo();
  const paths = getRuntimePaths(repo);
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  const originalWrite = process.stderr.write;
  let output = "";
  const restoreHooks = setAgentUpTestHooks({
    stopRecordedRuntimePids: async () => ({ complete: true }),
    computeAvailablePorts: async () => ({ serverPort: 41_241, webPort: 41_242 }),
    getElectronBinary: () => process.execPath,
    spawnLogged: (_command, _args, options, logFile) => {
      NodeFS.writeFileSync(logFile, Array.from({ length: 45 }, (_, i) => `line ${i}`).join("\n")
        + `\nMCODE_AUTH_TOKEN=${options.env.MCODE_AUTH_TOKEN ?? "web-secret"}\nAuthorization: Bearer private-secret\n`);
      return { pid: process.pid, exitCode: null };
    },
    stopPid: async () => {},
  });
  globalThis.fetch = async () => new Response(null, { status: 503 });
  Date.now = (() => { let now = 0; return () => { now += 180_001; return now; }; })();
  process.stderr.write = (chunk) => { output += String(chunk); return true; };
  try {
    provisionRuntime(repo);
    const cache = NodePath.join(repo, "apps/web/node_modules/.vite/deps_temp_pending");
    NodeFS.mkdirSync(cache, { recursive: true });
    writeGracefulRuntimeContract(repo, 41_241);
    NodeFS.mkdirSync(paths.pidsDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(paths.pidsDir, "web.pid"), `${process.pid}\n`);
    await NodeAssertStrict.default.rejects(() => agentUp(repo, { wait: true }), /did not become reachable/);
    const diagnostics = NodeFS.readFileSync(NodePath.join(paths.logsDir, "startup-failure.txt"), "utf8");
    NodeAssertStrict.default.equal(output, diagnostics);
    NodeAssertStrict.default.match(diagnostics, /Free space: \d+ bytes/);
    NodeAssertStrict.default.match(diagnostics, /server: PID \d+, alive/);
    NodeAssertStrict.default.match(diagnostics, /web: PID \d+, alive/);
    NodeAssertStrict.default.match(diagnostics, /deps_temp_pending/);
    NodeAssertStrict.default.match(diagnostics, /server\.log[\s\S]*line 44/);
    NodeAssertStrict.default.match(diagnostics, /web\.log[\s\S]*line 44/);
    NodeAssertStrict.default.doesNotMatch(diagnostics, /line 0\n|private-secret|web-secret|Bearer private/);
    NodeAssertStrict.default.doesNotMatch(diagnostics, new RegExp(readPortsTokenFromLog(paths.logsDir)));
  } finally {
    Date.now = originalNow;
    globalThis.fetch = originalFetch;
    process.stderr.write = originalWrite;
    restoreHooks();
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

function readPortsTokenFromLog(logsDir) {
  return /MCODE_AUTH_TOKEN=([^\n]+)/.exec(NodeFS.readFileSync(NodePath.join(logsDir, "server.log"), "utf8"))[1];
}

for (const alive of [false, true]) {
  NodeTest.test(`agentUp ${alive ? "keeps" : "removes"} Vite temp folders when the recorded PID is ${alive ? "alive" : "dead"}`, async () => {
    const repo = makeRepo();
    const paths = getRuntimePaths(repo);
    const cache = NodePath.join(repo, "apps/web/node_modules/.vite");
    const restoreHooks = setAgentUpTestHooks({
      stopRecordedRuntimePids: async () => ({ complete: true }),
      computeAvailablePorts: async () => ({ serverPort: 41_241, webPort: 41_242 }),
      getElectronBinary: () => process.execPath,
      spawnLogged: (_command, _args, _options, logFile) => {
        if (NodePath.basename(logFile) === "web.log") {
          NodeAssertStrict.default.equal(NodeFS.existsSync(NodePath.join(cache, "deps_temp_old")), alive);
          NodeAssertStrict.default.equal(NodeFS.existsSync(NodePath.join(cache, "deps")), true);
        }
        return { pid: 80_101 };
      },
      stopPid: async () => {},
    });
    try {
      provisionRuntime(repo);
      writeGracefulRuntimeContract(repo, 41_241);
      NodeFS.mkdirSync(paths.pidsDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(paths.pidsDir, "web.pid"), `${alive ? process.pid : 2_000_000_000}\n`);
      NodeFS.mkdirSync(NodePath.join(cache, "deps_temp_old"), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(cache, "deps"));
      await agentUp(repo);
    } finally {
      restoreHooks();
      NodeFS.rmSync(repo, { recursive: true, force: true });
    }
  });
}

NodeTest.test("agentUp fails immediately when its server exits during a pending health probe", async () => {
  const repo = makeRepo();
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  const child = new NodeEvents.EventEmitter();
  child.pid = 80_104;
  child.exitCode = null;
  const restoreHooks = setAgentUpTestHooks({
    stopRecordedRuntimePids: async () => ({ complete: true }),
    computeAvailablePorts: async () => ({ serverPort: 41_241, webPort: 41_242 }),
    getElectronBinary: () => process.execPath,
    spawnLogged: (_command, _args, _options, logFile) => {
      NodeFS.writeFileSync(logFile, "fatal: no space left on device\n");
      return child;
    },
    stopPid: async () => {},
  });
  globalThis.fetch = async (_url, { signal }) => {
    child.exitCode = 23;
    child.emit("exit", 23, null);
    throw signal.reason ?? new Error("connection refused");
  };
  Date.now = (() => { let now = 0; return () => { now += 60_000; return now; }; })();
  try {
    provisionRuntime(repo);
    await NodeAssertStrict.default.rejects(() => agentUp(repo, { mode: "server", wait: true }),
      /server exited.*23[\s\S]*fatal: no space left on device/);
  } finally {
    Date.now = originalNow;
    globalThis.fetch = originalFetch;
    restoreHooks();
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentUp --server records only the server and waits only for its health URL", async () => {
  const repo = makeRepo();
  const paths = getRuntimePaths(repo);
  const originalFetch = globalThis.fetch;
  const urls = [];
  const launches = [];
  const restoreHooks = setAgentUpTestHooks({
    computeAvailablePorts: async () => ({ serverPort: 41_225, webPort: 41_226 }),
    getElectronBinary: () => process.execPath,
    spawnLogged: (_command, _args, _options, logFile) => {
      launches.push(NodePath.basename(logFile));
      return { pid: 80_103 };
    },
    startManagedDesktop: async () => NodeAssertStrict.default.fail("server mode must not start Electron"),
  });
  globalThis.fetch = async (url) => {
    urls.push(url);
    return new Response(null, { status: 200 });
  };

  try {
    provisionRuntime(repo);
    await agentUp(repo, parseAgentUpOptions(["--server", "--wait"]));
    const { mode, healthUrl, webPort, appUrl } = readPortsFile(repo);
    NodeAssertStrict.default.deepEqual({ mode, healthUrl, webPort, appUrl }, {
      mode: "server",
      healthUrl: "http://127.0.0.1:41225/health",
      webPort: null,
      appUrl: null,
    });
    NodeAssertStrict.default.deepEqual(urls, ["http://127.0.0.1:41225/health"]);
    NodeAssertStrict.default.deepEqual(launches, ["server.log"]);
    NodeAssertStrict.default.deepEqual(NodeFS.readdirSync(paths.pidsDir), ["server.pid"]);
    NodeAssertStrict.default.equal(NodeFS.readFileSync(NodePath.join(paths.pidsDir, "server.pid"), "utf8"), "80103\n");
  } finally {
    globalThis.fetch = originalFetch;
    restoreHooks();
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentUp prepares fresh runtime directories before recording child PIDs", async () => {
  const repo = makeRepo();
  const paths = getRuntimePaths(repo);
  const runtimeDirectories = [
    paths.dbDir,
    paths.logsDir,
    paths.pidsDir,
    paths.playwrightScratchDir,
    paths.electronDir,
  ];
  const originalFetch = globalThis.fetch;
  let spawnCalls = 0;
  const restoreHooks = setAgentUpTestHooks({
    stopRecordedRuntimePids: async () => ({ complete: true, unconfirmed: [] }),
    computeAvailablePorts: async () => ({ serverPort: 41_225, webPort: 41_226 }),
    getElectronBinary: () => process.execPath,
    spawnLogged: () => {
      for (const directory of runtimeDirectories) {
        NodeAssertStrict.default.equal(
          NodeFS.existsSync(directory),
          true,
          `agentUp must create ${directory} before it starts runtime processes`,
        );
      }
      spawnCalls += 1;
      return { pid: 80_000 + spawnCalls };
    },
  });
  globalThis.fetch = async () => new Response("", { status: 200 });
  process.argv.push("--quiet");

  try {
    provisionRuntime(repo);
    await agentUp(repo);

    NodeAssertStrict.default.equal(spawnCalls, 2);
    NodeAssertStrict.default.equal(NodeFS.readFileSync(NodePath.join(paths.pidsDir, "server.pid"), "utf8"), "80001\n");
    NodeAssertStrict.default.equal(NodeFS.readFileSync(NodePath.join(paths.pidsDir, "web.pid"), "utf8"), "80002\n");
  } finally {
    process.argv.pop();
    globalThis.fetch = originalFetch;
    restoreHooks();
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentUp --desktop waits for the managed Electron app and records its owned PID", async () => {
  const repo = makeRepo();
  const paths = getRuntimePaths(repo);
  const originalFetch = globalThis.fetch;
  let healthUrl;
  let desktopPageProbes = 0;
  const restoreHooks = setAgentUpTestHooks({
    stopRecordedRuntimePids: async () => ({ complete: true, unconfirmed: [] }),
    computeAvailablePorts: async () => ({ serverPort: 41_251, webPort: 41_252 }),
    getElectronBinary: () => process.execPath,
    spawnLogged: () => ({ pid: 81_000 }),
    startManagedDesktop: (receivedRepo, electronBin) => {
      NodeAssertStrict.default.equal(receivedRepo, repo);
      NodeAssertStrict.default.equal(electronBin, process.execPath);
      publishDesktopEndpoint(repo);
      return { endpoint: "http://127.0.0.1:43001", pid: 81_001 };
    },
    waitForDesktopPage: (endpoint, appUrl) => waitForDesktopPage(endpoint, appUrl, {
      intervalMs: 5,
      readPageLocation: async () => "http://127.0.0.1:41252/?ready=1",
    }),
  });
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/json/list")) {
      desktopPageProbes += 1;
      return new Response(JSON.stringify([
        {
          type: "page",
          url: desktopPageProbes < 3
            ? "http://127.0.0.1:41252-not-the-app/"
            : "http://127.0.0.1:41252/?ready=1",
          webSocketDebuggerUrl: "ws://127.0.0.1:43001/devtools/page/app",
        },
      ]));
    }
    if (String(url).endsWith("/health")) healthUrl = url;
    return new Response("", { status: 200 });
  };
  process.argv.push("--quiet");

  try {
    provisionRuntime(repo);
    const contract = await agentUp(repo, { mode: "desktop", wait: true });

    NodeAssertStrict.default.equal(healthUrl, "http://127.0.0.1:19504/health");
    NodeAssertStrict.default.equal(contract.serverPort, 19_504);
    NodeAssertStrict.default.equal(desktopPageProbes, 3);
    NodeAssertStrict.default.equal(
      NodeFS.readFileSync(NodePath.join(paths.pidsDir, "desktop.pid"), "utf8"),
      "81001\n",
    );
  } finally {
    process.argv.pop();
    globalThis.fetch = originalFetch;
    restoreHooks();
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentUp --desktop waits for the web app before launch even without a CDP readiness wait", async () => {
  const repo = makeRepo();
  const { pidsDir } = getRuntimePaths(repo);
  const originalFetch = globalThis.fetch;
  let pageWaited = false;
  let launchContract;
  const startup = [];
  const spawned = [];
  const restoreHooks = setAgentUpTestHooks({
    stopRecordedRuntimePids: async () => ({ complete: true, unconfirmed: [] }),
    computeAvailablePorts: async () => ({ serverPort: 41_257, webPort: 41_258 }),
    getElectronBinary: () => process.execPath,
    spawnLogged: (_command, args) => {
      startup.push("web started");
      spawned.push(args);
      return { pid: 81_020 };
    },
    startManagedDesktop: (root) => {
      startup.push("Electron started");
      launchContract = readPortsFile(root);
      return { endpoint: "http://127.0.0.1:43003", pid: 81_021 };
    },
    waitForDesktopPage: async () => { pageWaited = true; },
  });
  globalThis.fetch = async (url) => {
    if (url !== "http://127.0.0.1:41258") return new Response(null, { status: 404 });
    if (!startup.includes("app returned 503")) {
      startup.push("app returned 503");
      return new Response(null, { status: 503 });
    }
    startup.push("app returned 200");
    return new Response(null, { status: 200 });
  };
  try {
    provisionRuntime(repo);
    const contract = await agentUp(repo, { mode: "desktop" });
    NodeAssertStrict.default.deepEqual(startup, ["web started", "app returned 503", "app returned 200", "Electron started"]);
    NodeAssertStrict.default.equal(pageWaited, false);
    NodeAssertStrict.default.deepEqual(spawned, [["run", "dev", "--host", "127.0.0.1", "--port", "41258", "--strictPort"]]);
    NodeAssertStrict.default.deepEqual(NodeFS.readdirSync(pidsDir).sort(), ["desktop.pid", "web.pid"]);
    NodeAssertStrict.default.equal(launchContract.serverPort, null);
    NodeAssertStrict.default.equal(launchContract.healthUrl, null);
    NodeAssertStrict.default.match(launchContract.seedLogin.token, /^[0-9a-f-]{36}$/);
    NodeAssertStrict.default.equal(launchContract.seedLogin.token, contract.seedLogin.token);
  } finally {
    globalThis.fetch = originalFetch;
    restoreHooks();
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentUp --desktop stops the web process without launching Electron when the app never answers successfully", async () => {
  const repo = makeRepo();
  const { pidsDir } = getRuntimePaths(repo);
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  let desktopStarted = false;
  const stopped = [];
  const restoreHooks = setAgentUpTestHooks({
    stopRecordedRuntimePids: async () => ({ complete: true, unconfirmed: [] }),
    computeAvailablePorts: async () => ({ serverPort: 41_259, webPort: 41_260 }),
    getElectronBinary: () => process.execPath,
    spawnLogged: () => ({ pid: 81_022 }),
    startManagedDesktop: () => {
      desktopStarted = true;
      return { endpoint: "http://127.0.0.1:43004", pid: 81_023 };
    },
    stopPid: async (pid) => { stopped.push(pid); },
  });
  globalThis.fetch = async () => {
    Date.now = () => originalNow() + 180_000;
    return new Response(null, { status: 503 });
  };
  try {
    provisionRuntime(repo);
    await NodeAssertStrict.default.rejects(
      () => agentUp(repo, { mode: "desktop" }),
      /web app did not become reachable: http:\/\/127\.0\.0\.1:41260/,
    );
    NodeAssertStrict.default.equal(desktopStarted, false);
    NodeAssertStrict.default.deepEqual(stopped, [81_022]);
    NodeAssertStrict.default.deepEqual(NodeFS.readdirSync(pidsDir), []);
  } finally {
    Date.now = originalNow;
    globalThis.fetch = originalFetch;
    restoreHooks();
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("waitForDesktopPage bounds stalled CDP probes and rejects a different app path", async () => {
  let aborts = 0;
  const fetchImpl = async (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => {
      aborts += 1;
      reject(new DOMException("aborted", "AbortError"));
    }, { once: true });
  });

  await NodeAssertStrict.default.rejects(
    () => waitForDesktopPage("http://127.0.0.1:43001", "http://127.0.0.1:41252/app", {
      fetchImpl,
      intervalMs: 1,
      probeTimeoutMs: 10,
      timeoutMs: 40,
    }),
    /Electron did not open the managed app URL within 40ms/,
  );
  NodeAssertStrict.default.ok(aborts >= 1);

  await NodeAssertStrict.default.rejects(
    () => waitForDesktopPage("http://127.0.0.1:43001", "http://127.0.0.1:41252/app", {
      fetchImpl: async () => Response.json([{
        type: "page",
        url: "http://127.0.0.1:41252/app-preview",
        webSocketDebuggerUrl: "ws://127.0.0.1:43001/devtools/page/preview",
      }]),
      readPageLocation: async () => "http://127.0.0.1:41252/app?ready=1",
      intervalMs: 1,
      timeoutMs: 40,
    }),
    /Electron did not open the managed app URL within 40ms/,
  );
});

NodeTest.test("agentUp removes the desktop PID after managed page readiness fails", { timeout: 10_000 }, async () => {
  const repo = makeRepo();
  const paths = getRuntimePaths(repo);
  const originalFetch = globalThis.fetch;
  const children = [];
  const spawnChild = () => {
    const child = NodeChildProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    children.push(child);
    return { pid: child.pid };
  };
  const restoreHooks = setAgentUpTestHooks({
    stopRecordedRuntimePids: async () => ({ complete: true, unconfirmed: [] }),
    computeAvailablePorts: async () => ({ serverPort: 41_253, webPort: 41_254 }),
    getElectronBinary: () => process.execPath,
    spawnLogged: spawnChild,
    startManagedDesktop: () => {
      publishDesktopEndpoint(repo);
      return { ...spawnChild(), endpoint: "http://127.0.0.1:43002" };
    },
    stopManagedDesktop: () => ({ status: "stopped" }),
    waitForDesktopPage: async () => { throw new Error("managed app page did not load"); },
  });
  globalThis.fetch = async () => new Response("", { status: 200 });
  process.argv.push("--quiet");

  try {
    provisionRuntime(repo);
    await NodeAssertStrict.default.rejects(
      () => agentUp(repo, { mode: "desktop", wait: true }),
      /managed app page did not load/,
    );
    NodeAssertStrict.default.equal(NodeFS.existsSync(NodePath.join(paths.pidsDir, "desktop.pid")), false);
  } finally {
    process.argv.pop();
    globalThis.fetch = originalFetch;
    restoreHooks();
    for (const child of children) {
      if (child.exitCode === null) child.kill("SIGTERM");
    }
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentUp hides the console window for runtime child processes", async () => {
  const repo = makeRepo();
  const spawnOptions = [];
  const restoreHooks = setAgentUpTestHooks({
    stopRecordedRuntimePids: async () => ({ complete: true, unconfirmed: [] }),
    computeAvailablePorts: async () => ({ serverPort: 41_227, webPort: 41_228 }),
    getElectronBinary: () => process.execPath,
    spawnLogged: (_command, _args, options) => {
      spawnOptions.push(options);
      throw new Error("stop before real launch");
    },
  });

  try {
    provisionRuntime(repo);
    await NodeAssertStrict.default.rejects(() => agentUp(repo), /stop before real launch/);
    NodeAssertStrict.default.equal(spawnOptions.length, 1);
    NodeAssertStrict.default.equal(spawnOptions[0].windowsHide, true);
  } finally {
    restoreHooks();
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentReset empties the local database before it starts the real runtime transition", async () => {
  const repo = makeRepo();
  try {
    const paths = getRuntimePaths(repo);
    NodeFS.mkdirSync(paths.dbDir, { recursive: true });
    NodeFS.writeFileSync(paths.dbPath, "old database\n");
    const calls = [];
    await agentReset(repo, {
      down: async () => {
        calls.push("down");
        return { complete: true, unconfirmed: [] };
      },
      refreshDatabase: (receivedRepo) => {
        NodeAssertStrict.default.equal(receivedRepo, repo);
        NodeFS.writeFileSync(paths.dbPath, "snapshot\n");
        calls.push("snapshot");
      },
      up: async () => {
        NodeAssertStrict.default.equal(NodeFS.readFileSync(paths.dbPath, "utf8"), "snapshot\n");
        calls.push("up");
      },
    });
    NodeAssertStrict.default.deepEqual(calls, ["down", "snapshot", "up"]);
  } finally {
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentSetup prepares the database, keeping an opted-in seed, before fixture and bundle work", async () => {
  const repo = makeRepo();
  const calls = [];
  const restoreHooks = setAgentSetupTestHooks({
    ensureRuntimeDatabase: ({ repoRoot, refresh }) => {
      NodeAssertStrict.default.equal(repoRoot, repo);
      NodeAssertStrict.default.equal(refresh, undefined);
      calls.push("snapshot");
    },
    seedFixtureRepo: (repoRoot) => {
      NodeAssertStrict.default.equal(repoRoot, repo);
      calls.push("fixture");
      return getRuntimePaths(repo).fixtureRepoDir;
    },
    rebuildServerDevBundle: async ({ repoRoot }) => {
      NodeAssertStrict.default.equal(repoRoot, repo);
      calls.push("bundle");
    },
    buildDesktopMain: async (repoRoot) => {
      NodeAssertStrict.default.equal(repoRoot, repo);
      calls.push("desktop");
    },
  });

  try {
    await agentSetup(repo);
    NodeAssertStrict.default.deepEqual(calls, ["snapshot", "fixture", "bundle", "desktop"]);
  } finally {
    restoreHooks();
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentSetup refuses to replace a database while owned runtime PID evidence exists", async () => {
  const repo = makeRepo();
  const paths = getRuntimePaths(repo);
  NodeFS.mkdirSync(paths.pidsDir, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(paths.pidsDir, "server.pid"), "12345\n");
  const restoreHooks = setAgentSetupTestHooks({
    ensureRuntimeDatabase: () => { throw new Error("setup replaced the database while the runtime was active"); },
  });
  try {
    await NodeAssertStrict.default.rejects(() => agentSetup(repo), /Stop the agent runtime/);
  } finally {
    restoreHooks();
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentSetup stops before any setup work when the drive is nearly full", async () => {
  const repo = makeRepo();
  const restoreHooks = setAgentSetupTestHooks({
    readFreeBytes: () => 1024 ** 3,
    ensureRuntimeDatabase: () => { throw new Error("setup wrote to a nearly full drive"); },
  });
  try {
    await NodeAssertStrict.default.rejects(
      () => agentSetup(repo),
      new Error(
        `agent:setup needs 3.1 GB free on ${NodePath.parse(repo).root}, and only 1.00 GB is free. `
          + "Run `bun run agent:worktrees` to list worktrees that can be removed.",
      ),
    );
  } finally {
    restoreHooks();
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentSetup rejects linked runtime state before inspecting PID or session records", async (context) => {
  const repo = makeRepo();
  const external = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "runtime-setup-linked-"));
  const sentinel = NodePath.join(external, "sentinel");
  NodeFS.mkdirSync(NodePath.join(external, "pids"));
  NodeFS.writeFileSync(NodePath.join(external, "pids", "server.pid"), "999999\n");
  NodeFS.writeFileSync(NodePath.join(external, "electron-agent-runtime.json"), "{}\n");
  NodeFS.writeFileSync(sentinel, "external\n");
  let snapshotted = false;
  const restoreHooks = setAgentSetupTestHooks({ ensureRuntimeDatabase: () => { snapshotted = true; } });
  try {
    try {
      NodeFS.symlinkSync(external, NodePath.join(repo, ".dev"), process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      context.skip(`links unavailable: ${error.message}`);
      return;
    }
    await NodeAssertStrict.default.rejects(() => agentSetup(repo), /runtime directory must not be a link/);
    NodeAssertStrict.default.equal(snapshotted, false);
    NodeAssertStrict.default.equal(NodeFS.readFileSync(sentinel, "utf8"), "external\n");
  } finally {
    restoreHooks();
    NodeFS.rmSync(repo, { recursive: true, force: true });
    NodeFS.rmSync(external, { recursive: true, force: true });
  }
});

NodeTest.test("agentUp rejects linked runtime directories before launching children", async (context) => {
  const repo = makeRepo();
  const external = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "runtime-up-linked-"));
  const sentinel = NodePath.join(external, "sentinel");
  NodeFS.writeFileSync(sentinel, "external\n");
  let spawned = false;
  const restoreHooks = setAgentUpTestHooks({ spawnLogged: () => { spawned = true; } });
  try {
    NodeFS.mkdirSync(NodePath.join(repo, ".dev"));
    try {
      NodeFS.symlinkSync(external, NodePath.join(repo, ".dev", "logs"), process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      context.skip(`links unavailable: ${error.message}`);
      return;
    }
    await NodeAssertStrict.default.rejects(() => agentUp(repo), /runtime directory must not be a link/);
    NodeAssertStrict.default.equal(spawned, false);
    NodeAssertStrict.default.equal(NodeFS.readFileSync(sentinel, "utf8"), "external\n");
  } finally {
    restoreHooks();
    NodeFS.rmSync(repo, { recursive: true, force: true });
    NodeFS.rmSync(external, { recursive: true, force: true });
  }
});

NodeTest.test("agentUp rejects a linked runtime root before creating runtime state", async (context) => {
  const repo = makeRepo();
  const external = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "runtime-up-root-linked-"));
  const sentinel = NodePath.join(external, "sentinel");
  NodeFS.writeFileSync(sentinel, "external\n");
  try {
    try {
      NodeFS.symlinkSync(external, NodePath.join(repo, ".dev"), process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      context.skip(`links unavailable: ${error.message}`);
      return;
    }
    await NodeAssertStrict.default.rejects(() => agentUp(repo), /runtime directory must not be a link/);
    NodeAssertStrict.default.equal(NodeFS.readFileSync(sentinel, "utf8"), "external\n");
  } finally {
    NodeFS.rmSync(repo, { recursive: true, force: true });
    NodeFS.rmSync(external, { recursive: true, force: true });
  }
});

NodeTest.test("agentDown rejects linked runtime records without reading or stopping external state", async (context) => {
  const repo = makeRepo();
  const external = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "runtime-down-linked-"));
  const sentinel = NodePath.join(external, "server.pid");
  NodeFS.writeFileSync(sentinel, "999999\n");
  let stopped = false;
  try {
    const paths = getRuntimePaths(repo);
    NodeFS.mkdirSync(paths.pidsDir, { recursive: true });
    try {
      NodeFS.symlinkSync(sentinel, NodePath.join(paths.pidsDir, "server.pid"), "file");
    } catch (error) {
      context.skip(`links unavailable: ${error.message}`);
      return;
    }
    await NodeAssertStrict.default.rejects(() => agentDown(repo, { stop: () => { stopped = true; } }), /runtime PID file must not be a link/);
    NodeAssertStrict.default.equal(stopped, false);
    NodeAssertStrict.default.equal(NodeFS.readFileSync(sentinel, "utf8"), "999999\n");
  } finally {
    NodeFS.rmSync(repo, { recursive: true, force: true });
    NodeFS.rmSync(external, { recursive: true, force: true });
  }
});

NodeTest.test("agentDown rejects a linked runtime root before reading external contracts", async (context) => {
  const repo = makeRepo();
  const external = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "runtime-down-root-linked-"));
  const sentinel = NodePath.join(external, "ports.json");
  NodeFS.writeFileSync(sentinel, "external\n");
  try {
    try {
      NodeFS.symlinkSync(external, NodePath.join(repo, ".dev"), process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      context.skip(`links unavailable: ${error.message}`);
      return;
    }
    await NodeAssertStrict.default.rejects(() => agentDown(repo), /runtime directory must not be a link/);
    NodeAssertStrict.default.equal(NodeFS.readFileSync(sentinel, "utf8"), "external\n");
  } finally {
    NodeFS.rmSync(repo, { recursive: true, force: true });
    NodeFS.rmSync(external, { recursive: true, force: true });
  }
});

NodeTest.test("agentUp cleans the managed desktop session when desktop PID registration fails", async () => {
  const repo = makeRepo();
  const restoreFetch = mockReachableWebApp();
  let desktopStopped = false;
  const restoreHooks = setAgentUpTestHooks({
    stopRecordedRuntimePids: async () => ({ complete: true, unconfirmed: [] }),
    computeAvailablePorts: async () => ({ serverPort: 41_271, webPort: 41_272 }),
    getElectronBinary: () => process.execPath,
    spawnLogged: () => ({ pid: 81_071 }),
    startManagedDesktop: () => {
      NodeFS.writeFileSync(NodePath.join(getRuntimePaths(repo).devDir, "electron-agent-runtime.json"), "session\n");
      return { endpoint: "http://127.0.0.1:43007", pid: 81_073 };
    },
    stopManagedDesktop: async () => {
      desktopStopped = true;
      NodeFS.rmSync(NodePath.join(getRuntimePaths(repo).devDir, "electron-agent-runtime.json"));
      return { status: "stopped" };
    },
    writePid: (_paths, name, pid) => {
      if (name === "desktop") throw new Error("cannot record desktop PID");
      return NodePath.join(getRuntimePaths(repo).pidsDir, `${name}-${pid}.pid`);
    },
  });
  try {
    provisionRuntime(repo);
    await NodeAssertStrict.default.rejects(() => agentUp(repo, { mode: "desktop" }), /cannot record desktop PID/);
    NodeAssertStrict.default.equal(desktopStopped, true);
    NodeAssertStrict.default.equal(NodeFS.existsSync(NodePath.join(getRuntimePaths(repo).devDir, "electron-agent-runtime.json")), false);
  } finally {
    restoreFetch();
    restoreHooks();
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentUp retains the desktop records when readiness fails and the Electron stop is unconfirmed", async () => {
  const repo = makeRepo();
  const paths = getRuntimePaths(repo);
  const sessionFile = NodePath.join(paths.devDir, "electron-agent-runtime.json");
  const restoreFetch = mockReachableWebApp();
  const restoreHooks = setAgentUpTestHooks({
    computeAvailablePorts: async () => ({ serverPort: 41_273, webPort: 41_274 }),
    getElectronBinary: () => process.execPath,
    spawnLogged: () => ({ pid: 81_074 }),
    startManagedDesktop: () => {
      NodeFS.writeFileSync(sessionFile, "session\n");
      publishDesktopEndpoint(repo);
      return { endpoint: "http://127.0.0.1:43007", pid: 81_075 };
    },
    waitForDesktopPage: async () => { throw new Error("desktop page failed readiness"); },
    stopManagedDesktop: async () => ({ status: "unconfirmed", reason: "taskkill timed out" }),
    stopPid: async () => {},
  });
  try {
    provisionRuntime(repo);
    await NodeAssertStrict.default.rejects(
      () => agentUp(repo, { mode: "desktop", wait: true }),
      { name: "AggregateError", message: /desktop page failed readiness.*PID 81075/ },
    );
    NodeAssertStrict.default.equal(NodeFS.readFileSync(NodePath.join(paths.pidsDir, "desktop.pid"), "utf8"), "81075\n");
    NodeAssertStrict.default.equal(NodeFS.existsSync(sessionFile), true);
    NodeAssertStrict.default.equal(readPortsFile(repo).serverPort, 19_504);
  } finally {
    restoreFetch();
    restoreHooks();
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentUp rejects a linked managed desktop user-data directory before spawning", async (context) => {
  const repo = makeRepo();
  const paths = getRuntimePaths(repo);
  const external = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "runtime-desktop-linked-"));
  const sentinel = NodePath.join(external, "sentinel");
  NodeFS.writeFileSync(sentinel, "external\n");
  let spawned = false;
  const restoreHooks = setAgentUpTestHooks({ spawnLogged: () => { spawned = true; } });
  try {
    NodeFS.mkdirSync(paths.devDir, { recursive: true });
    try {
      NodeFS.symlinkSync(external, NodePath.join(paths.devDir, "electron-agent-runtime"), process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      context.skip(`links unavailable: ${error.message}`);
      return;
    }
    await NodeAssertStrict.default.rejects(() => agentUp(repo, { mode: "desktop" }), /managed desktop user-data directory must not be a link/);
    NodeAssertStrict.default.equal(spawned, false);
    NodeAssertStrict.default.equal(NodeFS.readFileSync(sentinel, "utf8"), "external\n");
  } finally {
    restoreHooks();
    NodeFS.rmSync(repo, { recursive: true, force: true });
    NodeFS.rmSync(external, { recursive: true, force: true });
  }
});

NodeTest.test("agentUp stops the captured server when server PID persistence fails", async () => {
  const repo = makeRepo();
  const stopped = [];
  const restoreHooks = setAgentUpTestHooks({
    stopRecordedRuntimePids: async () => ({ complete: true, unconfirmed: [] }),
    computeAvailablePorts: async () => ({ serverPort: 41_281, webPort: 41_282 }),
    getElectronBinary: () => process.execPath,
    spawnLogged: () => ({ pid: 81_081 }),
    writePid: () => { throw new Error("cannot record server PID"); },
    stopPid: async (pid) => { stopped.push(pid); },
  });
  try {
    provisionRuntime(repo);
    await NodeAssertStrict.default.rejects(() => agentUp(repo), /cannot record server PID/);
    NodeAssertStrict.default.deepEqual(stopped, [81_081]);
  } finally {
    restoreHooks();
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentUp stops captured web and server processes when web PID persistence fails", async () => {
  const repo = makeRepo();
  const stopped = [];
  let spawned = 0;
  const restoreHooks = setAgentUpTestHooks({
    stopRecordedRuntimePids: async () => ({ complete: true, unconfirmed: [] }),
    computeAvailablePorts: async () => ({ serverPort: 41_283, webPort: 41_284 }),
    getElectronBinary: () => process.execPath,
    spawnLogged: () => ({ pid: spawned++ === 0 ? 81_083 : 81_084 }),
    writePid: (_paths, name) => {
      if (name === "web") throw new Error("cannot record web PID");
      return NodePath.join(getRuntimePaths(repo).pidsDir, "server.pid");
    },
    stopPid: async (pid) => { stopped.push(pid); },
  });
  try {
    provisionRuntime(repo);
    await NodeAssertStrict.default.rejects(() => agentUp(repo), /cannot record web PID/);
    NodeAssertStrict.default.deepEqual(stopped, [81_084, 81_083]);
  } finally {
    restoreHooks();
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentUp falls back to the captured desktop PID when managed cleanup rejects", async () => {
  const repo = makeRepo();
  const restoreFetch = mockReachableWebApp();
  const paths = getRuntimePaths(repo);
  const stopped = [];
  const restoreHooks = setAgentUpTestHooks({
    stopRecordedRuntimePids: async () => ({ complete: true, unconfirmed: [] }),
    computeAvailablePorts: async () => ({ serverPort: 41_285, webPort: 41_286 }),
    getElectronBinary: () => process.execPath,
    spawnLogged: () => ({ pid: 81_085 }),
    startManagedDesktop: () => {
      NodeFS.writeFileSync(NodePath.join(paths.devDir, "electron-agent-runtime.json"), "session\n");
      return { endpoint: "http://127.0.0.1:43008", pid: 81_087 };
    },
    stopManagedDesktop: async () => { throw new Error("managed desktop cleanup failed"); },
    writePid: (_paths, name, pid) => {
      if (name === "desktop") throw new Error("cannot record desktop PID");
      const file = NodePath.join(paths.pidsDir, `${name}.pid`);
      NodeFS.writeFileSync(file, `${pid}\n`);
      return file;
    },
    stopPid: async (pid) => { stopped.push(pid); },
  });
  try {
    provisionRuntime(repo);
    let error;
    try {
      await agentUp(repo, { mode: "desktop" });
    } catch (caught) {
      error = caught;
    }
    NodeAssertStrict.default.match(error.message, /cannot record desktop PID/);
    NodeAssertStrict.default.deepEqual(stopped, [81_087, 81_085]);
    NodeAssertStrict.default.equal(NodeFS.existsSync(NodePath.join(paths.devDir, "electron-agent-runtime.json")), false);
    NodeAssertStrict.default.equal(NodeFS.existsSync(NodePath.join(paths.pidsDir, "server.pid")), false);
    NodeAssertStrict.default.equal(NodeFS.existsSync(NodePath.join(paths.pidsDir, "web.pid")), false);
  } finally {
    restoreFetch();
    restoreHooks();
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentUp retains the desktop session when managed and captured cleanup both fail", async () => {
  const repo = makeRepo();
  const restoreFetch = mockReachableWebApp();
  const paths = getRuntimePaths(repo);
  const restoreHooks = setAgentUpTestHooks({
    stopRecordedRuntimePids: async () => ({ complete: true, unconfirmed: [] }),
    computeAvailablePorts: async () => ({ serverPort: 41_287, webPort: 41_288 }),
    getElectronBinary: () => process.execPath,
    spawnLogged: (() => { let pid = 81_088; return () => ({ pid: pid++ }); })(),
    startManagedDesktop: () => {
      NodeFS.writeFileSync(NodePath.join(paths.devDir, "electron-agent-runtime.json"), "session\n");
      return { endpoint: "http://127.0.0.1:43009", pid: 81_090 };
    },
    stopManagedDesktop: async () => { throw new Error("managed desktop cleanup failed"); },
    writePid: (_paths, name, pid) => {
      if (name === "desktop") throw new Error("cannot record desktop PID");
      const file = NodePath.join(paths.pidsDir, `${name}.pid`);
      NodeFS.writeFileSync(file, `${pid}\n`);
      return file;
    },
    stopPid: async (pid) => {
      if (pid === 81_090) throw new Error("captured desktop cleanup failed");
    },
  });
  try {
    provisionRuntime(repo);
    await NodeAssertStrict.default.rejects(() => agentUp(repo, { mode: "desktop" }), /cannot record desktop PID/);
    NodeAssertStrict.default.equal(NodeFS.existsSync(NodePath.join(paths.devDir, "electron-agent-runtime.json")), true);
  } finally {
    restoreFetch();
    restoreHooks();
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentUp stops the captured desktop PID when managed cleanup reports not-running", async () => {
  const repo = makeRepo();
  const restoreFetch = mockReachableWebApp();
  const paths = getRuntimePaths(repo);
  const stopped = [];
  const restoreHooks = setAgentUpTestHooks({
    stopRecordedRuntimePids: async () => ({ complete: true, unconfirmed: [] }),
    computeAvailablePorts: async () => ({ serverPort: 41_289, webPort: 41_290 }),
    getElectronBinary: () => process.execPath,
    spawnLogged: (() => { let pid = 81_091; return () => ({ pid: pid++ }); })(),
    startManagedDesktop: () => {
      NodeFS.writeFileSync(NodePath.join(paths.devDir, "electron-agent-runtime.json"), "session\n");
      return { endpoint: "http://127.0.0.1:43010", pid: 81_093 };
    },
    stopManagedDesktop: async () => ({ status: "not-running" }),
    writePid: (_paths, name, pid) => {
      if (name === "desktop") throw new Error("cannot record desktop PID");
      const file = NodePath.join(paths.pidsDir, `${name}.pid`);
      NodeFS.writeFileSync(file, `${pid}\n`);
      return file;
    },
    stopPid: async (pid) => { stopped.push(pid); },
  });
  try {
    provisionRuntime(repo);
    await NodeAssertStrict.default.rejects(() => agentUp(repo, { mode: "desktop" }), /cannot record desktop PID/);
    NodeAssertStrict.default.equal(stopped[0], 81_093);
    NodeAssertStrict.default.equal(NodeFS.existsSync(NodePath.join(paths.devDir, "electron-agent-runtime.json")), false);
  } finally {
    restoreFetch();
    restoreHooks();
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("startElectron rejects linked user-data paths before Electron resolution", async (context) => {
  const repo = makeRepo();
  const paths = getRuntimePaths(repo);
  const external = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "runtime-electron-helper-linked-"));
  const sentinel = NodePath.join(external, "sentinel");
  NodeFS.mkdirSync(NodePath.join(repo, "scripts", "agent"), { recursive: true });
  NodeFS.copyFileSync(NodePath.resolve(process.cwd(), "scripts", "agent", "runtime-contract.mjs"), NodePath.join(repo, "scripts", "agent", "runtime-contract.mjs"));
  NodeFS.writeFileSync(sentinel, "external\n");
  try {
    writeGracefulRuntimeContract(repo, 41_291);
    try {
      NodeFS.symlinkSync(external, NodePath.join(paths.devDir, "electron-agent-runtime"), process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      context.skip(`links unavailable: ${error.message}`);
      return;
    }
    await NodeAssertStrict.default.rejects(
      () => startElectron(repo, { sessionFileName: "electron-agent-runtime.json", waitForDebugger: false }),
      /managed desktop user-data directory must not be a link/,
    );
    NodeFS.rmSync(NodePath.join(paths.devDir, "electron-agent-runtime"));
    NodeFS.mkdirSync(NodePath.join(paths.devDir, "electron-agent-runtime"));
    NodeFS.symlinkSync(external, NodePath.join(paths.devDir, "electron-agent-runtime", "runtime"), process.platform === "win32" ? "junction" : "dir");
    await NodeAssertStrict.default.rejects(
      () => startElectron(repo, { sessionFileName: "electron-agent-runtime.json", waitForDebugger: false }),
      /managed desktop runtime directory must not be a link/,
    );
    NodeAssertStrict.default.equal(NodeFS.readFileSync(sentinel, "utf8"), "external\n");
  } finally {
    NodeFS.rmSync(repo, { recursive: true, force: true });
    NodeFS.rmSync(external, { recursive: true, force: true });
  }
});

NodeTest.test("PID records remain until owned termination completes", async () => {
  const repo = makeRepo();
  let releaseTermination;
  let terminationStarted = false;
  const termination = new Promise((resolve) => {
    releaseTermination = resolve;
  });

  try {
    const paths = getRuntimePaths(repo);
    NodeFS.mkdirSync(paths.pidsDir, { recursive: true });
    const pidFile = NodePath.join(paths.pidsDir, "server.pid");
    NodeFS.writeFileSync(pidFile, "999998\n");

    const stopping = stopRecordedPidFile(pidFile, {
      repoRoot: repo,
      stop: async () => {
        terminationStarted = true;
        await termination;
      },
    });

    await waitUntil(() => terminationStarted, {
      timeoutMs: 5_000,
      intervalMs: 5,
      message: "owned termination did not start",
    });
    NodeAssertStrict.default.equal(NodeFS.existsSync(pidFile), true);

    releaseTermination();
    await stopping;
    NodeAssertStrict.default.equal(NodeFS.existsSync(pidFile), false);
  } finally {
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("PID records remain when owned termination fails", async () => {
  const repo = makeRepo();
  try {
    const paths = getRuntimePaths(repo);
    NodeFS.mkdirSync(paths.pidsDir, { recursive: true });
    const pidFile = NodePath.join(paths.pidsDir, "server.pid");
    NodeFS.writeFileSync(pidFile, "999998\n");

    await NodeAssertStrict.default.rejects(
      () => stopRecordedPidFile(pidFile, {
        repoRoot: repo,
        stop: async () => {
          throw new Error("permission denied");
        },
      }),
      /permission denied/,
    );
    NodeAssertStrict.default.equal(NodeFS.existsSync(pidFile), true);
  } finally {
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentDown waits for owned termination before returning", async () => {
  const repo = makeRepo();
  let releaseTermination;
  let terminationStarted = false;
  const termination = new Promise((resolve) => {
    releaseTermination = resolve;
  });

  try {
    const paths = getRuntimePaths(repo);
    NodeFS.mkdirSync(paths.pidsDir, { recursive: true });
    const pidFile = NodePath.join(paths.pidsDir, "server.pid");
    NodeFS.writeFileSync(pidFile, "999998\n");

    const stopping = agentDown(repo, {
      stop: async () => {
        terminationStarted = true;
        await termination;
      },
    });

    await waitUntil(() => terminationStarted, {
      timeoutMs: 5_000,
      intervalMs: 5,
      message: "owned shutdown did not start",
    });
    NodeAssertStrict.default.equal(NodeFS.existsSync(pidFile), true);

    releaseTermination();
    await stopping;
    NodeAssertStrict.default.equal(NodeFS.existsSync(pidFile), false);
  } finally {
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("desktop PID remains until the managed desktop process tree stops", async () => {
  const repo = makeRepo();
  const pidFile = NodePath.join(getRuntimePaths(repo).pidsDir, "desktop.pid");
  NodeFS.mkdirSync(NodePath.dirname(pidFile), { recursive: true });
  NodeFS.writeFileSync(pidFile, "999998\n");
  let releaseStop;
  const stopped = new Promise((resolve) => { releaseStop = resolve; });
  try {
    const stopping = stopRecordedDesktopPidFile(pidFile, repo, {
      stopManagedDesktop: async () => {
        await stopped;
        return { status: "stopped" };
      },
    });
    await new Promise((resolve) => setImmediate(resolve));
    NodeAssertStrict.default.equal(NodeFS.existsSync(pidFile), true);
    releaseStop();
    await stopping;
    NodeAssertStrict.default.equal(NodeFS.existsSync(pidFile), false);
  } finally {
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentDown removes the desktop PID file when Electron already stopped", async () => {
  const repo = makeRepo();
  const pidFile = NodePath.join(getRuntimePaths(repo).pidsDir, "desktop.pid");
  NodeFS.mkdirSync(NodePath.dirname(pidFile), { recursive: true });
  NodeFS.writeFileSync(pidFile, "999998\n");
  try {
    await agentDown(repo, {
      stopManagedDesktop: async () => ({ pid: 999998, status: "already-stopped" }),
    });
    NodeAssertStrict.default.equal(NodeFS.existsSync(pidFile), false);
  } finally {
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentDown keeps the desktop PID file when Electron shutdown is unconfirmed", async () => {
  const repo = makeRepo();
  const pidFile = NodePath.join(getRuntimePaths(repo).pidsDir, "desktop.pid");
  NodeFS.mkdirSync(NodePath.dirname(pidFile), { recursive: true });
  NodeFS.writeFileSync(pidFile, "999998\n");
  try {
    const result = await agentDown(repo, {
      stopManagedDesktop: async () => ({
        pid: 999998,
        status: "unconfirmed",
        reason: "Reading the Electron command line timed out",
      }),
    });
    NodeAssertStrict.default.deepEqual(result, { complete: false, unconfirmed: ["desktop.pid"] });
    NodeAssertStrict.default.equal(NodeFS.existsSync(pidFile), true);
  } finally {
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("desktop PID remains when managed desktop cleanup rejects", async () => {
  const repo = makeRepo();
  const paths = getRuntimePaths(repo);
  NodeFS.mkdirSync(paths.pidsDir, { recursive: true });
  const pidFile = NodePath.join(paths.pidsDir, "desktop.pid");
  NodeFS.writeFileSync(pidFile, "999998\n");
  try {
    await NodeAssertStrict.default.rejects(
      () => stopRecordedDesktopPidFile(pidFile, repo, {
        stopManagedDesktop: async () => { throw new Error("desktop stop failed"); },
      }),
      /desktop stop failed/,
    );
    NodeAssertStrict.default.equal(NodeFS.existsSync(pidFile), true);
  } finally {
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentReset and agentUp refuse to replace a runtime with an unconfirmed Electron stop", async () => {
  const repo = makeRepo();
  const paths = getRuntimePaths(repo);
  const pidFile = NodePath.join(paths.pidsDir, "desktop.pid");
  const stopRuntime = (root) => agentDown(root, {
    stopManagedDesktop: async () => ({
      pid: 999998,
      status: "unconfirmed",
      reason: "Reading the Electron command line timed out",
    }),
  });
  const restoreHooks = setAgentUpTestHooks({
    stopRecordedRuntimePids: stopRuntime,
    computeAvailablePorts: () => NodeAssertStrict.default.fail("startup must stop before allocating ports"),
  });
  try {
    provisionRuntime(repo);
    writeGracefulRuntimeContract(repo, null, "desktop");
    NodeFS.mkdirSync(paths.pidsDir, { recursive: true });
    NodeFS.writeFileSync(pidFile, "999998\n");
    const originalContract = NodeFS.readFileSync(paths.portsFile, "utf8");
    await NodeAssertStrict.default.rejects(() => agentReset(repo, {
      down: stopRuntime,
      refreshDatabase: () => NodeAssertStrict.default.fail("reset must leave the database alone"),
      up: () => NodeAssertStrict.default.fail("reset must not start a replacement runtime"),
    }), /runtime did not stop cleanly/);
    await NodeAssertStrict.default.rejects(() => agentUp(repo, { mode: "desktop" }), /runtime did not stop cleanly/);
    NodeAssertStrict.default.equal(NodeFS.readFileSync(paths.portsFile, "utf8"), originalContract);
    NodeAssertStrict.default.equal(NodeFS.existsSync(pidFile), true);
  } finally {
    restoreHooks();
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("agentReset does not start replacement before shutdown completes", async () => {
  const repo = makeRepo();
  let releaseShutdown;
  let shutdownStarted = false;
  const shutdown = new Promise((resolve) => {
    releaseShutdown = resolve;
  });

  try {
    const paths = getRuntimePaths(repo);
    NodeFS.mkdirSync(paths.dbDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(paths.dbDir, "app.sqlite"), "keep\n");
    writeGracefulRuntimeContract(repo, 19_504, "desktop");

    const resetting = agentReset(repo, {
      down: async () => {
        shutdownStarted = true;
        await shutdown;
        NodeFS.unlinkSync(paths.portsFile);
        return { complete: true, unconfirmed: [] };
      },
      refreshDatabase: () => NodeFS.writeFileSync(paths.dbPath, "snapshot\n"),
      up: async (_repo, { mode }) => {
        NodeAssertStrict.default.equal(mode, "desktop");
        NodeAssertStrict.default.equal(NodeFS.existsSync(paths.dbPath), true);
        NodeAssertStrict.default.equal(NodeFS.readFileSync(paths.dbPath, "utf8"), "snapshot\n");
      },
    });

    await waitUntil(() => shutdownStarted, {
      timeoutMs: 5_000,
      intervalMs: 5,
      message: "shutdown did not start",
    });
    NodeAssertStrict.default.equal(NodeFS.existsSync(paths.dbDir), true);

    releaseShutdown();
    await resetting;
  } finally {
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("dev web single-instance flag preserves explicit false legacy mode", () => {
  NodeAssertStrict.default.equal(resolveDevSingleInstanceFlag("false"), false);
  NodeAssertStrict.default.equal(resolveDevSingleInstanceFlag("0"), false);
  NodeAssertStrict.default.equal(resolveDevSingleInstanceFlag("no"), false);
  NodeAssertStrict.default.equal(resolveDevSingleInstanceFlag("off"), false);
});

NodeTest.test("dev:server SIGTERM stops the Bun server without a Vite reference error", { timeout: 75_000 }, async () => {
  // An empty home keeps the launcher from seeding this test from the developer's real ~/.mcode database.
  const emptyHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "dev-web-home-"));
  const child = NodeChildProcess.spawn(process.execPath, ["scripts/dev-web.mjs", "--server-only"], {
    cwd: NodePath.resolve(process.cwd()),
    env: { ...process.env, HOME: emptyHome, USERPROFILE: emptyHome },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  let errors = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    errors += chunk;
  });

  try {
    const port = await waitForServerPort(() => output);
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    NodeAssertStrict.default.equal(health.ok, true);

    child.kill("SIGTERM");
    await NodeEvents.once(child, "exit");

    await waitForServerStop(port);
    NodeAssertStrict.default.doesNotMatch(errors, /ReferenceError.*vite/i);
  } finally {
    if (child.exitCode === null) child.kill("SIGTERM");
    NodeFS.rmSync(emptyHome, { recursive: true, force: true });
  }
});

NodeTest.test("server stop polling does not treat a self-caused probe timeout as stopped", { timeout: 2_000 }, async () => {
  const originalFetch = globalThis.fetch;
  let probes = 0;
  globalThis.fetch = async (_url, { signal }) => {
    probes += 1;
    await new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        const error = new Error("probe timed out");
        error.name = "AbortError";
        reject(error);
      }, { once: true });
    });
  };

  try {
    await NodeAssertStrict.default.rejects(
      () => waitForServerStop(41_999, { timeoutMs: 120, intervalMs: 5, probeTimeoutMs: 20 }),
      /dev:server still responds on port 41999 after SIGTERM/,
    );
    NodeAssertStrict.default.ok(probes >= 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/** Waits for dev-web to report the server-only health port. */
async function waitForServerPort(readOutput) {
  return waitUntil(() => {
    const match = /Server ready on port (\d+)/.exec(readOutput());
    if (match) return Number(match[1]);
    return false;
  }, {
    timeoutMs: 30_000,
    intervalMs: 100,
    message: () => `dev:server did not become ready: ${readOutput()}`,
  });
}

/** Waits for the server-only child to release its health endpoint. */
async function waitForServerStop(
  port,
  { timeoutMs = 5_000, intervalMs = 100, probeTimeoutMs = 1_000 } = {},
) {
  return waitUntil(async () => {
    const controller = new AbortController();
    const probeTimer = setTimeout(() => controller.abort(), probeTimeoutMs);
    try {
      await fetch(`http://127.0.0.1:${port}/health`, { signal: controller.signal });
      return false;
    } catch (error) {
      if (controller.signal.aborted) return false;
      return error?.code === "ECONNREFUSED"
        || error?.cause?.code === "ECONNREFUSED"
        || /unable to connect/i.test(error?.message ?? "");
    } finally {
      clearTimeout(probeTimer);
    }
  }, {
    timeoutMs,
    intervalMs,
    message: () => `dev:server still responds on port ${port} after SIGTERM`,
  });
}

/** Polls a bounded condition and returns its first truthy value. */
async function waitUntil(predicate, { timeoutMs, intervalMs, message }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, intervalMs));
  }
  throw new Error(typeof message === "function" ? message() : message);
}

/**
 * Creates a minimal git repository for runtime lifecycle tests.
 *
 * @returns {string}
 */
function makeRepo() {
  const dir = NodeFS.mkdtempSync(NodePath.resolve(NodeOS.tmpdir(), "runtime-lifecycle-"));
  NodeFS.mkdirSync(dir, { recursive: true });
  NodeChildProcess.execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  NodeFS.writeFileSync(NodePath.join(dir, ".gitignore"), ".dev/\n");
  return dir;
}

/**
 * Creates the minimal provisioned state that agentUp expects.
 *
 * @param {string} repo
 */
function provisionRuntime(repo) {
  const paths = getRuntimePaths(repo);
  NodeFS.mkdirSync(paths.dbDir, { recursive: true });
  NodeFS.writeFileSync(paths.dbPath, "test database\n");
  markRuntimeDatabase(repo, "empty");
  seedFixtureRepo(repo);
  const serverBundle = NodePath.resolve(repo, "apps", "desktop", "dist", "server", "server.cjs");
  NodeFS.mkdirSync(NodePath.dirname(serverBundle), { recursive: true });
  NodeFS.writeFileSync(serverBundle, "// bundle\n");
  const desktopMain = NodePath.resolve(repo, "apps", "desktop", "dist", "main", "main.cjs");
  NodeFS.mkdirSync(NodePath.dirname(desktopMain), { recursive: true });
  NodeFS.writeFileSync(desktopMain, "// desktop main\n");
}

/** Writes a runtime contract for tests that start from a recorded runtime. */
function writeGracefulRuntimeContract(repo, serverPort, mode = "web") {
  writePortsFile(buildPortsContract({
    repoRoot: repo,
    mode,
    serverPort,
    webPort: 41_124,
    instanceToken: "instance-token-abc1234567890abc1234567890",
    worktreeIdentity: repo,
    seedLogin: {
      email: "agent@seed.local",
      token: "seed-token",
      authHeader: "Bearer seed-token",
      cookieName: "mcode-auth",
    },
  }), repo);
}

function publishDesktopEndpoint(repo) {
  const contract = readPortsFile(repo);
  writePortsFile({ ...contract, serverPort: 19_504, healthUrl: "http://127.0.0.1:19504/health" }, repo);
}

function mockReachableWebApp() {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 200 });
  return () => { globalThis.fetch = originalFetch; };
}
