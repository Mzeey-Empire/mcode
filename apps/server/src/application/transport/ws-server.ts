/**
 * HTTP + WebSocket server setup.
 * Creates an HTTP server for health checks and attachment serving,
 * and a WebSocket server on the same port for RPC + push events.
 */

import * as NodeHTTP from "node:http";
import * as NodeCrypto from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { logger } from "@mcode/shared";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Data, Effect, Exit, Latch, Scope } from "effect";
import {
  type DisconnectedTerminalCreate,
} from "../../features/terminal/backends/terminal-backend.js";
import { BinaryUploadHeaderSchema, WebSocketRequestSchema, type BinaryUploadHeader, type WebSocketResponse } from "@mcode/contracts/ws/protocol";
import { WS_METHODS } from "@mcode/contracts/ws/methods";
import { routeMessage, type RouterDeps } from "./ws-router.js";
import { addClient, removeClient } from "./push.js";
import { handleBinaryUpload } from "../../features/attachments/transport/binary-upload.js";
import { extractToken, buildAuthCookie, matchesAuthToken, validateInstanceAttachment } from "./auth.js";
import { handleWorkspaceImageRequest } from "../../features/projects/files/transport/workspace-image-route.js";
import { handleLaunchTelemetryRequest } from "./launch-telemetry-route.js";
import * as NodeFS from "node:fs";
import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import { getMcodeDir } from "@mcode/shared";
import type { BrowserAutomationHostConnectionAuthorization } from "../../features/browser-automation/index.js";
import { EXTERNAL_THREAD_CONTROL_MCP_PATH } from "../../features/thread-control/index.js";
import { MCODE_MCP_PATH, type McodeMcpServer } from "../../features/mcode-mcp/index.js";
import type { ReliabilityHarnessAdapter } from "../../runtime/reliability-harness/control.js";
import { requestClient } from "../../runtime/diagnostics/request-client.js";
import { launchTelemetry, type LaunchRpc } from "../../runtime/diagnostics/launch-telemetry.js";
import { diag } from "@mcode/shared/diagnostics";
import type { ExecutionMailboxDepth } from "../../features/agents/execution/execution-mailbox-scheduler.js";

/** Match stored thread IDs used for the custom attachment protocol (UUID, lowercase hex). */
const ATTACHMENT_THREAD_SEGMENT = /^[a-f0-9-]+$/;
/** Filename is `{attachmentUuid}.{ext}` under the thread directory. */
const ATTACHMENT_FILE_SEGMENT = /^[a-f0-9-]+\.\w+$/;

/** Extension to MIME for persisted attachment files (aligned with desktop shell protocol). */
const ATTACHMENT_EXT_MIME: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  pdf: "application/pdf",
  txt: "text/plain",
  rtf: "application/rtf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
};

export type WsServerDeps = RouterDeps & {
  authToken: string;
  singleInstance?: boolean;
  instanceToken?: string | null;
  worktreeIdentity?: string | null;
  shutdown: (trigger: { trigger: "http"; client: string }) => void;
  /** Serves the loopback-only per-session `mcode` MCP route. */
  mcodeMcpServer?: McodeMcpServer;
  /** Optional opt-in packaged reliability controls. */
  reliabilityHarness?: ReliabilityHarnessAdapter;
  /** Content-free counts for active execution worker queues. */
  workerQueueDepth?: () => ExecutionMailboxDepth;
};

/** Refreshes mutable workspace authorization while preserving one connection's desktop identity. */
export function refreshBrowserAutomationHostAuthorization(
  current: BrowserAutomationHostConnectionAuthorization | null,
  stableDesktopInstanceId: string | null,
): BrowserAutomationHostConnectionAuthorization | null {
  if (!current) return null;
  return {
    ...current,
    desktopInstanceId: stableDesktopInstanceId ?? current.desktopInstanceId,
    allowedWorkspaceIds: [...current.allowedWorkspaceIds],
  };
}


interface WsMessageContext {
  readonly connection: { conn: string; client: string };
  readonly ws: WebSocket;
  readonly deps: WsServerDeps;
  readonly resolveCurrentBrowserAutomationAuthorization: () => BrowserAutomationHostConnectionAuthorization | null;
  readonly admission: RequestAdmission;
  pendingUpload: PendingUpload | null;
}

