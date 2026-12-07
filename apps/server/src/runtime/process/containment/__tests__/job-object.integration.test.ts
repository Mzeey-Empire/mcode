import { describe, it, expect } from "vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeURL from "node:url";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { JobObject } from "../job-object.js";

/**
 * Verifies that grandchildren of a job-assigned process are killed when
 * the job closes. This mirrors the Claude Agent SDK's spawn pattern:
 * the server assigns the SDK's top-level subprocess to the job; any
 * worker processes that subprocess spawns should die with it.
 */
describe.runIf(process.platform === "win32")(
  "JobObject grandchild propagation",
  () => {
    it("kills grandchildren when the job closes", async () => {
      const job = new JobObject(hostRuntime);

      // Spawn a parent that spawns a grandchild via cmd /c.
      // We use a nested ping so both parent and grandchild have measurable lifetime.
      // cmd /c cmd /c ping keeps an intermediate cmd.exe alive as a grandchild,
      // testing that job membership propagates through process inheritance.
      const parent = NodeChildProcess.spawn(
        "cmd",
        ["/c", "cmd", "/c", "ping", "-n", "30", "127.0.0.1"],
        { stdio: "ignore", windowsHide: true },
      );
      expect(parent.pid).toBeGreaterThan(0);
      job.assign(parent.pid!);

      // Allow the nested cmd → ping chain time to start on a loaded CI machine.
      await NodeTimersPromises.setTimeout(1500);

      let exited = false;
      try {
        // Closing the job should terminate parent and any descendants.
        job.close();

        exited = await Promise.race([
          new Promise<true>((r) => parent.once("exit", () => r(true))),
          NodeTimersPromises.setTimeout(3000).then(() => false as const),
        ]);
        expect(exited).toBe(true);
      } finally {
        parent.kill();
      }
    }, 15_000);
  },
);

describe.runIf(process.platform === "win32")(
  "JobObject current-process containment",
  () => {
    it("ends a grandchild the contained parent never attached when the parent is killed", async () => {
      const jobObjectUrl = NodeURL.pathToFileURL(NodePath.join(import.meta.dirname, "..", "job-object.ts")).href;
      const parentScript = [
        `const { JobObject } = await import(${JSON.stringify(jobObjectUrl)});`,
        "new JobObject({ platform: process.platform, architecture: process.arch }).containCurrentProcess();",
        "const nonBunMiddleCommand = \"$grandchild = Start-Process ping -ArgumentList '-n','30','127.0.0.1' -WindowStyle Hidden -PassThru; Write-Output ('GRANDCHILD ' + $grandchild.Id); Start-Sleep -Seconds 30\";",
        "require('node:child_process').spawn('powershell.exe', ['-NoProfile', '-Command', nonBunMiddleCommand], { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });",
        "setInterval(() => {}, 1_000);",
      ].join("\n");
      const parent = NodeChildProcess.spawn("bun", ["-e", parentScript], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
      let grandchildPid = 0;
      try {
        grandchildPid = await new Promise<number>((resolve, reject) => {
          let output = "";
          parent.stdout.on("data", (chunk: Buffer) => {
            output += chunk.toString();
            const match = /GRANDCHILD (\d+)/.exec(output);
            if (match) resolve(Number(match[1]));
          });
          parent.once("exit", (code) => reject(new Error(`parent exited with ${code} before its grandchild started: ${output}`)));
        });

        // TerminateProcess, like a crash or the packaged smoke test: no shutdown code runs.
        parent.kill();
        expect(await waitForExit(grandchildPid, 5_000)).toBe(true);
      } finally {
        parent.kill();
        if (grandchildPid) NodeChildProcess.spawnSync("taskkill", ["/F", "/PID", String(grandchildPid)]);
      }
    }, 30_000);
  },
);

async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await NodeTimersPromises.setTimeout(50);
  }
  return false;
}
