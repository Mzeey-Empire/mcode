import { afterEach, expect, spyOn, test } from "bun:test";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
import { buildPortsContract } from "../runtime-contract.mjs";
import { openSession, openWebSession } from "./session.mjs";
import { agentReset, parseAgentResetArgs } from "../agent-reset.mjs";

const tempRoots = [];

test("web session waits for the first project and thread snapshot before returning", async () => {
  let applySnapshot;
  const hydration = new Promise((resolve) => { applySnapshot = resolve; });
  const page = {
    goto: async () => {},
    locator: (selector) => ({
      waitFor: async () => {
        if (selector === '[data-testid="sidebar"][data-hydrated="true"]') await hydration;
      },
    }),
  };
  const browser = {
    newContext: async () => ({ addCookies: async () => {}, newPage: async () => page }),
    close: async () => {},
  };
  const opening = openWebSession({
    playwright: { chromium: { launch: async () => browser } },
    ports: { appUrl: "http://localhost", seedLogin: { cookieName: "test", token: "test" } },
    executablePath: "unused",
  });
  try {
    const beforeSnapshot = await Promise.race([
      opening.then(() => "opened"),
      new Promise((resolve) => setImmediate(() => resolve("waiting"))),
    ]);
    expect(beforeSnapshot).toBe("waiting");
  } finally {
    applySnapshot();
    await opening;
  }
  expect((await opening).page).toBe(page);
});

test("web session explains a sidebar hydration timeout and preserves its cause", async () => {
  const timeout = new Error("locator.waitFor: Timeout 30000ms exceeded");
  timeout.name = "TimeoutError";
  const page = {
    goto: async () => {},
    locator: () => ({ waitFor: async () => { throw timeout; } }),
  };
  const browser = {
    newContext: async () => ({ addCookies: async () => {}, newPage: async () => page }),
    close: async () => {},
  };
  await expect(openWebSession({
    playwright: { chromium: { launch: async () => browser } },
    ports: { appUrl: "http://localhost", seedLogin: { cookieName: "test", token: "test" } },
    executablePath: "unused",
  })).rejects.toMatchObject({
    message: "Mcode sidebar never finished loading its workspaces and threads (data-hydrated stayed false).",
    cause: timeout,
  });
});

for (const foreground of [false, true]) {
  test(`desktop handoff reports foreground=${foreground} after restoring the window`, async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
    const repoRoot = runtime("desktop", server.port);
    const playwrightDir = NodePath.join(repoRoot, ".dev", "playwright-scratch", "node_modules", "playwright");
    NodeFS.mkdirSync(playwrightDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(playwrightDir, "index.js"), `
      const page = {
        isClosed: () => false, url: () => "file:///index.html",
        locator: () => ({ waitFor: async () => {} }),
        bringToFront: async () => {}, evaluate: async () => {},
      };
      const context = { pages: () => [page], on: () => {} };
      exports.chromium = { connectOverCDP: async () => ({ contexts: () => [context], close: async () => {} }) };
    `);
    NodeFS.writeFileSync(NodePath.join(repoRoot, ".dev", "electron-agent-runtime.json"), JSON.stringify({
      status: "running", pid: 4242, debugPort: 9222, repoRoot, appUrlPrefix: "file://",
    }));
    const native = spyOn(NodeChildProcess, "spawnSync")
      .mockReturnValueOnce({ status: 0, stdout: "normal\r\n" })
      .mockReturnValueOnce({ status: 0, stdout: foreground ? "foreground\r\n" : "normal\r\n" });
    let session;
    try {
      session = await openSession({ repoRoot, host: "electron", visible: true });
      expect(await session.showForUser()).toEqual({ foreground });
    } finally {
      native.mockRestore();
      await session?.close();
      await server.stop(true);
    }
  });
}