class RequestAdmission {
  private accepting = true;
  private pending = 0;
  private readonly drained = Latch.makeUnsafe(true);
  private readonly scope = Scope.makeUnsafe();

  constructor(private readonly runner: Pick<BoundaryRunner<never>, "run">) {}

  run(handler: () => Promise<void>): boolean {
    if (!this.accepting) return false;
    // Reserve before the runtime can yield or shutdown can start draining.
    this.pending += 1;
    this.drained.closeUnsafe();
    const task = Effect.tryPromise({ try: handler, catch: (error) => error }).pipe(
      Effect.catch((error) => Effect.sync(() => {
        logger.error("Admitted transport request failed", { error: describeError(error) });
      })),
      Effect.ensuring(Effect.sync(() => {
        this.pending -= 1;
        if (this.pending === 0) this.drained.openUnsafe();
      })),
    );
    void this.runner.run(Effect.forkIn(task, this.scope));
    return true;
  }

  stopAdmissionAndDrain(): Promise<void> {
    this.accepting = false;
    return this.runner.run(this.drained.await.pipe(
      Effect.andThen(Scope.close(this.scope, Exit.void)),
    ));
  }
}

class TransportCloseFailed extends Data.TaggedError("TransportCloseFailed")<{
  readonly cause: Error;
}> {}

function closeServer(server: NodeHTTP.Server | WebSocketServer) {
  return Effect.callback<void, TransportCloseFailed>((resume) => {
    server.close((error?: Error) => resume(error
      ? Effect.fail(new TransportCloseFailed({ cause: error }))
      : Effect.void));
  });
}

function acquireTransportResource<A extends object>(
  acquisition: Effect.Effect<A, unknown, Scope.Scope>,
  scope: Scope.Closeable,
): A {
  let resource: A | undefined;
  let failure: unknown;
  startBoundary(acquisition.pipe(
    Effect.tap((owned) => Effect.sync(() => { resource = owned; })),
    Effect.catch((cause) => Effect.sync(() => { failure = cause; })),
    Effect.provideService(Scope.Scope, scope),
  ));
  if (!resource) {
    startBoundary(Scope.close(scope, Exit.void));
    throw failure;
  }
  return resource;
}

