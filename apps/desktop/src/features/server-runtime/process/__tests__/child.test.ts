import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import { app } from "electron";

const fixture = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  return { directory: fs.mkdtempSync(path.join(os.tmpdir(), "mcode-startup-log-")) };
});

vi.mock("electron", () => ({
  app: { isPackaged: false, getPath: () => fixture.directory, getVersion: () => "test" },
}));
vi.mock("@mcode/shared", () => ({ getMcodeDir: () => fixture.directory }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFileSync: vi.fn((executable: string) => {
      if (executable === process.execPath) return `${process.execPath}\n`;
      throw new Error(`Unexpected synchronous child process: ${executable}`);
    }),
    spawn: vi.fn((_executable: string, _args: string[], options: import("node:child_process").SpawnOptions) =>
      actual.spawn(process.execPath, ["-e", "require('node:fs').writeSync(2, 'Startup fixture failed\\n'); process.exit(1)"], {
        ...options, cwd: fixture.directory,
      })),
  };
});

import { SERVER_LOG_PATH, SERVER_ROTATED_LOG_PATH, spawnServerProcess } from "../child.js";

const STARTUP_ID = "00000000-0000-4000-8000-0000000000bb";

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});
afterAll(() => NodeFS.rmSync(fixture.directory, { recursive: true, force: true }));

describe("server startup error capture", () => {
  it.each(["http://localhost:5173", ""])("retains an immediate child failure with renderer URL %s", async (rendererUrl) => {
    vi.stubEnv("ELECTRON_RENDERER_URL", rendererUrl);
    vi.stubEnv("BUN", process.execPath);
    NodeFS.writeFileSync(SERVER_LOG_PATH, "Previous startup failed\n");
    const { child, stderrStream } = spawnServerProcess(19500, process.platform, STARTUP_ID, STARTUP_ID);
    try {
      const [code] = await NodeEvents.once(child, "exit");
      expect(code).toBe(1);
      expect(NodeChildProcess.spawn).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Array),
        expect.objectContaining({ windowsHide: true, env: expect.objectContaining({ MCODE_STARTUP_ID: STARTUP_ID }) }),
      );
      expect(NodeFS.readFileSync(SERVER_LOG_PATH, "utf8")).toBe("Startup fixture failed\n");
      expect(NodeFS.readFileSync(SERVER_ROTATED_LOG_PATH, "utf8")).toBe("Previous startup failed\n");
    } finally {
      stderrStream?.end();
      if (stderrStream) await NodeEvents.once(stderrStream, "close");
    }
  });
});

describe("server child environment", () => {
  it("does not spawn a server when the before-install forceReplace hook has no server to stop", async () => {
    const { ServerManager } = await import("../manager.js");
    const manager = new ServerManager(process.platform);
    await manager.forceReplace();
    expect(NodeChildProcess.spawn).not.toHaveBeenCalled();
    expect(NodeChildProcess.execFileSync).not.toHaveBeenCalled();
    expect(manager.port).toBe(0);
  });

  it.each([false, true])("forwards migration delay only when unpackaged (packaged=%s)", async (packaged) => {
    vi.stubEnv("MCODE_DEV_MIGRATION_DELAY_MS", "250");
    vi.stubEnv("MCODE_DEV_DISK_SPACE_FILE", "space.txt");
    vi.stubEnv("MCODE_DEV_UPDATE_FEED_URL", "http://localhost:9876");
    const previousResources = process.resourcesPath;
    Object.defineProperty(process, "resourcesPath", { configurable: true, value: fixture.directory });
    const bin = NodePath.join(fixture.directory, "bin");
    NodeFS.mkdirSync(bin, { recursive: true });
    for (const name of ["mcode-bun.exe", "mcode-bun", "mcode-server.exe", "mcode-server"]) NodeFS.writeFileSync(NodePath.join(bin, name), "fixture");
    app.isPackaged = packaged;
    try {
      const environment = await startServer();
      expect(environment.MCODE_DEV_MIGRATION_DELAY_MS).toBe(packaged ? undefined : "250");
      expect(environment.MCODE_DEV_DISK_SPACE_FILE).toBe(packaged ? undefined : "space.txt");
      expect(environment).not.toHaveProperty("MCODE_DEV_UPDATE_FEED_URL");
    } finally {
      app.isPackaged = false;
      Object.defineProperty(process, "resourcesPath", { configurable: true, value: previousResources });
    }
  });
  it("hands the server the desktop data directory and runs no git lookups", async () => {
    const environment = await startServer();

    expect(environment.MCODE_LAUNCH_ID).toBe(STARTUP_ID);
    expect(environment.MCODE_DATA_DIR).toBe(fixture.directory);
    expect(environment).not.toHaveProperty("MCODE_GIT_BRANCH");
    expect(environment).not.toHaveProperty("MCODE_GIT_TOPLEVEL");
    expect(vi.mocked(NodeChildProcess.execFileSync).mock.calls.some(([executable]) => executable === "git")).toBe(false);
  });
});

async function startServer(): Promise<NodeJS.ProcessEnv> {
  vi.stubEnv("ELECTRON_RENDERER_URL", "http://localhost:5173");
  vi.stubEnv("BUN", process.execPath);
  const { child, stderrStream } = spawnServerProcess(19500, process.platform, STARTUP_ID, STARTUP_ID);
  const call = vi.mocked(NodeChildProcess.spawn).mock.calls.at(-1);
  if (!call?.[2]?.env) throw new Error("The startup fixture did not receive a child environment");
  const environment = call[2].env;
  try {
    await NodeEvents.once(child, "exit");
  } finally {
    stderrStream.end();
    await NodeEvents.once(stderrStream, "close");
  }
  return environment;
}

