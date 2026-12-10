import "reflect-metadata";
import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as NodeModule from "node:module";
import { build } from "esbuild";
import { PtyHostSupervisor } from "../pty-host-supervisor.js";
import { TerminalIoWorker, createTerminalIoWorker } from "../../io/worker-pty-host-child.js";
import { InMemoryPtyHostCleanupLedger } from "../../testing/in-memory-pty-host-cleanup-ledger.js";
import { connectDataSocket } from "../../io/__tests__/data-socket-reader.js";
import { actionTerminalTestFixture, ACTION_TEST_THREAD } from "../../testing/action-terminal-test-fixture.js";
import type { WorkspaceEnvironmentActionRun } from "@mcode/contracts/models/workspace-environment";
import { ProjectActionService, PROJECT_ACTION_CLOCK_TOKEN, PROJECT_ACTION_RUN_ID_FACTORY_TOKEN } from "../../../projects/environment/project-action-service.js";
import { ProjectActionRunRepo } from "../../../projects/environment/persistence/project-action-run-repo.js";
import { WorkspaceEnvironmentService } from "../../../projects/environment/workspace-environment-service.js";
import { TERMINAL_BACKEND_TOKEN } from "../../backends/terminal-backend.js";

const DATA_TOKEN = "data-socket-token";

async function createRealHost(root: string) {
  const nativeRequire = NodeModule.createRequire(import.meta.url);
  const desktopRequire = NodeModule.createRequire(NodePath.resolve("../desktop/package.json"));
  const executablePath: unknown = desktopRequire("electron");
  if (typeof executablePath !== "string") throw new Error("Electron host executable is unavailable");
  const entryPath = NodePath.join(root, "pty-host.cjs");
  await build({
    entryPoints: [NodePath.resolve("src/features/terminal/host/pty-host-entry.ts")],
    outfile: entryPath, bundle: true, platform: "node", target: "node22", format: "cjs",
    external: ["node-pty", "koffi"],
    banner: { js: 'var __importMetaUrl = require("url").pathToFileURL(__filename).href;' },
    define: { "import.meta.url": "__importMetaUrl" },
  });
  const workers: Worker[] = [];
  const terminalIo = new TerminalIoWorker({
    authToken: DATA_TOKEN, singleInstance: false, instanceToken: null, worktreeIdentity: null,
    hostname: "127.0.0.1", port: 0,
  }, (data) => {
    const worker = createTerminalIoWorker(data);
    workers.push(worker);
    return worker;
  });
  const host = new PtyHostSupervisor({
    platform: "windows", cleanupLedger: new InMemoryPtyHostCleanupLedger(),
    startupTimeoutMs: 20000, heartbeatDegradedMs: 5000, heartbeatUnhealthyMs: 10000, operationTimeoutMs: 20000,
    commands: terminalIo,
    spawnHost: (hostGeneration) => terminalIo.spawnHost({
      platform: "win32", architecture: process.arch, entryPath, executablePath,
      env: {
        ...process.env, ELECTRON_RUN_AS_NODE: "1",
        NODE_PATH: ["node-pty", "koffi"]
          .map((name) => NodePath.dirname(NodePath.dirname(nativeRequire.resolve(`${name}/package.json`))))
          .join(NodePath.delimiter),
      },
    }, hostGeneration),
  });
  return { host, terminalIo, workers, dataSocketUrl: terminalIo.dataChannelReady().then(({ port }) => `ws://127.0.0.1:${port}/?token=${DATA_TOKEN}`) };
}