/** Create and configure the HTTP + WebSocket server. */
export function createWsServer(deps: WsServerDeps): {
  httpServer: NodeHTTP.Server;
  wss: WebSocketServer;
  /** Refuses new routed requests and waits for admitted handlers and Terminal cleanup. */
  stopAdmissionAndDrain(): Promise<void>;
  /** Joins both server close handshakes at the final transport shutdown phase. */
  close(): Promise<void>;
} {
  const admission = new RequestAdmission(deps.effectRunner ?? { run: runBoundary });
  const terminalRelays = new Set<import("node:stream").Duplex>();
  let acceptingTerminalConnections = true;
  const connections = Scope.makeUnsafe();
  const servers = Scope.makeUnsafe("parallel");
  const relays = Scope.makeUnsafe();
  const closeErrors: Error[] = [];
  let wss: WebSocketServer;
  const releaseServer = (owned: NodeHTTP.Server | WebSocketServer) => closeServer(owned).pipe(
    Effect.catchTag("TransportCloseFailed", (error) => Effect.sync(() => { closeErrors.push(error.cause); })),
  );
  const httpServer = acquireTransportResource(Effect.acquireRelease(Effect.try({
    try: () => NodeHTTP.createServer((req: NodeHTTP.IncomingMessage, res: NodeHTTP.ServerResponse) => {
      const requestPath = new URL(req.url ?? "/", "http://localhost").pathname;
      if (handleSpecialHttpRequest(req, res, requestPath, deps, wss, admission)) return;
      if (handleHealthRequest(req, res, deps)) return;
      if (handleShutdownRequest(req, res, deps)) return;
      if (handleLaunchTelemetryRequest(req, res, deps.authToken)) return;
      if (handleAttachmentRequest(req, res, deps, admission)) return;
      if (requestPath.startsWith("/workspace-images/")) {
        admitHttpRequest(res, admission, async () => {
          if (!await handleWorkspaceImageRequest(req, res, deps)) sendHttpFailure(res, 404, "Not found");
        });
        return;
      }

      res.writeHead(404);
      res.end("Not found");
    }),
    catch: (cause) => cause,
  }), releaseServer), servers);

  wss = acquireTransportResource(Effect.acquireRelease(Effect.try({ try: () => new WebSocketServer({
    noServer: true,
    maxPayload: 45 * 1024 * 1024,
    perMessageDeflate: {
      zlibDeflateOptions: { level: 6 },
      // Only compress messages larger than 1 KB to avoid CPU overhead on
      // small streaming delta events during active agent turns
      threshold: 1024,
      // Context takeover disabled server-side so the threshold check is
      // actually applied by the ws library (threshold is a no-op when
      // context takeover is enabled).
      clientNoContextTakeover: false,
      serverNoContextTakeover: true,
    },
  }), catch: (cause) => cause }), releaseServer), servers);

  httpServer.on("upgrade", async (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.searchParams.get("terminalData") !== "1") {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
      return;
    }
    if (!acceptingTerminalConnections) {
      socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      return;
    }
    const channel = (await deps.terminalService.capabilities()).dataChannel;
    if (!channel || !validateInstanceAttachment(req, deps).ok || !matchesAuthToken(extractToken(req), deps.authToken)) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return;
    }
    terminalRelays.add(socket);
    socket.on("close", () => terminalRelays.delete(socket));
    // Relay raw bytes so the worker owns framing, authentication and flow
    // control even when only the main HTTPS endpoint is publicly reachable.
    const relay = Scope.forkUnsafe(relays);
    const upstream = acquireTransportResource(Effect.acquireRelease(Effect.try({ try: () => NodeHTTP.request({
      hostname: "127.0.0.1", port: channel.port, path: req.url,
      headers: req.headers,
    }), catch: (cause) => cause }), (owned) => Effect.sync(() => owned.destroy())), relay);
    socket.once("close", () => { startBoundary(Scope.close(relay, Exit.void)); });
    upstream.on("upgrade", (response, target, upstreamHead) => {
      if (socket.destroyed) { target.destroy(); return; }
      socket.write("HTTP/1.1 101 Switching Protocols\r\n");
      for (let index = 0; index < response.rawHeaders.length; index += 2) {
        socket.write(`${response.rawHeaders[index]}: ${response.rawHeaders[index + 1]}\r\n`);
      }
      socket.write("\r\n");
      if (upstreamHead.length) socket.write(upstreamHead);
      if (head.length) target.write(head);
      socket.pipe(target).pipe(socket);
      socket.on("error", () => target.destroy());
      target.on("error", () => socket.destroy());
      socket.on("close", () => target.destroy());
      target.on("close", () => socket.destroy());
    });
    upstream.on("response", () => socket.destroy());
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
    socket.on("close", () => upstream.destroy());
    upstream.end();
  });

  // A WebSocket upgrade failure must not become an unhandled server error.
  wss.on("error", (err) => {
    logger.error("WebSocketServer error", {
      error: (err as NodeJS.ErrnoException).message,
      code: (err as NodeJS.ErrnoException).code,
      stack: (err as Error).stack,
    });
  });

  wss.once("close", () => { void runBoundary(Scope.close(connections, Exit.void)); });

  wss.on("connection", (ws: WebSocket, req: NodeHTTP.IncomingMessage) => {
    const instanceCheck = validateInstanceAttachment(req, deps);
    if (!instanceCheck.ok) {
      logger.warn("WebSocket connection rejected: wrong dev instance", {
        code: instanceCheck.code,
        expectedWorktree: instanceCheck.expectedWorktree,
        presentedWorktree: instanceCheck.presentedWorktree,
      });
      ws.send(JSON.stringify({
        type: "refusal",
        error: {
          code: instanceCheck.code,
          expectedWorktree: instanceCheck.expectedWorktree,
          presentedWorktree: instanceCheck.presentedWorktree,
        },
      }));
      ws.close(4001, instanceCheck.code);
      return;
    }

    const token = extractToken(req);
    if (!matchesAuthToken(token, deps.authToken)) {
      logger.warn("WebSocket connection rejected: invalid token");
      ws.close(4001, "Unauthorized");
      return;
    }

    logger.info("WebSocket client connected");
    const conn = NodeCrypto.randomUUID().slice(0, 8);
    const client = requestClient(req);
    diag.emit("ws.connection", {}, () => ({ step: "opened", conn, client }));
    const scope = Scope.forkUnsafe(connections);
    let browserAutomationDesktopInstanceId: string | null = null;

    const resolveCurrentBrowserAutomationAuthorization = (): ReturnType<WsServerDeps["resolveBrowserAutomationHostAuthorization"]> => {
      try {
        const current = deps.resolveBrowserAutomationHostAuthorization(req);
        if (!current) return null;
        browserAutomationDesktopInstanceId ??= current.desktopInstanceId;
        return refreshBrowserAutomationHostAuthorization(current, browserAutomationDesktopInstanceId);
      } catch (error) {
        logger.warn("Browser automation host authorization could not be derived", {
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      }
    };

    const messageContext: WsMessageContext = {
      connection: { conn, client },
      ws,
      deps,
      resolveCurrentBrowserAutomationAuthorization,
      admission,
      pendingUpload: null,
    };

    const onMessage = (data: Buffer | string, isBinary: boolean) => handleWsMessage(data, isBinary, messageContext);

    const onClose = (code: number) => {
      diag.emit("ws.connection", {}, () => ({ step: "closed", conn, code }));
      logger.info("WebSocket client disconnected");
      void runBoundary(Scope.close(scope, Exit.void));
    };

    const onError = (err: Error) => {
      logger.error("WebSocket error", { error: err.message });
      void runBoundary(Scope.close(scope, Exit.void));
    };

    void runBoundary(Effect.acquireRelease(
      Effect.sync(() => {
        addClient(ws, conn);
        ws.on("message", onMessage);
        ws.on("close", onClose);
        ws.on("error", onError);
      }),
      () => Effect.sync(() => {
        ws.removeListener("message", onMessage);
        ws.removeListener("close", onClose);
        ws.removeListener("error", onError);
        deps.browserAutomationBroker?.disconnect(ws);
        deps.desktopHtmlPreviewRenderer?.disconnect(ws);
        deps.terminalService.disconnectClient(ws);
        removeClient(ws);
      }),
    ).pipe(Effect.provideService(Scope.Scope, scope)));
  });

  return {
    httpServer,
    wss,
    stopAdmissionAndDrain: async () => {
      acceptingTerminalConnections = false;
      await admission.stopAdmissionAndDrain();
      for (const socket of terminalRelays) socket.destroy();
      await runBoundary(Scope.close(relays, Exit.void));
    },
    close: async () => {
      // The application runtime is disposed before this phase; these effects need no services.
      await runBoundary(Scope.close(servers, Exit.void));
      if (closeErrors.length > 0) throw closeErrors[0];
    },
  };
}

/** Routes authenticated HTTP endpoints that require an asynchronous handler. */
function handleSpecialHttpRequest(
  req: NodeHTTP.IncomingMessage,
  res: NodeHTTP.ServerResponse,
  requestPath: string,
  deps: WsServerDeps,
  wss: WebSocketServer,
  admission: RequestAdmission,
): boolean {
  if (requestPath === "/__mcode/reliability" && deps.reliabilityHarness?.enabled) {
    const harness = deps.reliabilityHarness;
    admitHttpRequest(res, admission, () => handleReliabilityRequest(req, res, harness, wss));
    return true;
  }
  if (requestPath === EXTERNAL_THREAD_CONTROL_MCP_PATH && deps.externalThreadControlMcpRuntime) {
    const runtime = deps.externalThreadControlMcpRuntime;
    admitHttpRequest(res, admission, () => handleThreadControlMcpRequest(req, res, runtime));
    return true;
  }
  if (requestPath === MCODE_MCP_PATH && deps.mcodeMcpServer) {
    const server = deps.mcodeMcpServer;
    admitHttpRequest(res, admission, () => handleMcodeMcpRequest(req, res, server));
    return true;
  }
  return false;
}

function admitHttpRequest(res: NodeHTTP.ServerResponse, admission: RequestAdmission, handler: () => Promise<void>): void {
  if (admission.run(handler)) return;
  sendHttpFailure(res, 503, "Server is shutting down");
}

function sendHttpFailure(res: NodeHTTP.ServerResponse, status: number, body: string, headers?: NodeHTTP.OutgoingHttpHeaders): void {
  if (res.destroyed || res.writableEnded) return;
  try {
    if (!res.headersSent) res.writeHead(status, headers);
    res.end(body);
  } catch (error) {
    logger.warn("HTTP failure response send failed", { error: describeError(error) });
    res.destroy();
  }
}

/** Starts a reliability control request and returns its existing failure response. */
async function handleReliabilityRequest(
  req: NodeHTTP.IncomingMessage,
  res: NodeHTTP.ServerResponse,
  reliabilityHarness: NonNullable<WsServerDeps["reliabilityHarness"]>,
  wss: WebSocketServer,
): Promise<void> {
  try {
    await reliabilityHarness.handleRequest(req, res, wss.clients);
  } catch (error) {
    logger.error("Reliability harness request failed", { error: describeError(error) });
    sendHttpFailure(res, 500, "Reliability harness failure");
  }
}

/** Starts an external thread-control MCP request and returns its failure response when required. */
async function handleThreadControlMcpRequest(
  req: NodeHTTP.IncomingMessage,
  res: NodeHTTP.ServerResponse,
  runtime: NonNullable<WsServerDeps["externalThreadControlMcpRuntime"]>,
): Promise<void> {
  try {
    await runtime.handleRequest(req, res);
  } catch (error) {
    logger.error("External thread-control MCP request failed", { error: describeError(error) });
    sendHttpFailure(res, 500, "");
  }
}

/** Starts a per-session `mcode` MCP request and returns its JSON-RPC failure response when required. */
async function handleMcodeMcpRequest(
  req: NodeHTTP.IncomingMessage,
  res: NodeHTTP.ServerResponse,
  server: McodeMcpServer,
): Promise<void> {
  try {
    await server.handle(req, res);
  } catch (error) {
    logger.error("Mcode MCP request failed", { error: describeError(error) });
    sendHttpFailure(res, 500, JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "Internal error" } }),
      { "Content-Type": "application/json", "Cache-Control": "no-store" });
  }
}

