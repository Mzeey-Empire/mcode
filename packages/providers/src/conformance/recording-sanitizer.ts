import * as NodeOS from "node:os";
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import { ProviderRecordingEntrySchema, ProviderRecordingHeaderSchema } from "@mcode/contracts/models/provider-recording";
import { mapRecordingDeltas, mapRecordingWire, projectRecordingMetadata } from "./recording-privacy.js";

/** Rejects the recording machine's identity, including reassembled stream fragments. */
export function assertRecordingMachinePrivacy(rows: unknown[], source: unknown[] = rows): void {
  const deny = new Set<string>();
  const add = (value: string) => {
    if (value.length < 3) return;
    deny.add(value.toLowerCase());
    deny.add(value.toLowerCase().replace(/[^a-z0-9]/g, ""));
  };
  const home = NodeOS.homedir();
  const username = NodeOS.userInfo().username;
  for (const value of [home, NodeOS.hostname(), username, ...username.split(/[. _-]/), ...home.split(/[\\/]/).slice(2)]) add(value);
  for (const field of ["user.name", "user.email"]) {
    const result = NodeChildProcess.spawnSync("git", ["config", "--get", field], { encoding: "utf8", windowsHide: true });
    if (result.error || (result.status !== 0 && result.status !== 1)) throw new TypeError("Cannot derive recording machine Git identity");
    add(result.stdout.trim());
  }
  function accounts(value: unknown): void {
    if (typeof value === "string" && /^\s*[[{"]/.test(value)) { try { accounts(JSON.parse(value)); } catch (error) { if (!(error instanceof SyntaxError)) throw error; } }
    else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) {
      if (["email", "organization"].includes(key) && typeof item === "string") add(item);
      accounts(item);
    }
  }
  accounts(source);
  const scan = (text: string): string => {
    const lower = text.toLowerCase();
    const slug = lower.replace(/[^a-z0-9]/g, "");
    for (const value of deny) {
      const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, "i").test(lower)
        || (value.length >= 4 && slug.includes(value.replace(/[^a-z0-9]/g, "")))) throw new TypeError("Recording contains recording-machine identity");
    }
    return text;
  };
  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      if (visitEncoded(value, visit)) return;
      scan(value);
    } else if (Array.isArray(value)) value.forEach((item) => visit(item));
    else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) {
      if (/^(?:installationid|hookname|sourcepath|skills|memorypaths|transcriptpath)$/i.test(key.replace(/[^a-z0-9]/gi, ""))) throw new TypeError("Recording contains private machine metadata");
      visit(item);
    }
  };
  visit(rows);
  mapRecordingDeltas(rows.slice(1).map((row) => ProviderRecordingEntrySchema().parse(row)), scan);
}

