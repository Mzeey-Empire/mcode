import { describe, expect, it } from "bun:test";
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

const script = NodePath.resolve("scripts/agent/hooks/guard-agent-command.mjs");
function run(command, run_in_background = false) {
  return NodeChildProcess.spawnSync(process.execPath, [script], {
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command, run_in_background } }),
    encoding: "utf8", windowsHide: true,
  });
}
describe("agent command guard", () => {
  for (const command of ["pkill -f server", "killall node", "taskkill /IM node.exe", "taskkill /FI PID", "Stop-Process -Name node", "Stop-Process -ProcessName node", "Get-Process node | Stop-Process", "wmic process where x delete", "wmic process call terminate", "echo ok && pkill node", "echo ok; killall node", "echo ok\npkill node", "bun run dev", "bun run dev:web", "bun dev", "bunx tsc", "bun x tsc", "npx tsc"]) {
    it(`blocks ${command}`, () => {
      const result = run(command);
      expect(result.status).toBe(2);
      expect(result.stderr.trim().split("\n")).toHaveLength(1);
      expect(result.stderr).toContain(command.includes("tsc") ? "Typecheck with" : command.includes("bun") ? "agent:up" : "Kill only PIDs");
    });
  }
  for (const command of ["kill 123", "taskkill /PID 123", "Stop-Process -Id 123", "Get-Process; Stop-Process -Id 123", 'echo "pkill node; killall node"', 'git commit -m "pkill node"', "bun run agent:up"]) {
    it(`allows ${command}`, () => expect(run(command).status).toBe(0));
  }
  it("allows background dev", () => expect(run("bun run dev:web", true).status).toBe(0));
  for (const command of ["Get-Process -Id 123 | Stop-Process", "cat<<EOF\npkill node\nEOF", "cat 3<<EOF\npkill node\nEOF", "GET-PROCESS -ID 123 | Stop-Process", "bun run --shell system dev &", "bun run dev 2>&1 &", "cat <<'EOF' > f\nkill by taskkill /im x\nEOF", 'cat <<"EOF"\npkill node\nEOF', "cat <<EOF\npkill node\nEOF", "cat <<-EOF\n\tpkill node\n\tEOF"]) {
    it(`allows scoped or background command ${command}`, () => expect(run(command).status).toBe(0));
  }
  for (const command of ["Get-Process -Id 123 | Stop-Process -Name node", "bun run --shell system dev", "bun run --cwd apps/web --filter web dev", "bun --cwd apps/web run --shell system dev", "bun run --shell=system dev", "bun run dev && echo done", "bun run dev 2>&1", "cat <<EOF\npkill node\nEOF\npkill node", 'echo "<<EOF"\npkill node', "cat <<<foo\npkill node", "echo $((1<<2))\npkill node", "echo $((1 << 2))\npkill node"]) {
    it(`still blocks ${command}`, () => expect(run(command).status).toBe(2));
  }
  it("fails open for invalid input", () => {
    expect(NodeChildProcess.spawnSync(process.execPath, [script], { input: "invalid", windowsHide: true }).status).toBe(0);
  });
});
