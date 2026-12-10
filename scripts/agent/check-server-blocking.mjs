#!/usr/bin/env bun
/** Inspect production server sources against reviewed blocking-operation allowances. */
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { createInspectionProgram, discoverSources, relativeFile } from "./server-blocking/discover.mjs";
import { inspectFile, registerHelpers } from "./server-blocking/inspect.mjs";
import { applyExecutionExemptions, loadPolicy, comparePolicy } from "./server-blocking/policy.mjs";
import { AUDIT_LIMITATION, buildReport, formatReport } from "./server-blocking/report.mjs";

const ts = NodeModule.createRequire(new URL("../../apps/server/package.json", import.meta.url))("typescript");
let root = NodeURL.fileURLToPath(new URL("../../", import.meta.url));
let json = false;
const cliDiagnostics = [];
const args = process.argv.slice(2);
if (args.includes("--help")) {
  console.log(`Usage: bun scripts/agent/check-server-blocking.mjs [--root <dir>] [--json]\nPolicy: servingEntries [{path, reason}], workerEntries [{path, kind: worker|child, reason}], exemptions [{path, class: startup|shutdown|worker|child, reason, evidence}]. Entries name individual scanned files; worker and child exemptions require exclusive worker reachability.\n${AUDIT_LIMITATION}`);
  process.exit(0);
}
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === "--json") json = true;
  else if (args[index] === "--root" && args[index + 1] && !args[index + 1].startsWith("--")) root = NodePath.resolve(args[++index]);
  else cliDiagnostics.push({ category: "inspection", message: `Unknown or incomplete argument: ${args[index]}` });
}
// Windows temporary roots may use an 8.3 alias while workspace links resolve to long paths.
root = ts.sys.realpath(root);
const discovery = discoverSources(ts, root);
const files = discovery.files.map((file) => relativeFile(root, file));
const findings = [];
const policy = loadPolicy(root, files);
const execution = applyExecutionExemptions(discovery.graph, policy);
const exemptFiles = new Set(execution.exemptFiles);
const registry = registerHelpers(ts, root, discovery.sources, policy.helpers);
const checker = createInspectionProgram(ts, discovery).getTypeChecker();
const diagnostics = [...cliDiagnostics, ...discovery.diagnostics, ...policy.diagnostics, ...registry.diagnostics, ...execution.diagnostics];
for (let index = 0; index < files.length; index += 1) {
  if (exemptFiles.has(files[index])) continue;
  const source = discovery.sources.get(discovery.files[index]);
  if (!source || source.parseDiagnostics.length > 0) continue;
  const result = inspectFile(ts, source, files[index], checker, registry.helpers);
  findings.push(...result.findings);
  diagnostics.push(...result.diagnostics);
}
const violations = comparePolicy(files, findings, policy.entries, policy.databaseBoundary);
console.log(formatReport(buildReport(files.filter((file) => !exemptFiles.has(file)), findings, violations, diagnostics, policy.databaseBoundary, execution.exemptFiles), json));
process.exitCode = diagnostics.length > 0 ? 2 : violations.length > 0 ? 1 : 0;
