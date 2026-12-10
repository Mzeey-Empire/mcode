/** Tests that repository workflows use Bun by default with narrowly allowlisted Node exceptions. */
import * as NodeAssertStrict from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { YAML } from "bun";

const workflowDirectory = NodePath.join(process.cwd(), ".github", "workflows");
const packagingWorkflowAllowlist = new Set([
  "desktop-package-target.yml",
]);
const nodeSetupWorkflowJobs = new Map([
  ["ci.yml", new Map([
    ["test-packages", {
      nodeVersion: "22",
      nodeGypStep: "Configure node-gyp headers",
      testCommand: "bun run test",
    }],
  ])],
]);
const bunCheckoutJobs = new Map();
// These workflows dispatch CI, validate titles, or run the standalone Node runner tally.
const workflowsWithoutBun = new Set([
  "nightly-main-tests.yml",
  "pr-title.yml",
  "runner-pool.yml",
]);
const directNodeCommandPattern = /(?:^|(?:&&|\|\||;)\s*)node(?:\.exe)?(?=\s|$)/m;
const directBunStdinPattern = /^\s*bun(?:\.exe)?\s+<<-?\s*['"]?[A-Za-z_][A-Za-z0-9_]*['"]?\s*$/m;

function extractWorkflowJob(source, jobName) {
  const jobStart = source.indexOf(`  ${jobName}:`);
  if (jobStart < 0) return null;
  const bodyStart = source.indexOf("\n", jobStart) + 1;
  if (bodyStart === 0) return null;
  const nextJobOffset = source.slice(bodyStart).search(/^  [A-Za-z0-9_-]+:/m);
  return source.slice(bodyStart, nextJobOffset < 0 ? source.length : bodyStart + nextJobOffset);
}

function extractRunCommands(source) {
  const lines = source.split(/\r?\n/);
  const commands = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const inline = line.match(/^\s*run:\s*(.+)$/);
    if (inline && !/^[|>][-+]?\s*$/.test(inline[1])) {
      commands.push(inline[1]);
      continue;
    }
    if (!/^\s*run:\s*[|>][-+]?\s*$/.test(line)) continue;
    const runIndent = line.match(/^\s*/)[0].length;
    for (index += 1; index < lines.length; index += 1) {
      const blockLine = lines[index];
      if (blockLine.trim() && blockLine.match(/^\s*/)[0].length <= runIndent) {
        index -= 1;
        break;
      }
      commands.push(blockLine.trimStart());
    }
  }
  return commands.join("\n");
}

function verifyNoNodeVersionFile(source, workflowFile) {
  const workflow = YAML.parse(source);
  const pathFilters = workflow.on?.pull_request?.paths;
  if (Array.isArray(pathFilters)) {
    // Watching this file does not use it to select the workflow's runtime.
    workflow.on.pull_request.paths = pathFilters.filter((path) => path !== ".node-version");
  }
  NodeAssertStrict.default.doesNotMatch(JSON.stringify(workflow), /\.node-version/i, workflowFile);
}

function verifyAllowedNodeSetupJobs(source, workflowFile) {
  const nodeSetupJobs = nodeSetupWorkflowJobs.get(workflowFile);
  if (!nodeSetupJobs) return false;

  NodeAssertStrict.default.equal((source.match(/actions\/setup-node@/gi) ?? []).length, nodeSetupJobs.size, workflowFile);
  for (const [jobName, expected] of nodeSetupJobs) {
    const jobSource = extractWorkflowJob(source, jobName);
    NodeAssertStrict.default.ok(jobSource, `${workflowFile}: ${jobName} job missing`);
    const checkoutIndex = jobSource.indexOf("actions/checkout@v4");
    const setupNodeIndex = jobSource.indexOf("actions/setup-node@");
    const nodeGypIndex = jobSource.indexOf(expected.nodeGypStep);
    const testCommandIndex = jobSource.indexOf(expected.testCommand);
    NodeAssertStrict.default.equal(
      (jobSource.match(/actions\/setup-node@/gi) ?? []).length,
      1,
      `${workflowFile}: ${jobName}`,
    );
    NodeAssertStrict.default.match(
      jobSource,
      new RegExp(`node-version:\\s*["']?${expected.nodeVersion}["']?(?:\\s|$)`, "i"),
      `${workflowFile}: ${jobName}`,
    );
    NodeAssertStrict.default.ok(checkoutIndex >= 0, `${workflowFile}: ${jobName} must checkout repository`);
    NodeAssertStrict.default.ok(setupNodeIndex >= 0, `${workflowFile}: ${jobName} must setup Node`);
    NodeAssertStrict.default.ok(nodeGypIndex >= 0, `${workflowFile}: ${jobName} must configure node-gyp headers`);
    NodeAssertStrict.default.ok(testCommandIndex >= 0, `${workflowFile}: ${jobName} must run tests`);
    NodeAssertStrict.default.ok(
      checkoutIndex < setupNodeIndex && setupNodeIndex < nodeGypIndex && nodeGypIndex < testCommandIndex,
      `${workflowFile}: ${jobName} must setup Node before node-gyp and tests`,
    );
  }

  return true;
}

