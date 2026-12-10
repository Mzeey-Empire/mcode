import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { FAMILIES } from "./families.mjs";

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function hasValidTopLevel(policy) {
  return isRecord(policy) && Object.keys(policy).every((key) => key === "allowances") && isRecord(policy.allowances);
}

function hasValidFileEntry(sourceFile, operations) {
  return Boolean(sourceFile) && !sourceFile.includes("\\") && !NodePath.posix.isAbsolute(sourceFile)
    && !/^[A-Za-z]:/.test(sourceFile)
    && sourceFile.split("/").every((part) => part && part !== "." && part !== "..")
    && isRecord(operations);
}

function hasValidAllowance(family, operation, allowance) {
  return FAMILIES[family].operations.includes(operation) && isRecord(allowance)
    && Object.keys(allowance).every((key) => key === "count" || key === "reason")
    && Number.isSafeInteger(allowance.count) && allowance.count > 0
    && typeof allowance.reason === "string" && allowance.reason.trim() !== "";
}

function collectFileAllowances(family, sourceFile, operations, entries, invalid) {
  if (!hasValidFileEntry(sourceFile, operations)) {
    invalid(`Invalid file entry: ${sourceFile}`);
    return;
  }
  for (const [operation, allowance] of Object.entries(operations)) {
    if (!hasValidAllowance(family, operation, allowance)) {
      invalid(`Invalid allowance: ${family} ${sourceFile} ${operation}`);
      continue;
    }
    entries.push({ family, file: sourceFile, operation, allowance: allowance.count, reason: allowance.reason });
  }
}

/** Load and validate the reviewed policy; never write or infer allowances. */
export function loadPolicy(root) {
  const file = "scripts/agent/server-blocking/policy.json";
  const entries = [];
  const diagnostics = [];
  const invalid = (message) => diagnostics.push({ category: "policy", file, message });
  let policy;
  try {
    policy = JSON.parse(NodeFS.readFileSync(NodePath.join(root, file), "utf8"));
  } catch (error) {
    invalid(`Cannot read policy: ${error.message}`);
    return { entries, diagnostics };
  }
  if (!hasValidTopLevel(policy)) {
    invalid("Expected only an allowances object");
    return { entries, diagnostics };
  }
  for (const [family, files] of Object.entries(policy.allowances)) {
    if (!Object.hasOwn(FAMILIES, family) || !isRecord(files)) {
      invalid(`Invalid family: ${family}`);
      continue;
    }
    for (const [sourceFile, operations] of Object.entries(files)) {
      collectFileAllowances(family, sourceFile, operations, entries, invalid);
    }
  }
  return { entries, diagnostics };
}

function violationCategory(group, files) {
  if (!files.includes(group.file)) return "removed-file";
  if (group.calls.length > group.allowance) return "increase";
  return "stale-allowance";
}

/** Require exact counts, including stale allowances and removed source paths. */
export function comparePolicy(files, findings, entries) {
  const key = (entry) => JSON.stringify([entry.family, entry.file, entry.operation]);
  const groups = new Map();
  for (const finding of findings) {
    const identity = key(finding);
    if (!groups.has(identity)) groups.set(identity, { ...finding, calls: [], allowance: 0, reason: "No allowance" });
    groups.get(identity).calls.push({ line: finding.line, column: finding.column });
  }
  for (const entry of entries) {
    const identity = key(entry);
    groups.set(identity, { ...groups.get(identity), ...entry, calls: groups.get(identity)?.calls ?? [] });
  }
  const violations = [];
  for (const group of groups.values()) {
    const actual = group.calls.length;
    if (actual === group.allowance && files.includes(group.file)) continue;
    const category = violationCategory(group, files);
    const { family, file, operation, allowance, reason, calls } = group;
    violations.push({ category, family, file, operation, actual, allowance, reason, calls });
  }
  return violations.sort((left, right) => left.file.localeCompare(right.file, "en") || left.operation.localeCompare(right.operation, "en"));
}