describe.runIf(process.platform === "win32")("action terminal with a real Windows PTY", () => {
  it("reattaches an approval-pending view after worker loss and delivers its command echo and output", async () => {
    const fixtureRoot = NodePath.resolve("../..", ".dev/fixture-repo");
    await NodeFSPromises.mkdir(fixtureRoot, { recursive: true });
    const root = await NodeFSPromises.mkdtemp(NodePath.join(fixtureRoot, "action-worker-loss-"));
    const { host, workers, dataSocketUrl } = await createRealHost(root);
    const fixture = actionTerminalTestFixture(host, root, {
      id: "certified:windows-cmd", name: "Command Prompt", executable: process.env.ComSpec ?? "cmd.exe",
      arguments: ["/Q"], platform: "windows", source: "certified",
    });
    const environment = new WorkspaceEnvironmentService({
      mcodeDir: NodePath.join(root, "data"), platform: "windows",
      threads: fixture.threads, workspaces: fixture.workspaces, terminalCommands: fixture.commands,
    });
    const runs = new Map<string, WorkspaceEnvironmentActionRun>();
    fixture.scope.registerInstance<unknown>(ProjectActionRunRepo, {
      get: (_threadId: string, actionId: string) => runs.get(actionId) ?? null,
      list: () => [...runs.values()],
      replace: async (run: WorkspaceEnvironmentActionRun) => { runs.set(run.actionId, run); return run; },
      updateIfCurrent: async (run: WorkspaceEnvironmentActionRun) => {
        if (runs.get(run.actionId)?.runId !== run.runId) return false;
        runs.set(run.actionId, run);
        return true;
      },
      interruptRunning: async () => [],
    });
    fixture.scope.registerInstance(WorkspaceEnvironmentService, environment);
    fixture.scope.registerInstance(TERMINAL_BACKEND_TOKEN, fixture.backend);
    fixture.scope.registerInstance(PROJECT_ACTION_CLOCK_TOKEN, () => new Date());
    fixture.scope.registerInstance(PROJECT_ACTION_RUN_ID_FACTORY_TOKEN, () => crypto.randomUUID());
    const actions = fixture.scope.resolve(ProjectActionService);
    const slot = { threadId: ACTION_TEST_THREAD, actionId: "build" };
    let reader: Awaited<ReturnType<typeof connectDataSocket>> | undefined;
    try {
      await NodeFSPromises.mkdir(NodePath.join(root, ".mcode"), { recursive: true });
      await NodeFSPromises.writeFile(NodePath.join(root, ".mcode/environment.json"), JSON.stringify({
        version: "0.0.1", actions: [{ id: "build", name: "Build", command: { default: "set /a 731+19 & exit /b 0" } }],
      }));
      const pending = await actions.start(slot);
      expect(pending.status).toBe("awaiting-approval");
      const output: Uint8Array[] = [];
      reader = await connectDataSocket(await dataSocketUrl, (_ptyId, _seq, bytes) => output.push(bytes));
      reader.resume(pending.terminalSessionId!);
      expect(fixture.terminals.listActiveSessions()).toEqual([expect.objectContaining({
        ptyId: pending.terminalSessionId, state: "pending", runSeq: 0,
      })]);
      workers[0]!.dispatchEvent(new ErrorEvent("error", { message: "test worker loss" }));

      expect(fixture.terminals.listActiveSessions()).toEqual([expect.objectContaining({
        ptyId: pending.terminalSessionId, state: "pending", runSeq: 0,
      })]);
      expect(actions.get(slot)).toMatchObject({ runId: pending.runId, status: "awaiting-approval" });
      reader.close();
      expect(workers).toHaveLength(2);
      const { dataChannel } = await fixture.backend.capabilities();
      if (!dataChannel) throw new Error("Terminal discovery did not return the replacement data socket");
      const { port } = dataChannel;
      reader = await connectDataSocket(`ws://127.0.0.1:${port}/?token=${DATA_TOKEN}`, (_ptyId, _seq, bytes) => output.push(bytes));
      reader.resume(pending.terminalSessionId!);
      if (!pending.snapshot.approval) throw new Error("Missing shared approval");
      await environment.approveCommand({ threadId: ACTION_TEST_THREAD, ...pending.snapshot.approval });
      const approved = await actions.start(slot);
      expect(approved.terminalSessionId).toBe(pending.terminalSessionId);
      await vi.waitFor(() => expect(fixture.terminals.listActiveSessions()).toEqual([expect.objectContaining({
        ptyId: pending.terminalSessionId, state: "running", runSeq: 2,
      })]), { timeout: 10000 });
      expect(workers).toHaveLength(2);
      await vi.waitFor(() => {
        const text = Buffer.concat(output).toString();
        expect(text).toContain("set /a 731+19 & exit /b 0");
        expect(text).toContain("750");
      }, { timeout: 10000 });
    } finally {
      reader?.close();
      fixture.backend.stopInputAdmission();
      await fixture.terminals.shutdown();
      for (const worker of workers) worker.terminate();
      await NodeFSPromises.rm(root, { recursive: true, force: true });
    }
  }, 60000);

  it("preserves command exit 2 and hands the same terminal to an interactive cmd shell", async () => {
    const fixtureRoot = NodePath.resolve("../..", ".dev/fixture-repo");
    await NodeFSPromises.mkdir(fixtureRoot, { recursive: true });
    const root = await NodeFSPromises.mkdtemp(NodePath.join(fixtureRoot, "action-real-"));
    const { host, dataSocketUrl } = await createRealHost(root);
    const creates = vi.spyOn(host, "create");
    const fixture = actionTerminalTestFixture(host, root, {
      id: "certified:windows-cmd", name: "Command Prompt", executable: process.env.ComSpec ?? "cmd.exe",
      arguments: ["/Q"], platform: "windows", source: "certified",
    });
    const output: Uint8Array[] = [];
    const sequences: number[] = [];
    const reader = await connectDataSocket(await dataSocketUrl, (_ptyId, seq, bytes) => { sequences.push(seq); output.push(bytes); });
    try {
      const script = "echo __ACTION_COMMAND__ & exit /b 2";
      const terminal = await fixture.backend.openActionTerminal({
        threadId: ACTION_TEST_THREAD, actionId: "build", launch: { script },
      });
      reader.resume(terminal.terminalSessionId);
      const commandOutput: Uint8Array[] = [];
      const exits: Array<number | null> = [];
      terminal.onCommandOutput((bytes) => commandOutput.push(bytes));
      terminal.onCommandExit(({ exitCode }) => exits.push(exitCode));
      await vi.waitFor(() => expect(exits).toEqual([2]), { timeout: 10000 });
      await vi.waitFor(() => expect(creates).toHaveBeenCalledTimes(2), { timeout: 10000 });
      const [command, shell] = creates.mock.calls.map(([input]) => input);
      expect(command.sessionId).not.toBe(shell.sessionId);
      expect(command.launch.arguments).toEqual(["/Q", "/d", "/s", "/c", script]);
      expect(shell.launch.arguments).toEqual(["/Q"]);
      expect(shell.cwd).toBe(root);
      await vi.waitFor(() => expect(fixture.backend.listActiveSessions()[0].state).toBe("running"), { timeout: 10000 });
      reader.write(terminal.terminalSessionId, "set /a 731+19\r");
      await vi.waitFor(() => expect(Buffer.concat(output).toString()).toContain("750"), { timeout: 10000 });
      expect(Buffer.concat(commandOutput).toString()).toContain("__ACTION_COMMAND__");
      expect(Buffer.concat(commandOutput).toString()).not.toContain("exit /b 2");
      expect(Buffer.concat(commandOutput).toString()).not.toContain("750");
      expect(sequences.every((seq, index) => index === 0 || seq > sequences[index - 1])).toBe(true);
      expect(fixture.backend.listActiveSessions()).toEqual([expect.objectContaining({
        ptyId: terminal.terminalSessionId, kind: "action", actionId: "build", state: "running",
      })]);
    } finally {
      reader.close();
      await fixture.terminals.shutdown();
      await NodeFSPromises.rm(root, { recursive: true, force: true });
    }
  }, 60000);
});