NodeTest.test("direct Node detection only matches shell command tokens", () => {
  for (const fixture of [
    "run: node --version",
    "run: node ./script.mjs",
    "run: node -p \"1 + 1\"",
    "run: |\n  echo ready\n  node --version",
    "run: bun run lint && node ./script.mjs",
  ]) {
    NodeAssertStrict.default.match(extractRunCommands(fixture), directNodeCommandPattern, fixture);
  }
  for (const fixture of [
    "name: node --version",
    "node-version: 24.18.0",
    "run: bun node --version",
    "run: echo node ./script.mjs",
    "run: ./node-script.mjs",
  ]) {
    NodeAssertStrict.default.doesNotMatch(extractRunCommands(fixture), directNodeCommandPattern, fixture);
  }
});

NodeTest.test("direct Bun stdin detection rejects unsupported heredocs", () => {
  for (const fixture of [
    "run: bun <<'NODE'",
    "run: |\n  bun <<-NODE\n  console.log('unsupported')",
    "run: bun.exe <<NODE",
  ]) {
    NodeAssertStrict.default.match(extractRunCommands(fixture), directBunStdinPattern, fixture);
  }
  for (const fixture of [
    "run: bun -e \"$(cat <<'NODE'\nconsole.log('supported')\nNODE\n)\"",
    "run: bun run script.mjs",
  ]) {
    NodeAssertStrict.default.doesNotMatch(extractRunCommands(fixture), directBunStdinPattern, fixture);
  }
});

NodeTest.test("Node version file detection allows trigger paths but rejects runtime references", () => {
  const trigger = 'on:\n  pull_request:\n    paths:\n      - ".node-version"\n';
  verifyNoNodeVersionFile(trigger, "fixture.yml");
  for (const runtime of [
    'jobs:\n  test:\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version-file: .node-version\n',
    'jobs:\n  test:\n    steps:\n      - run: cat .node-version\n',
    'env:\n  NODE_VERSION_FILE: .node-version\n',
  ]) {
    NodeAssertStrict.default.throws(() => verifyNoNodeVersionFile(trigger + runtime, "fixture.yml"), {
      code: "ERR_ASSERTION",
    });
  }
});

NodeTest.test("workflows use Bun runtime and repository commands", () => {
  const workflowFiles = NodeFS.readdirSync(workflowDirectory)
    .filter((file) => file.endsWith(".yml") || file.endsWith(".yaml"))
    .sort();

  NodeAssertStrict.default.ok(workflowFiles.length > 0);
  const packageConsumers = workflowFiles.filter((file) =>
    NodeFS.readFileSync(NodePath.join(workflowDirectory, file), "utf8").includes("ci-package.mjs"),
  );
  NodeAssertStrict.default.deepEqual(packageConsumers, [...packagingWorkflowAllowlist].sort());

  for (const file of workflowFiles) {
    const source = NodeFS.readFileSync(NodePath.join(workflowDirectory, file), "utf8");
    verifyNoNodeVersionFile(source, file);
    if (workflowsWithoutBun.has(file)) {
      NodeAssertStrict.default.doesNotMatch(extractRunCommands(source), /\bbun(?:\.exe)?\s/, file);
    } else {
      NodeAssertStrict.default.match(source, /oven-sh\/setup-bun@v2/, file);
    }
    NodeAssertStrict.default.doesNotMatch(extractRunCommands(source), directBunStdinPattern, file);

    const bunCheckoutJob = bunCheckoutJobs.get(file);
    if (bunCheckoutJob) {
      const jobSource = extractWorkflowJob(source, bunCheckoutJob);
      NodeAssertStrict.default.ok(jobSource, `${file}: ${bunCheckoutJob} job missing`);
      const checkoutIndex = jobSource.indexOf("actions/checkout@v4");
      const setupBunIndex = jobSource.indexOf("oven-sh/setup-bun@v2");
      NodeAssertStrict.default.ok(checkoutIndex >= 0, `${file}: ${bunCheckoutJob} must checkout repository`);
      NodeAssertStrict.default.ok(setupBunIndex >= 0, `${file}: ${bunCheckoutJob} must setup Bun`);
      NodeAssertStrict.default.ok(
        checkoutIndex < setupBunIndex,
        `${file}: ${bunCheckoutJob} checkout must precede setup-bun`,
      );
    }

    if (packagingWorkflowAllowlist.has(file)) {
      NodeAssertStrict.default.equal((source.match(/actions\/setup-node@/gi) ?? []).length, 1, file);
      NodeAssertStrict.default.match(source, /actions\/setup-node@v\d+/i, file);
      NodeAssertStrict.default.match(source, /node-version:\s*["']?24\.18\.0["']?(?:\s|$)/i, file);
      NodeAssertStrict.default.doesNotMatch(source, /package-manager-cache\s*:/i, file);
      NodeAssertStrict.default.match(
        extractRunCommands(source),
        /bun[^\r\n]*desktop-packaging\/target-package\/ci-package\.mjs/i,
        file,
      );
      NodeAssertStrict.default.ok(
        source.indexOf("actions/setup-node@") < source.indexOf("ci-package.mjs"),
        `${file}: Node setup must precede ci-package`,
      );
    } else if (!verifyAllowedNodeSetupJobs(source, file)) {
      NodeAssertStrict.default.doesNotMatch(source, /actions\/setup-node@/i, file);
      NodeAssertStrict.default.doesNotMatch(source, /\bnode-version\s*:/i, file);
      if (file === "runner-pool.yml") {
        NodeAssertStrict.default.equal(
          extractRunCommands(source),
          'node scripts/agent/runner-pool.mjs --repo "${{ github.repository }}" --apply',
          file,
        );
      } else {
        NodeAssertStrict.default.doesNotMatch(extractRunCommands(source), directNodeCommandPattern, file);
      }
    }
  }
});