/** Serves the server health endpoint. */
function handleHealthRequest(req: NodeHTTP.IncomingMessage, res: NodeHTTP.ServerResponse, deps: WsServerDeps): boolean {
  if (req.method !== "GET" || !req.url?.startsWith("/health")) return false;
  const body = createHealthBody(deps);
  const headers = createHealthHeaders(deps);
  res.writeHead(200, headers);
  res.end(JSON.stringify(body));
  return true;
}

/** Creates the health response body for the current server state. */
function createHealthBody(deps: WsServerDeps): Record<string, unknown> {
  const body: Record<string, unknown> = {
    status: "ok",
    activeAgents: deps.agentWorkload.count(),
  };
  if (deps.browserAutomationBroker) {
    body.browserAutomation = {
      ...deps.browserAutomationBroker.status(),
      reliability: deps.browserAutomationBroker.reliabilityStatus(),
      nightlyEvidence: deps.browserAutomationBroker.nightlyEvidenceStatus(),
    };
  }
  if (deps.workerQueueDepth) body.workerQueue = deps.workerQueueDepth();
  if (!deps.singleInstance) body.authToken = deps.authToken;
  return body;
}

/** Creates the health response headers for the current server mode. */
function createHealthHeaders(deps: WsServerDeps): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (!deps.singleInstance) headers["Set-Cookie"] = buildAuthCookie(deps.authToken);
  return headers;
}

