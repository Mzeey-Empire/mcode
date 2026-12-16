import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeHTTP from "node:http";
import { Effect } from "effect";
import { startBoundary } from "@mcode/shared/effect";
import { diag } from "@mcode/shared/diagnostics";
import { attributeExitToControl } from "../diagnostics/server-diagnostics.js";
import { requestClient } from "../diagnostics/request-client.js";
import type { ApplicationDatabaseWriter } from "../persistence/sqlite/application-database-writer.js";
import type { WebSocketServer } from "ws";

/** Controls exposed by the opt-in packaged reliability harness. */
export const RELIABILITY_HARNESS_CONTROLS = [
  "server-exit",
  "server-hang",
  "transport-loss",
  "persistence-failure",
] as const;

/** A reliability harness control name. */
export type ReliabilityHarnessControl = (typeof RELIABILITY_HARNESS_CONTROLS)[number];

/** Versioned capability document shared by the packaged runner and server. */
export interface ReliabilityHarnessCapability {
  readonly version: 1;
  readonly token: string;
  readonly runId: string;
}

/** Command accepted by the private reliability route. */
export interface ReliabilityHarnessCommand {
  readonly control: ReliabilityHarnessControl;
  readonly durationMs?: number;
}

/** Runtime adapter for deterministic server faults in one isolated run. */
export interface ReliabilityHarnessAdapter {
  readonly enabled: boolean;
  handleRequest(
    request: NodeHTTP.IncomingMessage,
    response: NodeHTTP.ServerResponse,
    sockets: WebSocketServer["clients"],
  ): Promise<boolean>;
}

const CAPABILITY_PATH_ENV = "MCODE_RELIABILITY_CAPABILITY_PATH";
const RELIABILITY_PATH = "/__mcode/reliability";
const MAX_BODY_BYTES = 8 * 1024;
const MAX_HANG_MS = 30_000;

/** Read and validate the opt-in capability document, or return null. */
export function readReliabilityHarnessCapability(
  capabilityPath = process.env[CAPABILITY_PATH_ENV],
): ReliabilityHarnessCapability | null {
  if (!capabilityPath || !NodePath.isAbsolute(capabilityPath)) return null;
  const normalizedPath = NodePath.resolve(capabilityPath);
  try {
    const stat = NodeFS.lstatSync(normalizedPath);
    if (!stat.isFile()) return null;
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(normalizedPath, "utf8"));
    return parseReliabilityHarnessCapability(parsed);
  } catch {
    return null;
  }
}

function parseReliabilityHarnessCapability(value: unknown): ReliabilityHarnessCapability | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (record.version !== 1 || !isCapabilityToken(record.token) || !isCapabilityRunId(record.runId)) {
    return null;
  }
  return { version: 1, token: record.token, runId: record.runId };
}

function isCapabilityToken(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

function isCapabilityRunId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/u.test(value);
}

