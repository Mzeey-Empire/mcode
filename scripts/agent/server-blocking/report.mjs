import { FAMILIES } from "./families.mjs";

/** Scope shared by command help and every report. */
export const AUDIT_LIMITATION = "Audit limitation: primitive bindings follow supported imports, literal properties, require/await import, destructuring and const aliases inside one file. Audited helpers follow declarations across first-party imports and re-exports. Helper methods on receivers typed only as an interface are not counted. Behaviour through injected functions, callbacks, bind/call/apply and code in dependencies remains outside this inspector. Calls through a whole runtime global passed elsewhere, such as an injected process, are not followed. Zero SQLite imports outside the boundary is not evidence that no serving SQL runs; injected database handles and Drizzle stores need the reader-pool audit, not this check.";

/** Build stable per-file rows, including files with zero invocations. */
export function buildReport(files, findings, violations, diagnostics, databaseBoundary, exemptFiles = []) {
  const familyTotals = Object.fromEntries(Object.keys(FAMILIES).map((family) => [family, 0]));
  const rows = files.map((file) => ({ file, counts: Object.fromEntries(Object.keys(FAMILIES).map((family) => [family, {}])) }));
  const byFile = new Map(rows.map((row) => [row.file, row]));
  for (const entry of databaseBoundary) {
    if (byFile.has(entry.path)) byFile.get(entry.path).databaseBoundary = { reason: entry.reason };
  }
  for (const finding of findings) {
    const counts = byFile.get(finding.file).counts[finding.family];
    counts[finding.operation] = (counts[finding.operation] ?? 0) + 1;
    familyTotals[finding.family] += 1;
  }
  for (const row of rows) {
    for (const family of Object.keys(FAMILIES)) {
      row.counts[family] = Object.fromEntries(Object.entries(row.counts[family]).sort(([left], [right]) => left.localeCompare(right, "en")));
    }
  }
  return { scannedFileTotal: files.length, exemptFileTotal: exemptFiles.length, exemptFiles, auditLimitation: AUDIT_LIMITATION, files: rows, familyInvocationTotals: familyTotals, findings, violations, diagnostics };
}

/** Render text or a single JSON object with diagnostics separate from budget violations. */
export function formatReport(report, json) {
  if (json) return JSON.stringify(report, null, 2);
  const lines = [`Scanned files: ${report.scannedFileTotal}`, `Exempt files: ${report.exemptFileTotal}`];
  lines.push(report.auditLimitation);
  for (const row of report.files) {
    const families = Object.entries(row.counts).map(([family, counts]) => {
      const operations = Object.entries(counts).sort(([left], [right]) => left.localeCompare(right, "en"));
      const total = operations.reduce((sum, [, count]) => sum + count, 0);
      const detail = operations.map(([operation, count]) => `${operation} ${count}`).join(", ");
      const boundary = family === "sqliteImport" && row.databaseBoundary ? ` boundary (${row.databaseBoundary.reason})` : "";
      return `${family} ${total}${total > 0 ? ` (${detail})` : ""}${boundary}`;
    });
    lines.push(`${row.file}  ${families.join("  ")}`);
  }
  const totals = Object.entries(report.familyInvocationTotals).map(([family, count]) => `${family} ${count}`).join(", ");
  lines.push(`Per-family invocation totals (not unique runtime operations): ${totals}`, "Budget violations:");
  for (const violation of report.violations) {
    const calls = violation.calls.map((call) => `${call.line}:${call.column}`).join(", ");
    lines.push(`${violation.file}${calls ? `:${calls}` : ""} ${violation.family} ${violation.operation}: actual ${violation.actual}, allowance ${violation.allowance}; ${violation.reason} (${violation.category})`);
  }
  lines.push("Diagnostics:");
  for (const diagnostic of report.diagnostics) {
    const position = diagnostic.line ? `:${diagnostic.line}:${diagnostic.column}` : "";
    lines.push(`${diagnostic.category}: ${diagnostic.file ?? ""}${position} ${diagnostic.message}`);
  }
  return lines.join("\n");
}