/** Serves the authenticated shutdown endpoint. */
function handleShutdownRequest(req: NodeHTTP.IncomingMessage, res: NodeHTTP.ServerResponse, deps: WsServerDeps): boolean {
  if (req.method !== "POST" || req.url !== "/shutdown") return false;
  if (!matchesAuthToken(extractToken(req), deps.authToken)) {
    res.writeHead(401);
    res.end("Unauthorized");
    return true;
  }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ status: "shutting_down" }), () => deps.shutdown({ trigger: "http", client: requestClient(req) }));
  return true;
}

/** Serves an authenticated attachment request after path validation. */
function handleAttachmentRequest(req: NodeHTTP.IncomingMessage, res: NodeHTTP.ServerResponse, deps: WsServerDeps, admission: RequestAdmission): boolean {
  if (req.method !== "GET" || !req.url?.startsWith("/attachments/")) return false;
  if (!matchesAuthToken(extractToken(req), deps.authToken)) {
    res.writeHead(401);
    res.end("Unauthorized");
    return true;
  }
  const attachment = parseAttachmentRequest(req, res);
  if (!attachment) return true;
  admitHttpRequest(res, admission, () => serveAttachment(attachment.threadId, attachment.filename, res));
  return true;
}

/** Parses and validates attachment path segments. */
function parseAttachmentRequest(req: NodeHTTP.IncomingMessage, res: NodeHTTP.ServerResponse): { threadId: string; filename: string } | null {
  const segments = new URL(req.url ?? "/", "http://localhost").pathname.split("/").filter(Boolean);
  if (segments.length !== 3 || segments[0] !== "attachments") {
    res.writeHead(404);
    res.end("Not found");
    return null;
  }
  const [_, threadId, filename] = segments;
  if (!ATTACHMENT_THREAD_SEGMENT.test(threadId!) || !ATTACHMENT_FILE_SEGMENT.test(filename!)) {
    res.writeHead(400);
    res.end("Invalid path");
    return null;
  }
  return { threadId: threadId!, filename: filename! };
}