/** Build a server adapter only when the explicit capability is present. */
export function createReliabilityHarnessAdapter(
  writer: Pick<ApplicationDatabaseWriter, "setQueryOnlyForReliability">,
  capability = readReliabilityHarnessCapability(),
  hooks: {
    readonly blockEventLoop?: (durationMs: number) => void;
  } = {},
): ReliabilityHarnessAdapter {
  if (!capability) return { enabled: false, handleRequest: async () => false };

  let persistenceFailure = false;
  const block = hooks.blockEventLoop ?? blockEventLoop;
  const closeSockets = (sockets: WebSocketServer["clients"]): void => {
    for (const socket of sockets) {
      if (socket.readyState === 1) socket.close(1012, "Reliability control");
    }
  };

  return {
    enabled: true,
    async handleRequest(request, response, sockets): Promise<boolean> {
      const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1");
      if (request.method !== "POST" || requestUrl.pathname !== RELIABILITY_PATH) return false;
      if (!authorizeReliabilityRequest(request, response, capability)) return true;
      const body = await readReliabilityCommand(request, response);
      if (!body) return true;
      try {
        persistenceFailure = await executeReliabilityControl({ ...body, client: requestClient(request) }, sockets, block, writer, persistenceFailure, closeSockets);
      } catch {
        response.writeHead(500);
        response.end("Reliability control failed");
        return true;
      }
      response.writeHead(202, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      response.end(JSON.stringify({ accepted: true, control: body.control }));
      return true;
    },
  };
}

function authorizeReliabilityRequest(
  request: NodeHTTP.IncomingMessage,
  response: NodeHTTP.ServerResponse,
  capability: ReliabilityHarnessCapability,
): boolean {
  if (!isLoopbackAddress(request.socket.remoteAddress)) {
    response.writeHead(403);
    response.end("Forbidden");
    return false;
  }
  const token = request.headers["x-mcode-reliability-token"];
  if (typeof token === "string" && safeTokenEqual(token, capability.token)) return true;
  response.writeHead(401);
  response.end("Unauthorized");
  return false;
}

async function readReliabilityCommand(
  request: NodeHTTP.IncomingMessage,
  response: NodeHTTP.ServerResponse,
): Promise<ReliabilityHarnessCommand | null> {
  try {
    return await readCommand(request);
  } catch (error) {
    response.writeHead(400);
    response.end(error instanceof Error ? error.message : "Invalid command");
    return null;
  }
}

async function executeReliabilityControl(
  command: ReliabilityHarnessCommand & { client: string },
  sockets: WebSocketServer["clients"],
  block: (durationMs: number) => void,
  writer: Pick<ApplicationDatabaseWriter, "setQueryOnlyForReliability">,
  persistenceFailure: boolean,
  closeSockets: (sockets: WebSocketServer["clients"]) => void,
): Promise<boolean> {
  const id = NodeCrypto.randomUUID().slice(0, 8);
  diag.emit("app.control", {}, () => ({ id, ...command }));
  switch (command.control) {
    case "server-exit":
      attributeExitToControl(id);
      diag.flushSync();
      deferReliabilityControl(() => process.exit(137));
      return persistenceFailure;
    case "server-hang":
      deferReliabilityControl(() => recordHang(id, block, command.durationMs ?? 1_000));
      return persistenceFailure;
    case "transport-loss":
      closeSockets(sockets);
      return persistenceFailure;
    case "persistence-failure":
      if (!persistenceFailure) await writer.setQueryOnlyForReliability(true);
      return true;
  }
}

function deferReliabilityControl(control: () => void): void {
  startBoundary(Effect.callback<void>((resume) => {
    const immediate = setImmediate(() => {
      try { control(); } finally { resume(Effect.void); }
    });
    return Effect.sync(() => clearImmediate(immediate));
  }));
}

function recordHang(controlId: string, block: (durationMs: number) => void, durationMs: number): void {
  const startedAt = Date.now();
  const startedMonotonic = performance.now();
  block(durationMs);
  const elapsedMs = performance.now() - startedMonotonic;
  diag.emit("app.hang", {}, () => ({ control: controlId, startedAt, endedAt: Date.now(), elapsedMs }));
}

async function readCommand(request: NodeHTTP.IncomingMessage): Promise<ReliabilityHarnessCommand> {
  const parsed = parseReliabilityCommandJson(await readReliabilityBody(request));
  if (!parsed || typeof parsed !== "object") throw new Error("Reliability command must be an object");
  const value = parsed as Record<string, unknown>;
  const control = parseReliabilityControl(value.control);
  const durationMs = parseReliabilityDuration(value.durationMs);
  return {
    control,
    ...(durationMs === undefined ? {} : { durationMs }),
  };
}

async function readReliabilityBody(request: NodeHTTP.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new Error("Reliability command is too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function parseReliabilityCommandJson(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    throw new Error("Reliability command must be JSON");
  }
}

function parseReliabilityControl(value: unknown): ReliabilityHarnessControl {
  if (!(RELIABILITY_HARNESS_CONTROLS as readonly string[]).includes(String(value))) {
    throw new Error("Unknown reliability control");
  }
  return value as ReliabilityHarnessControl;
}

function parseReliabilityDuration(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= MAX_HANG_MS) {
    return value;
  }
  throw new Error(`Reliability hang duration must be between 1 and ${MAX_HANG_MS} milliseconds`);
}

function safeTokenEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);
  return leftBytes.length === rightBytes.length && NodeCrypto.timingSafeEqual(leftBytes, rightBytes);
}

function isLoopbackAddress(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

function blockEventLoop(durationMs: number): void {
  const end = Date.now() + durationMs;
  while (Date.now() < end) {
    // Deliberately occupy the event loop for the requested bounded interval.
  }
}
