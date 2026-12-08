import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";

const excludedFiles = new Set(["DESIGN.md", "PRODUCT.md", "CHANGELOG.md"]);
const excludedFolders = ["docs/plans/", "docs/research/", "docs/performance/", "docs/prototypes/", "docs/design/", "outputs/"];
const duplicateBaseline = {
  "0018": ["0018-codex-app-server-owns-capability-catalogs.md", "0018-use-the-visible-preview-for-agent-browser-automation.md"],
  "0020": ["0020-delete-superseded-nightly-releases.md", "0020-repeatable-terminal-tabs-in-right-panel-order.md"],
};

/** Whether a tracked Markdown document belongs to the maintained guidance scope. */
export function isScopedDocument(path) {
  return path.endsWith(".md") && !path.split("/").includes("node_modules") &&
    !excludedFiles.has(path) && !excludedFolders.some((folder) => path.startsWith(folder));
}

/** Remove source locations without changing a filename or folder. */
export function stripLocation(target) {
  return target.replace(/#.*$/, "").replace(/:\d+(?::\d+)?$/, "");
}

function frontmatter(source) {
  const header = source.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!header) return null;
  const fields = {};
  for (const key of ["name", "description"]) {
    const match = header[1].match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
    if (!match) return null;
    fields[key] = match[1].trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  return fields;
}

function headingText(lines, index) {
  const line = lines[index];
  const heading = line.match(/^\s{0,3}#{1,6}\s+(.+?)(?:\s+#+\s*)?$/)?.[1];
  if (heading) return heading;
  if (/^\s{0,3}(?:=+|-+)\s*$/.test(lines[index + 1] ?? "") && line.trim()) return line;
  return null;
}

function headingAnchors(source) {
  const anchors = new Set();
  let fence = null;
  const lines = source.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const marker = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
      continue;
    }
    if (fence) continue;
    const heading = headingText(lines, index);
    if (!heading) continue;
    const slug = heading.toLowerCase().replace(/<[^>]*>/g, "").replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, "").replace(/ /g, "-");
    let anchor = slug;
    for (let suffix = 1; anchors.has(anchor); suffix++) anchor = `${slug}-${suffix}`;
    anchors.add(anchor);
  }
  return anchors;
}

