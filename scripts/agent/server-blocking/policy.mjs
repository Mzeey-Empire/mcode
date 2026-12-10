import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { FAMILIES } from "./families.mjs";

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function hasValidTopLevel(policy) {
  return isRecord(policy) && Object.keys(policy).every((key) => ["allowances", "helpers", "databaseBoundary"].includes(key))
    && isRecord(policy.allowances) && (policy.helpers === undefined || Array.isArray(policy.helpers))
    && (policy.databaseBoundary === undefined || Array.isArray(policy.databaseBoundary));
}

function hasValidFileEntry(sourceFile, operations) {
  return Boolean(sourceFile) && !sourceFile.includes("\\") && !NodePath.posix.isAbsolute(sourceFile)
    && !/^[A-Za-z]:/.test(sourceFile)
    && sourceFile.split("/").every((part) => part && part !== "." && part !== "..")
    && isRecord(operations);
}

function hasValidAllowance(family, operation, allowance, helperOperations) {
  const knownOperation = family === "helper" ? helperOperations.has(operation) : FAMILIES[family].operations.includes(operation);
  return knownOperation && isRecord(allowance)
    && Object.keys(allowance).every((key) => key === "count" || key === "reason")
    && Number.isSafeInteger(allowance.count) && allowance.count > 0
    && typeof allowance.reason === "string" && allowance.reason.trim() !== "";
}

function collectFileAllowances(family, sourceFile, operations, entries, invalid, helperOperations, databaseBoundary) {
  if (family === "sqliteImport" && databaseBoundary.some((entry) => entry.path === sourceFile)) {
    invalid(`SQLite allowance for database boundary file: ${sourceFile}`);
    return;
  }
  if (!hasValidFileEntry(sourceFile, operations)) {
    invalid(`Invalid file entry: ${sourceFile}`);
    return;
  }
  for (const [operation, allowance] of Object.entries(operations)) {
    if (!hasValidAllowance(family, operation, allowance, helperOperations)) {
      invalid(`Invalid allowance: ${family} ${sourceFile} ${operation}`);
      continue;
    }
    entries.push({ family, file: sourceFile, operation, allowance: allowance.count, reason: allowance.reason });
  }
}

function hasValidHelper(entry) {
  return isRecord(entry) && Object.keys(entry).every((key) => ["file", "symbol", "reason"].includes(key))
    && typeof entry.file === "string" && hasValidFileEntry(entry.file, {})
    && typeof entry.symbol === "string" && /^[\p{ID_Start}_$][\p{ID_Continue}$]*(\.[\p{ID_Start}_$][\p{ID_Continue}$]*)?$/u.test(entry.symbol)
    && typeof entry.reason === "string" && entry.reason.trim() !== "";
}

function collectHelpers(registrations, invalid) {
  const helpers = [];
  const seen = new Set();
  for (const entry of registrations) {
    if (!hasValidHelper(entry)) {
      invalid("Invalid helper registration");
      continue;
    }
    const operation = `${entry.file}#${entry.symbol}`;
    if (seen.has(operation)) {
      invalid(`Duplicate helper registration: ${operation}`);
      continue;
    }
    seen.add(operation);
    helpers.push(entry);
  }
  return helpers;
}

function hasValidBoundaryEntry(entry) {
  return isRecord(entry) && Object.keys(entry).every((key) => key === "path" || key === "reason")
    && typeof entry.path === "string" && hasValidFileEntry(entry.path, {})
    && typeof entry.reason === "string" && entry.reason.trim() !== "";
}

function collectDatabaseBoundary(root, files, registrations, invalid) {
  const boundary = [];
  const seen = new Set();
  for (const entry of registrations) {
    if (!hasValidBoundaryEntry(entry)) {
      invalid("Invalid database boundary entry");
      continue;
    }
    if (seen.has(entry.path)) {
      invalid(`Duplicate database boundary entry: ${entry.path}`);
      continue;
    }
    seen.add(entry.path);
    if (!files.includes(entry.path) || !NodeFS.statSync(NodePath.join(root, entry.path), { throwIfNoEntry: false })?.isFile()) {
      invalid(`Database boundary must name a scanned file: ${entry.path}`);
      continue;
    }
    boundary.push(entry);
  }
  return boundary;
}

/** Load and validate the reviewed policy; never write or infer allowances. */
export function loadPolicy(root, files) {
  const file = "scripts/agent/server-blocking/policy.json";
  const entries = [];
  let helpers = [];
  let databaseBoundary = [];
  const diagnostics = [];
  const invalid = (message) => diagnostics.push({ category: "policy", file, message });
  let policy;
  try {
    policy = JSON.parse(NodeFS.readFileSync(NodePath.join(root, file), "utf8"));
  } catch (error) {
    invalid(`Cannot read policy: ${error.message}`);
    return { entries, helpers, databaseBoundary, diagnostics };
  }
  if (!hasValidTopLevel(policy)) {
    invalid("Expected allowances and optional helpers and databaseBoundary lists");
    return { entries, helpers, databaseBoundary, diagnostics };
  }
  databaseBoundary = collectDatabaseBoundary(root, files, policy.databaseBoundary ?? [], invalid);
  helpers = collectHelpers(policy.helpers ?? [], invalid);
  const helperOperations = new Set(helpers.map((entry) => `${entry.file}#${entry.symbol}`));
  for (const [family, files] of Object.entries(policy.allowances)) {
    if (!Object.hasOwn(FAMILIES, family) || !isRecord(files)) {
      invalid(`Invalid family: ${family}`);
      continue;
    }
    for (const [sourceFile, operations] of Object.entries(files)) {
      collectFileAllowances(family, sourceFile, operations, entries, invalid, helperOperations, databaseBoundary);
    }
  }
  return { entries, helpers, databaseBoundary, diagnostics };
}

function violationCategory(group, files) {
  if (!files.includes(group.file)) return "removed-file";
  if (group.calls.length > group.allowance) return "increase";
  return "stale-allowance";
}

/** Require exact counts, including stale allowances and removed source paths. */
export function comparePolicy(files, findings, entries, databaseBoundary) {
  const key = (entry) => JSON.stringify([entry.family, entry.file, entry.operation]);
  const groups = new Map();
  const comparedFindings = findings.filter((finding) => finding.family !== "sqliteImport"
    || !databaseBoundary.some((entry) => entry.path === finding.file));
  for (const finding of comparedFindings) {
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
