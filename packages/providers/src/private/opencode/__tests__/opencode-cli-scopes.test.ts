import * as NodeChildProcess from "node:child_process";
import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { probeOpenCodeCli } from "../opencode-cli.js";

vi.mock("node:child_process", { spy: true });

beforeEach(() => { vi.clearAllMocks(); });

it("rejects shell metacharacters before starting a child", async () => {
  const exec = vi.mocked(NodeChildProcess.execFile);
  await expect(probeOpenCodeCli("opencode&echo", "win32")).rejects.toThrow(/invalid characters/);
  expect(exec.mock.calls).toEqual([]);
});

it("times out a hung probe after ten seconds and joins its child", async () => {
  const scratchRoot = NodePath.resolve(import.meta.dirname, "../../../../../../.dev");
  await NodeFSPromises.mkdir(scratchRoot, { recursive: true });
  const directory = await NodeFSPromises.mkdtemp(NodePath.join(scratchRoot, "opencode-cli-"));
  const binary = NodePath.join(directory, process.platform === "win32" ? "hung.cmd" : "hung.sh");
  await NodeFSPromises.writeFile(binary, process.platform === "win32" ? "@echo off\r\n:hang\r\ngoto hang\r\n" : "#!/bin/sh\nwhile :; do :; done\n");
  await NodeFSPromises.chmod(binary, 0o755);
  const exec = vi.mocked(NodeChildProcess.execFile);
  try {
    const started = Date.now();
    await expect(probeOpenCodeCli(binary, process.platform)).rejects.toThrow(/OpenCode CLI not found/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(9_000);
    expect(exec.mock.calls[0]?.[2]).toMatchObject({ timeout: 10_000, windowsHide: true, shell: process.platform === "win32" });
    const child: NodeChildProcess.ChildProcess = exec.mock.results[0].value;
    expect(child.killed).toBe(true);
    expect(() => process.kill(child.pid!, 0)).toThrow();
  } finally {
    await NodeFSPromises.rm(directory, { recursive: true, force: true });
  }
}, 20_000);