function checkLineLinks(path, line, exists, read, report) {
  const resolve = (target) => NodePath.posix.normalize(NodePath.posix.join(NodePath.posix.dirname(path), target));
  const checkLink = (target) => {
    if (/^(?:[a-z][a-z\d+.-]*:|\/)/i.test(target)) return;
    const clean = stripLocation(target);
    const resolved = clean ? resolve(decodeURIComponent(clean)) : path;
    if (!exists(resolved)) {
      report(`Link does not exist: ${target}`);
      return;
    }
    const fragment = target.includes("#") ? decodeURIComponent(target.slice(target.indexOf("#") + 1)) : "";
    if (fragment && resolved.endsWith(".md") && !headingAnchors(read(resolved) ?? "").has(fragment)) report(`Anchor does not exist: ${target}`);
  };
  for (const match of line.matchAll(/!?\[[^\]]*\]\(\s*(<[^>]+>|[^\s)]+)(?:\s+["'][^]*?["'])?\s*\)/g)) {
    checkLink(match[1].replace(/^<|>$/g, ""));
  }
  for (const match of line.matchAll(/^\s*\[[^\]]+\]:\s*(<[^>]+>|\S+)/g)) {
    checkLink(match[1].replace(/^<|>$/g, ""));
  }
}

function checkLinePaths(path, line, exists, ignored, report) {
  for (const match of line.matchAll(/`((?:apps|packages|scripts|docs|\.agents|\.claude|\.github)\/[^`\n]+)`/g)) {
    const target = match[1];
    if (/[<*{$]/.test(target) || target.includes("...")) continue;
    const clean = stripLocation(target);
    const bases = [".", NodePath.posix.dirname(path)];
    const skillRoot = path.match(/^(\.agents\/skills\/[^/]+)\//)?.[1];
    if (skillRoot) bases.push(skillRoot);
    const candidates = bases.map((base) => NodePath.posix.normalize(NodePath.posix.join(base, clean)));
    if (candidates.some((candidate) => exists(candidate) || ignored(candidate) || candidate.split("/").includes("dist"))) continue;
    report(`Repo path does not exist: ${target}`);
  }
}

function scriptInvocation(match) {
  const tokens = match[2].trim().split(/\s+/);
  let cwd = match[1] ?? ".";
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === "--cwd") {
      cwd = tokens[++i];
      continue;
    }
    if (tokens[i] === "--shell") {
      i++;
      continue;
    }
    if (tokens[i].startsWith("-")) continue;
    return { cwd, script: tokens[i].replace(/[;,.)]+$/, "") };
  }
  return null;
}

function hasScript(manifest, script) {
  return manifest !== null && Object.hasOwn(JSON.parse(manifest).scripts ?? {}, script);
}

function workspaceHasScript(path, read, script) {
  const workspace = path.match(/^((?:apps|packages)\/[^/]+)\//)?.[1];
  return workspace ? hasScript(read(`${workspace}/package.json`), script) : false;
}

function checkLineScripts(path, line, read, report) {
  for (const match of line.matchAll(/\bbun\s+(?:(?:--cwd\s+([^\s`]+))\s+)?run\s+([^`\n]+)/g)) {
    const invocation = scriptInvocation(match);
    if (!invocation || /[<*{$]/.test(invocation.script) || /[<*{$]/.test(invocation.cwd)) continue;
    const { script } = invocation;
    const cwd = invocation.cwd.replace(/^["']|["']$/g, "");
    if (read(NodePath.posix.join(cwd, script)) !== null) continue;
    const manifestPath = NodePath.posix.join(cwd, "package.json");
    const manifest = read(manifestPath);
    if (cwd === "." && workspaceHasScript(path, read, script)) continue;
    if (!hasScript(manifest, script)) {
      report(`Unknown bun script ${script} in ${manifestPath}`);
    }
  }
}

/** Check one document against a supplied filesystem snapshot. No filesystem access occurs here. */
export function checkMarkdown(path, source, { exists, read, ignored = () => false }) {
  const problems = [];
  if (path.startsWith("docs/adr/")) return problems;
  for (const [index, line] of source.split(/\r?\n/).entries()) {
    const report = (message) => problems.push({ path, line: index + 1, message });
    checkLineLinks(path, line, exists, read, report);
    checkLinePaths(path, line, exists, ignored, report);
    checkLineScripts(path, line, read, report);
  }
  return problems;
}

function checkSkills(documents, report) {
  for (const [path, source] of documents) {
    if (NodePath.posix.basename(path) !== "SKILL.md" || path.split("/").includes("node_modules")) continue;
    const match = path.match(/^\.(agents|claude)\/skills\/([^/]+)\/SKILL\.md$/);
    if (!match) { report(path, "SKILL.md must live in .agents/skills or .claude/skills"); continue; }
    const counterpart = `.${match[1] === "agents" ? "claude" : "agents"}/skills/${match[2]}/SKILL.md`;
    const metadata = frontmatter(source);
    const other = frontmatter(documents.get(counterpart) ?? "");
    if (!sameSkill(metadata, other)) {
      report(path, `Skill name and description must match ${counterpart}`);
    }
  }
}

function sameSkill(metadata, other) {
  return metadata && other && metadata.name === other.name && metadata.description === other.description;
}

function adrNumber(path, report) {
  const number = NodePath.posix.basename(path).match(/^(\d{4})-/)?.[1];
  if (!number) report(path, "ADR filename must start with a 4-digit number");
  return number;
}

function checkAdrs(documents, report) {
  const numbers = new Map();
  const index = documents.get("docs/README.md") ?? "";
  for (const path of documents.keys()) {
    if (!path.startsWith("docs/adr/") || !path.endsWith(".md")) continue;
    const name = NodePath.posix.basename(path);
    const number = adrNumber(path, report);
    if (!number) continue;
    const names = numbers.get(number) ?? [];
    names.push(name);
    numbers.set(number, names);
    if (!index.includes(`](adr/${name})`)) report("docs/README.md", `Missing ADR link: adr/${name}`);
  }
  checkDuplicateAdrs(numbers, report);
}

function checkDuplicateAdrs(numbers, report) {
  for (const [number, names] of numbers) {
    if (names.length < 2) continue;
    if (JSON.stringify([...names].sort()) !== JSON.stringify(duplicateBaseline[number])) {
      report("docs/adr", `Duplicate ADR number ${number}: ${names.join(", ")}`);
    }
  }
}

/** Check registration and ADR invariants against tracked document contents. */
export function checkStructure(documents) {
  const problems = [];
  const report = (path, message) => problems.push({ path, line: 1, message });
  checkSkills(documents, report);
  checkAdrs(documents, report);
  return problems;
}

/** Read only tracked Markdown, then apply the pure checks. */
export function inspectRepository(root) {
  const tracked = NodeChildProcess.execFileSync("git", ["ls-files", "-z", "--", "*.md"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
  const documents = new Map(tracked.filter((path) => NodeFS.existsSync(NodePath.join(root, path))).map((path) => [path, NodeFS.readFileSync(NodePath.join(root, path), "utf8")]));
  const context = {
    ignored: (path) => NodeChildProcess.spawnSync("git", ["check-ignore", "--quiet", "--", path], { cwd: root }).status === 0,
    exists: (path) => NodeFS.existsSync(NodePath.resolve(root, path)),
    read: (path) => NodeFS.existsSync(NodePath.resolve(root, path)) && NodeFS.statSync(NodePath.resolve(root, path)).isFile() ? NodeFS.readFileSync(NodePath.resolve(root, path), "utf8") : null,
  };
  return [...checkStructure(documents), ...[...documents].filter(([path]) => isScopedDocument(path)).flatMap(([path, source]) => checkMarkdown(path, source, context))];
}

if (process.argv[1] && NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url)) {
  const root = NodeChildProcess.execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const problems = inspectRepository(root);
  for (const { path, line, message } of problems) console.error(`${path}:${line}: ${message}`);
  process.exitCode = problems.length ? 1 : 0;
}