/** Recognizes credential names independently of casing and separator conventions. */
export function isRecordingCredentialKey(key: string): boolean {
  return /authorization|cookie|password|secret|^(?:access|refresh|id|api|auth|bearer)?token$|apikey/.test(key.replace(/[^a-z0-9]/gi, "").toLowerCase());
}
const absolutePath = /(?<![a-z0-9_:/])(?:[a-z]:[\\/]|\\\\[^\\/\s]+[\\/]|\/(?!\/))[^\s"'\x60<>|:;,()[\]{}]+/gi;

function visitEncoded(value: string, visit: (value: unknown) => void): boolean {
  if (!/^\s*[[{"]/.test(value)) return false;
  try { visit(JSON.parse(value)); return true; }
  catch (error) { if (!(error instanceof SyntaxError)) throw error; return false; }
}

function isDeferredDelta(record: Record<string, unknown>, name: string, item: unknown): boolean {
  return (/^(?:input_json_delta|text_delta|thinking_delta)$/.test(String(record.type)) && ["partial_json", "text", "thinking"].includes(name)) || (name === "delta" && typeof item === "string");
}

function recordingSanitizer(projectRoot: string, environment: Record<string, string | undefined>) {
  const replacements = new Map<string, string>();
  const addPath = (path: string, replacement: string) => {
    for (const spelling of [path, path.replaceAll("\\", "/"), path.replaceAll("/", "\\")]) replacements.set(spelling, replacement);
  };
  addPath(projectRoot, "$PROJECT_ROOT");
  addPath(NodeOS.homedir(), "$HOME");
  for (const [key, value] of Object.entries(environment)) {
    if (isRecordingCredentialKey(key) && value && value.length >= 8) replacements.set(value, "$REDACTED");
  }
  const pathAlias = (path: string): string => {
    const normalized = path.replaceAll("\\", "/");
    const project = projectRoot.replaceAll("\\", "/");
    if (normalized.toLowerCase() === project.toLowerCase() || normalized.toLowerCase().startsWith(project.toLowerCase() + "/")) return "$PROJECT_ROOT" + normalized.slice(project.length);
    return "$ABSOLUTE_PATH_" + NodeCrypto.createHash("sha256").update(normalized).digest("hex").slice(0, 12);
  };
  function cleanString(value: string): string {
    if (/^\s*[[{"]/.test(value)) {
      try { return JSON.stringify(clean(JSON.parse(value))); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    }
    // Match whole decoded paths before replacing their roots, including quoted paths with spaces.
    if (/^(?:[a-z]:[\\/]|\\\\|\/(?!\/))/i.test(value)) return pathAlias(value);
    value = value.replace(/(["'])([a-z]:[\\/][^"']+|\\\\[^"']+|\/(?!\/)[^"']+)\1/gi, (_match, quote: string, path: string) => quote + pathAlias(path) + quote);
    value = value.replace(absolutePath, pathAlias);
    for (const [source, replacement] of [...replacements].sort((a, b) => b[0].length - a[0].length)) {
      value = value.replace(new RegExp(source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), () => replacement);
    }
    value = value.replace(/https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?[^\s"'\\<>]*/gi, "$MCODE_MCP_URL");
    value = value.replace(/\bBearer\s+[^\s"'\\,;}]+/gi, "Bearer $REDACTED");
    value = value.replace(/((?:password|secret|(?:access|refresh|id|api|auth|bearer)?[_-]?token|api[_-]?key)\s*[=:]\s*)[^\s"'\\,;}]+/gi, "$1$REDACTED");
    value = value.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "$ACCOUNT_EMAIL");
    return value;
  }
  function clean(value: unknown, key = ""): unknown {
    if (isRecordingCredentialKey(key)) return "$REDACTED";
    if (typeof value === "string") {
      return cleanFieldString(value, key, cleanString);
    }
    if (Array.isArray(value)) return value.map((item) => clean(item));
    if (!value || typeof value !== "object") return value;
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.entries(record).map(([name, item]) => [
      name, name === "env" || name === "environment"
        ? Object.fromEntries(Object.keys(item as object).map((name) => [name, "$REDACTED"]))
        : isDeferredDelta(record, name, item) ? item : clean(item, name),
    ]));
  }
  return { clean, cleanString };
}

function cleanFieldString(value: string, key: string, cleanString: (value: string) => string): string {
  if (["type", "role", "subtype", "method"].includes(key)) return value;
  if (["user", "username"].includes(key) && value === NodeOS.userInfo().username) return "$USER";
  if (["host", "hostname"].includes(key) && value === NodeOS.hostname()) return "$HOST";
  return cleanString(value);
}

/** Sanitizes an independent live-row oracle using the same decoded path aliases as the wire. */
export function sanitizeProviderRecordingExpected(value: unknown, projectRoot: string): unknown {
  const { clean } = recordingSanitizer(projectRoot, process.env);
  const sanitized = clean(value);
  assertRecordingMachinePrivacy([{}, { kind: "out", seq: 0, t: 0, lane: "oracle", line: JSON.stringify(sanitized) }]);
  return sanitized;
}

/** Sanitizes scripted wire recordings without replacing their model prose or accounting. */
export function sanitizeProviderRecording(rows: unknown[], environment: Record<string, string | undefined> = process.env): unknown[] {
  const header = ProviderRecordingHeaderSchema().parse(rows[0]);
  if (header.recorder?.profile !== "auth-only-v1") throw new TypeError("Only hermetically recorded scenarios can become committed fixtures");
  const { clean, cleanString } = recordingSanitizer(header.projectRoot, environment);
  const entries = mapRecordingWire(rows.slice(1).map((row) => ProviderRecordingEntrySchema().parse(row)), projectRecordingMetadata);
  const sanitized = [clean(header), ...entries.map((entry) => {
    if (entry.kind === "err") return { ...entry, chunk: "" };
    if (entry.kind === "spawn") return { ...clean(entry) as object, argvShape: entry.argvShape.map((arg) => arg.startsWith("-") ? arg.split("=")[0]! : "<value>") };
    return clean(entry);
  })];
  const result = [sanitized[0], ...mapRecordingDeltas(sanitized.slice(1).map((row) => ProviderRecordingEntrySchema().parse(row)), cleanString)];
  assertRecordingMachinePrivacy(result, rows);
  return result;
}