/**
 * Starts streaming one validated attachment file to the HTTP response.
 *
 * Only the existence check is awaited. The download itself is driven by stream events, so a
 * slow or stalled client never holds the admitted request, and with it shutdown drain.
 */
async function serveAttachment(threadId: string, filename: string, res: NodeHTTP.ServerResponse): Promise<void> {
  const filePath = NodePath.join(getMcodeDir(), "attachments", threadId, filename);
  try {
    await NodeFSPromises.access(filePath);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      handleAttachmentStreamError(res);
      return;
    }
    sendHttpFailure(res, 404, "Not found");
    return;
  }
  // A client that left during the check has already emitted its close event, so no listener
  // registered now would ever fire.
  if (res.destroyed) return;
  const ext = filename.split(".").pop() ?? "";
  const stream = NodeFS.createReadStream(filePath);
  stream.on("error", () => handleAttachmentStreamError(res));
  res.once("close", () => stream.destroy());
  res.writeHead(200, {
    "Content-Type": ATTACHMENT_EXT_MIME[ext] ?? "application/octet-stream",
    "Cache-Control": "public, max-age=31536000, immutable",
    "Content-Security-Policy": "default-src 'none'",
  });
  stream.pipe(res);
}

/** Sends the attachment read failure response unless streaming already began. */
function handleAttachmentStreamError(res: NodeHTTP.ServerResponse): void {
  if (!res.headersSent) res.writeHead(404);
  res.end();
}

/** Formats unknown thrown values for log metadata. */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Routes one WebSocket frame to terminal upload handling or JSON-RPC. */
function handleWsMessage(data: Buffer | string, isBinary: boolean, context: WsMessageContext): void {
  const admitted = context.admission.run(async () => {
    if (isBinary) {
      await handleBinaryWsMessage(Buffer.isBuffer(data) ? data : Buffer.from(data), context);
      return;
    }
    await handleTextWsMessage(typeof data === "string" ? data : data.toString("utf-8"), context);
  });
  if (admitted) return;
  rejectWsMessage(data, isBinary, context);
}

function rejectWsMessage(data: Buffer | string, isBinary: boolean, context: WsMessageContext): void {
  if (isBinary) {
    const pending = context.pendingUpload;
    context.pendingUpload = null;
    if (pending) sendShutdownResponse(context.ws, pending.header.id, pending.launchRpc);
    else context.ws.close(1012, "Server is shutting down");
    return;
  }
  const raw = typeof data === "string" ? data : data.toString("utf-8");
  const header = parseBinaryUploadHeader(raw);
  const launchRpc = launchRpcFor(header?.method ?? parseRequestMethod(raw), Date.now());
  sendShutdownResponse(context.ws, header?.id ?? parseWsRequestId(raw), launchRpc);
}

function parseWsRequestId(raw: string): string {
  try {
    const request = WebSocketRequestSchema().safeParse(JSON.parse(raw));
    return request.success ? request.data.id : "unknown";
  } catch {
    return "unknown";
  }
}

function sendShutdownResponse(ws: WebSocket, id: string | number | null, launchRpc?: LaunchRpc): void {
  sendWsJson(ws, { id, error: { code: "SERVER_SHUTTING_DOWN", message: "Server is shutting down" } }, undefined, launchRpc);
}