for (const [flag, mode, previousMode] of [["--desktop", "desktop", "web"], ["--web", "web", "desktop"]]) {
  test(`reset ${flag} launches the selected mode once after clearing the database`, async () => {
    const repoRoot = runtime(previousMode);
    const events = [];
    const options = parseAgentResetArgs([flag]);
    await agentReset(repoRoot, {
      ...options,
      down: async () => { events.push("stopped"); return { complete: true }; },
      refreshDatabase: () => { events.push("cleared"); },
      up: async (_root, { mode }) => { events.push(`launched ${mode}`); },
    });
    expect(events).toEqual(["stopped", "cleared", `launched ${mode}`]);
  });
}

test("reset without a mode keeps the recorded desktop mode", async () => {
  const launches = [];
  await agentReset(runtime("desktop"), {
    ...parseAgentResetArgs([]),
    down: async () => ({ complete: true }),
    refreshDatabase: () => {},
    up: async (_root, { mode }) => { launches.push(mode); },
  });
  expect(launches).toEqual(["desktop"]);
});

test("reset rejects conflicting modes before stopping the runtime", () => {
  expect(() => parseAgentResetArgs(["--desktop", "--web"])).toThrow("Choose one reset mode");
});
afterEach(() => {
  for (const root of tempRoots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
});

test("transcript seeding checks the managed runtime by default", () => {
  const repoRoot = runtime("desktop");
  NodeChildProcess.execFileSync("git", ["init", "--quiet", repoRoot], { windowsHide: true });
  NodeFS.writeFileSync(NodePath.join(repoRoot, ".dev", "server.lock"), JSON.stringify({ port: 0 }));
  const script = new URL("../../../.agents/skills/verify-mcode/scripts/transcript-seed.mjs", import.meta.url);
  const result = NodeChildProcess.spawnSync(process.execPath, [NodeURL.fileURLToPath(script), "seed", "1"], {
    cwd: repoRoot, encoding: "utf8", windowsHide: true,
  });
  expect(result.status).toBe(1);
  expect(result.stderr.trim()).toBe("Invalid owned runtime port");
  // Spawning a fresh runtime that loads the seed script can take several seconds on a busy disk.
}, 30_000);

function runtime(mode, serverPort = 1) {
  const repoRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-session-"));
  tempRoots.push(repoRoot);
  if (mode) {
    NodeFS.mkdirSync(NodePath.join(repoRoot, ".dev"));
    NodeFS.writeFileSync(NodePath.join(repoRoot, ".dev", "ports.json"), JSON.stringify(buildPortsContract({
      repoRoot, mode, serverPort, webPort: 41002, instanceToken: "a".repeat(32),
      seedLogin: { email: "agent@seed.local", token: "fixture-token", authHeader: "Bearer fixture-token", cookieName: "mcode-auth" },
    })));
  }
  return repoRoot;
}

for (const host of ["web", "electron"]) {
  test(`${host} without a runtime names its startup command`, async () => {
    await expect(openSession({ repoRoot: runtime(), host })).rejects.toThrow(
      `No runtime is running. Run 'bun run --shell system agent:up${host === "electron" ? " --desktop" : ""}'`,
    );
  });
}

for (const mode of ["web", "server"]) {
  test(`Electron rejects ${mode} mode before loading a browser`, async () => {
    await expect(openSession({ repoRoot: runtime(mode), host: "electron" })).rejects.toThrow(
      "Electron requires desktop mode. Run 'bun run --shell system agent:down', then 'bun run --shell system agent:up --desktop'",
    );
  });
}

test("web waits for Electron's server publication before loading a browser", async () => {
  await expect(openSession({ repoRoot: runtime("desktop", null), host: "web" })).rejects.toThrow(
    "Electron has not published its server port. Run 'bun run agent:ready'",
  );
});

test("stale runtime ports name the startup command instead of launching a browser", async () => {
  await expect(openSession({ repoRoot: runtime("web"), host: "web" })).rejects.toThrow(
    "No runtime is running at the recorded endpoint. Run 'bun run --shell system agent:up'",
  );
});
