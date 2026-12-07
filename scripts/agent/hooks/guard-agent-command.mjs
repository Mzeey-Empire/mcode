const killReason = "Kill only PIDs you captured at spawn or port owners in this worktree; other agents and dev servers share this host. Stop the runtime with `bun run --shell system agent:down`.";
const devReason = "These hold the shell until shutdown. Run `bun run --shell system agent:up` (add --desktop for Electron), then `bun run agent:ready`.";
const typecheckReason = "Typecheck with `bun run --cwd <workspace> typecheck` (tsc-rs); root tsc checks with different rules.";

function commandSegments(command) {
  const segments = [];
  let words = [];
  let word = "";
  let quote = null;
  let pipeSource = null;
  const finishWord = () => {
    if (word) words.push(word.toLowerCase());
    word = "";
  };
  for (const character of command) {
    if (quote) {
      if (character === quote) quote = null;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      word += "quoted";
    } else if (";&|\n\r".includes(character)) {
      finishWord();
      segments.push({ words, pipeSource });
      pipeSource = character === "|" ? (pipeSource ?? words[0]) : null;
      words = [];
    } else if (/\s/.test(character)) {
      finishWord();
    } else {
      word += character;
    }
  }
  finishWord();
  segments.push({ words, pipeSource });
  return segments.filter((segment) => segment.words.length > 0);
}

function isPatternKill(segment, pipeSource) {
  const [command, ...args] = segment;
  switch (command) {
    case "pkill":
    case "killall": return true;
    case "taskkill": return args.some((arg) => ["/im", "/fi"].includes(arg));
    case "stop-process": return args.some((arg) => /^-(name|processname)(:|$)/.test(arg)) || pipeSource === "get-process";
    case "wmic": return args[0] === "process" && args.some((arg) => ["delete", "terminate"].includes(arg));
    default: return false;
  }
}

function isForegroundDev(segment, background) {
  const [command, ...args] = segment;
  if (background || command !== "bun") return false;
  const script = args[0] === "run" ? args[1] : args[0];
  return /^dev(?::\S+)?$/.test(script ?? "");
}

function isRootTypecheck([command, ...args]) {
  if (["bunx", "npx"].includes(command)) return args[0] === "tsc";
  return command === "bun" && args[0] === "x" && args[1] === "tsc";
}

function reasonFor(segment, pipeSource, background) {
  if (isPatternKill(segment, pipeSource)) return killReason;
  if (isForegroundDev(segment, background)) return devReason;
  if (isRootTypecheck(segment)) return typecheckReason;
  return null;
}

let input;
try {
  input = JSON.parse(await Bun.stdin.text());
} catch {
  process.exit(0);
}
if (typeof input?.tool_input?.command === "string") {
  const segments = commandSegments(input.tool_input.command);
  for (let index = 0; index < segments.length; index++) {
    const { words, pipeSource } = segments[index];
    const reason = reasonFor(words, pipeSource, input.tool_input.run_in_background === true);
    if (reason) {
      console.error(reason);
      process.exit(2);
    }
  }
}