/** Routes a binary terminal frame or a binary file-upload frame. */
async function handleBinaryWsMessage(bytes: Buffer, context: WsMessageContext): Promise<void> {
  const pending = context.pendingUpload;
  context.pendingUpload = null;
  if (!pending) {
    logger.warn("Received binary frame with no pending upload header");
    return;
  }
  sendWsJson(context.ws, await fileUploadResponse(pending.header, bytes, context.deps), undefined, pending.launchRpc);
}

/** Hands one frame of a comment attachment to the pull request mutation service, which validates and stages it. */
async function stagedAttachmentResponse(
  header: BinaryUploadHeader,
  bytes: Buffer,
  deps: WsServerDeps,
): Promise<WebSocketResponse> {
  const meta = WS_METHODS()["pullRequest.stageAttachment"].params.safeParse(header.meta);
  if (!meta.success) {
    return { id: header.id, error: { code: "INVALID_UPLOAD", message: "The attachment upload header is invalid." } };
  }
  try {
    return { id: header.id, result: await deps.pullRequestMutationService.stageAttachment(meta.data, bytes) };
  } catch (error) {
    logger.error("Attachment staging failed", { error: describeError(error) });
    return { id: header.id, error: { code: "UPLOAD_FAILED", message: "The attachment could not be saved." } };
  }
}

/** Saves a clipboard file-upload frame after its text header and returns the response for its client. */
async function fileUploadResponse(
  header: BinaryUploadHeader,
  bytes: Buffer,
  deps: WsServerDeps,
): Promise<WebSocketResponse> {
  if (header.method === "pullRequest.stageAttachment") return stagedAttachmentResponse(header, bytes, deps);
  if (header.method !== "clipboard.saveFile") {
    logger.warn("Unsupported binary upload method", { method: header.method });
    return {
      id: header.id,
      error: { code: "UNSUPPORTED_METHOD", message: `Binary upload not supported for method: ${header.method}` },
    };
  }
  const metadata = readUploadMetadata(header);
  if (!metadata) {
    logger.warn("Binary upload header missing required meta fields");
    return {
      id: header.id,
      error: { code: "INVALID_UPLOAD", message: "meta.mimeType and meta.fileName are required strings" },
    };
  }
  try {
    return { id: header.id, result: await handleBinaryUpload(metadata, bytes) };
  } catch (error) {
    const message = describeError(error);
    logger.error("Binary upload failed", { error: message });
    return { id: header.id, error: { code: "UPLOAD_FAILED", message } };
  }
}

/** Reads the required file-upload metadata from an upload header. */
function readUploadMetadata(header: BinaryUploadHeader): { mimeType: string; fileName: string } | null {
  const { mimeType, fileName } = header.meta;
  if (typeof mimeType !== "string" || !mimeType || typeof fileName !== "string" || !fileName) return null;
  return { mimeType, fileName };
}

/** An upload header waiting for its binary frame. Its request is timed from the header's arrival. */
type PendingUpload = { header: BinaryUploadHeader; launchRpc?: LaunchRpc };

/**
 * Opens the launch-window RPC for a request, which must be answered through `sendWsJson` or it is reported unanswered.
 * Unregistered methods fold into `unknown` so clients cannot grow the window's label set.
 */
function launchRpcFor(method: string | null, startAt: number): LaunchRpc | undefined {
  return launchTelemetry.openRpc(method !== null && Object.hasOwn(WS_METHODS(), method) ? method : "unknown", startAt);
}

/** Sends JSON only while the WebSocket remains open. Returns whether delivery was accepted for sending. */
function sendWsJson(
  ws: WebSocket,
  value: unknown,
  onSendComplete?: (error?: Error) => void,
  launchRpc?: LaunchRpc,
): boolean {
  if (ws.readyState !== WebSocket.OPEN) return false;
  try {
    const payload = JSON.stringify(value);
    if (launchRpc) launchTelemetry.answerRpc(launchRpc, Buffer.byteLength(payload));
    if (onSendComplete) ws.send(payload, onSendComplete);
    else ws.send(payload);
    return true;
  } catch (error) {
    logger.warn("WebSocket response send failed", { error: describeError(error) });
    return false;
  }
}

