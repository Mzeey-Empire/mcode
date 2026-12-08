import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

const root = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "../..");
const message = "bun test runs Bun's own test runner, which skips this workspace's Vitest config. Run `bun run test:files <path>` or `bun run --cwd <workspace> test`.";
// Bun replaces argv with the current test file, even during pathless discovery.
function originalArguments() {
  if (process.platform === "linux") return NodeFS.readFileSync("/proc/self/cmdline", "utf8").split("\0").filter(Boolean);
  const command = process.platform === "win32"
    ? NodeChildProcess.execFileSync("powershell.exe", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter 'ProcessId = ${process.pid}').CommandLine`], { encoding: "utf8", windowsHide: true })
    : NodeChildProcess.execFileSync("ps", ["-p", String(process.pid), "-o", "command="], { encoding: "utf8" });
  return (command.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((word) => word.replace(/^["']|["']$/g, ""));
}
const args = originalArguments();
const valueOptions = new Set(["--timeout", "-t", "--test-name-pattern", "--preload", "--rerun-each", "--coverage-reporter", "--coverage-dir", "--reporter", "--reporter-outfile"]);
const paths = [];
for (let index = args.indexOf("test") + 1; index < args.length; index++) {
  const argument = args[index];
  if (valueOptions.has(argument)) index++;
  else if (!argument.startsWith("-")) paths.push(argument);
}
const cwd = NodePath.relative(root, process.cwd()).split(NodePath.sep)[0];
const allowed = paths.length > 0 && paths.every((argument) => {
  const relative = NodePath.relative(root, NodePath.resolve(argument));
  return ["scripts", ".agents"].includes(relative.split(NodePath.sep)[0]);
});
if (cwd === "apps" || cwd === "packages" || !allowed) {
  console.error(message);
  process.exit(1);
}
