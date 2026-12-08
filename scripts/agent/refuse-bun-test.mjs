import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import { BUN_OPTIONAL_INSPECT_OPTIONS, BUN_TEST_OPTIONAL_NUMERIC_OPTIONS, BUN_TEST_VALUE_OPTIONS } from "./bun-test-options.mjs";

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
const paths = [];
for (let index = args.indexOf("test") + 1; index < args.length; index++) {
  const argument = args[index];
  if (BUN_TEST_VALUE_OPTIONS.has(argument)) index++;
  else if (BUN_TEST_OPTIONAL_NUMERIC_OPTIONS.has(argument) && /^\d+$/.test(args[index + 1] ?? "")) index++;
  else if (BUN_OPTIONAL_INSPECT_OPTIONS.has(argument) && /^(?:\d+|[\w.-]*:\S*)$/.test(args[index + 1] ?? "")) index++;
  else if (!argument.startsWith("-")) paths.push(argument);
}
const cwd = NodePath.relative(root, process.cwd()).split(NodePath.sep)[0];
const inScope = (argument) => ["scripts", ".agents"].includes(NodePath.relative(root, NodePath.resolve(argument)).split(NodePath.sep)[0]);
// Bun has more value-taking options than any list keeps up with (`--conditions custom`), so a
// bare word that names no file is treated as an option value, not a path. Only path-like words
// decide the scope; a bare-word filter therefore needs an in-scope path beside it to run.
const pathLike = (argument) => /[\\/]/.test(argument) || NodeFS.existsSync(NodePath.resolve(argument));
const allowed = paths.some(inScope) && paths.filter(pathLike).every(inScope);
if (cwd === "apps" || cwd === "packages" || !allowed) {
  console.error(message);
  process.exit(1);
}