/** Routes a text upload header or a regular JSON-RPC message. */
async function handleTextWsMessage(raw: string, context: WsMessageContext): Promise<void> {
  const header = parseBinaryUploadHeader(raw);
  if (header) {
    replacePendingUploadHeader(header, context);
    return;
  }
  await routeWsMessage(raw, context);
}

/** Parses a text frame as a binary-upload header. */
function parseBinaryUploadHeader(raw: string): BinaryUploadHeader | null {
  try {
    const headerResult = BinaryUploadHeaderSchema().safeParse(JSON.parse(raw));
    return headerResult.success ? headerResult.data : null;
  } catch {
    return null;
  }
}

/** Replaces a pending upload header and reports the abandoned upload. */
function replacePendingUploadHeader(header: BinaryUploadHeader, context: WsMessageContext): void {
  const previous = context.pendingUpload;
  if (previous) {
    logger.warn("Binary upload header overwritten; previous upload abandoned", { staleId: previous.header.id });
    sendWsJson(context.ws, {
      id: previous.header.id,
      error: { code: "UPLOAD_ABANDONED", message: "Upload header was overwritten by a subsequent upload" },
    }, undefined, previous.launchRpc);
  }
  context.pendingUpload = { header, launchRpc: launchRpcFor(header.method, Date.now()) };
}

/** Routes a regular JSON-RPC frame and returns its response to the same client. */
async function routeWsMessage(raw: string, context: WsMessageContext): Promise<void> {
  const method = parseRequestMethod(raw);
  const launchRpc = launchRpcFor(method, Date.now());
  const terminalCreateMethod = method && isTerminalCreateMethod(method) ? method : null;
  const response = await routeMessage(raw, context.deps, {
    client: context.ws,
    connection: context.connection,
    browserAutomationAuthorization: context.resolveCurrentBrowserAutomationAuthorization(),
  });
  await sendWsResponse(terminalCreateMethod, response, context, launchRpc);
}

/** Reads a request's method name, or null when the frame is not a valid request. */
function parseRequestMethod(raw: string): string | null {
  try {
    const parsed = WebSocketRequestSchema().safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data.method : null;
  } catch {
    return null;
  }
}

type TerminalCreateMethod = DisconnectedTerminalCreate["method"];

function isTerminalCreateMethod(method: string): method is TerminalCreateMethod {
  return method === "terminal.create";
}

/** Delivers an RPC response and reclaims a Terminal create only when response delivery fails. */
async function sendWsResponse(
  method: TerminalCreateMethod | null,
  response: WebSocketResponse,
  context: WsMessageContext,
  launchRpc?: LaunchRpc,
): Promise<void> {
  if (!method) {
    sendWsJson(context.ws, response, undefined, launchRpc);
    return;
  }
  const create = disconnectedTerminalCreateFromResponse(method, response);
  if (!create) {
    sendWsJson(context.ws, response, undefined, launchRpc);
    return;
  }
  const delivered = await new Promise<boolean>((resolve) => {
    const accepted = sendWsJson(context.ws, response, (error) => resolve(!error), launchRpc);
    if (!accepted) resolve(false);
  });
  if (!delivered) await cleanupDisconnectedTerminalCreate(create, context);
}

/** Closes a Terminal resource that was created for a response the client did not receive. */
async function cleanupDisconnectedTerminalCreate(
  create: DisconnectedTerminalCreate,
  context: WsMessageContext,
): Promise<void> {
  try {
    await context.deps.terminalService.cleanupDisconnectedCreate(create, context.ws);
  } catch (error) {
    logger.error("Failed to clean up a Terminal created after WebSocket disconnect", {
      error: describeError(error),
      method: create.method,
    });
  }
}

function disconnectedTerminalCreateFromResponse(
  method: TerminalCreateMethod,
  response: WebSocketResponse,
): DisconnectedTerminalCreate | null {
  if (response.error || response.result === undefined) return null;
  const parsed = WS_METHODS()[method].result.safeParse(response.result);
  const ptyId = parsed.success ? readStringField(parsed.data, "ptyId") : null;
  return ptyId ? { method, ptyId } : null;
}

function readStringField(value: unknown, field: "ptyId" | "sessionId"): string | null {
  if (!value || typeof value !== "object" || !Object.hasOwn(value, field)) return null;
  const candidate = Reflect.get(value, field);
  return typeof candidate === "string" ? candidate : null;
}
