/**
 * Push event broadcasting.
 * Sends push events to all connected WebSocket clients.
 */

import type { WebSocket } from "ws";
import { WS_CHANNELS, type ReplayChannels, type WsChannelName } from "@mcode/contracts/ws/channels";
import { encodeTerminalDataFrame } from "@mcode/contracts/ws/terminal-legacy-binary";
import { logger } from "@mcode/shared";
import { diag } from "@mcode/shared/diagnostics";
import { getTransportPayloadValidator } from "./payload-validation.js";

/** Maximum unsent push bytes for one connected client, excluding RPC response bytes. */
export const MAX_QUEUED_PUSH_BYTES = 16 * 1_024 * 1_024;

const clients = new Set<WebSocket>();
let replayChannels: ReturnType<typeof ReplayChannels> | undefined;

/** Installs replay push validation for the lifetime of the development runtime. */
export function registerReplayChannels(channels: ReturnType<typeof ReplayChannels>): () => void {
  replayChannels = channels;
  return () => { if (replayChannels === channels) replayChannels = undefined; };
}

function channelSchema(channel: WsChannelName) {
  return channel === "replay.status" ? replayChannels?.[channel] : WS_CHANNELS[channel];
}

const connectionIds = new WeakMap<WebSocket, string>();
const queuedPushBytes = new Map<WebSocket, number>();
const threadSubscriptions = new Map<WebSocket, Set<string>>();
const SUBSCRIPTION_SCOPED_CHANNELS = new Set<WsChannelName>([
  "subagents.changed",
  "agent.canonical",
  "turn.fileEffectsUpdated",
  "turn.fileEvidence",
  "turn.diffChanged",
  "turn.savingStatus",
]);

let _sessionCount = 0;
const sessionChangeListeners: ((count: number) => void)[] = [];

/**
 * Get the net cumulative session count.
 *
 * Each `addClient` call increments this value; each `removeClient` call
 * decrements it. This tracks session lifecycle (total connects minus
 * total disconnects) and is distinct from `clientCount()`, which returns
 * `clients.size` - the number of sockets currently open.
 */
export function sessionCount(): number {
  return _sessionCount;
}

/**
 * Register a callback invoked whenever the session count changes.
 * Returns an unsubscribe function that removes the callback.
 */
export function onSessionChange(cb: (count: number) => void): () => void {
  sessionChangeListeners.push(cb);
  return () => {
    const idx = sessionChangeListeners.indexOf(cb);
    if (idx >= 0) sessionChangeListeners.splice(idx, 1);
  };
}

/** Register a WebSocket client for push event delivery. */
export function addClient(ws: WebSocket, conn?: string): void {
  if (conn) connectionIds.set(ws, conn);
  clients.add(ws);
  queuedPushBytes.set(ws, 0);
  threadSubscriptions.set(ws, new Set());
  _sessionCount++;
  for (let i = 0; i < sessionChangeListeners.length; i++) sessionChangeListeners[i](_sessionCount);
}

/** Remove a disconnected WebSocket client. No-op if already removed. */
export function removeClient(ws: WebSocket): void {
  if (!clients.delete(ws)) return;
  connectionIds.delete(ws);
  queuedPushBytes.delete(ws);
  threadSubscriptions.delete(ws);
  _sessionCount--;
  for (let i = 0; i < sessionChangeListeners.length; i++) sessionChangeListeners[i](_sessionCount);
}

/** Subscribe a connected client to push events for one thread. */
export function subscribeClientToThread(ws: WebSocket, threadId: string): void {
  if (!clients.has(ws)) return;
  const subscriptions = threadSubscriptions.get(ws) ?? new Set<string>();
  subscriptions.add(threadId);
  threadSubscriptions.set(ws, subscriptions);
}

/** Remove a connected client's push subscription for one thread. */
export function unsubscribeClientFromThread(ws: WebSocket, threadId: string): void {
  threadSubscriptions.get(ws)?.delete(threadId);
}

/** Atomically replace a connected client's complete desired subscription set. */
export function setClientThreadSubscriptions(
  ws: WebSocket,
  threadIds: readonly string[],
): void {
  if (!clients.has(ws)) return;
  threadSubscriptions.set(ws, new Set(threadIds));
}

/** Get the current number of connected clients. */
export function clientCount(): number {
  return clients.size;
}

/** Return only connected clients' explicitly requested targets for bounded owner-stream alias delivery. */
export function subscribedThreadIds(): ReadonlySet<string> {
  return new Set([...threadSubscriptions.values()].flatMap((subscriptions) => [...subscriptions]));
}

/**
 * Returns the maximum ws.bufferedAmount across all currently-open clients.
 * Used by the socket coordinator to drive server-side flow control.
 */
export function maxBufferedAmount(): number {
  let max = 0;
  for (const ws of clients) {
    if (ws.readyState === ws.OPEN) {
      if (ws.bufferedAmount > max) max = ws.bufferedAmount;
    }
  }
  return max;
}

function payloadThreadId(data: unknown): string | undefined {
  if (!data || typeof data !== "object") return undefined;
  const threadId = (data as { threadId?: unknown }).threadId;
  return typeof threadId === "string" && threadId.length > 0 ? threadId : undefined;
}

/**
 * Broadcast a push event to all connected WebSocket clients.
 * Validates the data against the channel's Zod schema before sending.
 */
export function broadcast(
  channel: WsChannelName,
  data: unknown,
): unknown {
  const schema = channelSchema(channel);
  if (!schema) {
    logger.warn("Unknown push channel", { channel });
    return undefined;
  }

  const threadId = payloadThreadId(data);
  const validation = getTransportPayloadValidator().validatePush(channel, data, schema);
  if (!validation.ok) return undefined;
  const payload = JSON.stringify({
    type: "push" as const,
    channel,
    data: validation.data,
  });
  const approval = channel === "approval.requested" || channel === "approval.resolved";
  const conns: string[] | undefined = approval ? [] : undefined;
  sendBroadcastPayload(channel, threadId, payload, conns);
  if (conns) recordApprovalPush(channel, threadId, data, conns);
  return validation.data;
}

function recordApprovalPush(channel: WsChannelName, threadId: string | undefined, data: unknown, conns: string[]): void {
  if (!threadId || !data || typeof data !== "object" || !("requestId" in data) || typeof data.requestId !== "string") return;
  const request = data.requestId;
  diag.emit("approval.push", { th: threadId }, () => ({
    request,
    kind: channel === "approval.requested" ? "requested" : "resolved",
    conns,
  }));
}

function sendBroadcastPayload(channel: WsChannelName, threadId: string | undefined, payload: string, conns?: string[]): void {
  const requiresThreadSubscription = SUBSCRIPTION_SCOPED_CHANNELS.has(channel);
  const payloadBytes = Buffer.byteLength(payload, "utf8");
  for (const ws of clients) {
    if (ws.readyState !== ws.OPEN) continue;
    if (requiresThreadSubscription && threadId && !threadSubscriptions.get(ws)?.has(threadId)) continue;
    if (sendPush(ws, channel, payload, payloadBytes) && conns) {
      const conn = connectionIds.get(ws);
      if (conn) conns.push(conn);
    }
  }
}

/** Count only push writes, so a large RPC response cannot evict its own client. */
function canSendPayload(ws: WebSocket, channel: WsChannelName | "terminal.data", payloadBytes: number): boolean {
  const queuedBytes = queuedPushBytes.get(ws) ?? 0;
  if (queuedBytes + payloadBytes <= MAX_QUEUED_PUSH_BYTES) return true;
  logger.warn("Terminating slow WebSocket client for push recovery", {
    channel,
    queuedPushBytes: queuedBytes,
    bufferedAmount: ws.bufferedAmount,
    payloadBytes,
  });
  try {
    ws.terminate();
  } catch (error) {
    logger.warn("Failed to terminate slow WebSocket client", {
      channel,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  removeClient(ws);
  return false;
}

function sendPush(
  ws: WebSocket,
  channel: WsChannelName | "terminal.data",
  payload: string | Uint8Array,
  payloadBytes: number,
): boolean {
  if (!canSendPayload(ws, channel, payloadBytes)) return false;
  queuedPushBytes.set(ws, (queuedPushBytes.get(ws) ?? 0) + payloadBytes);
  const complete = (error?: Error) => {
    const queued = queuedPushBytes.get(ws);
    if (queued !== undefined) queuedPushBytes.set(ws, Math.max(0, queued - payloadBytes));
    if (error) logger.warn("Push delivery failed", { channel, error: error.message });
  };
  try {
    if (typeof payload === "string") ws.send(payload, complete);
    else ws.send(payload, { binary: true }, complete);
    return true;
  } catch (error) {
    complete();
    logger.warn("Push send failed", {
      channel,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/** Sends one validated push event to exactly one connected WebSocket client. */
export function sendToClient(
  ws: WebSocket,
  channel: WsChannelName,
  data: unknown,
): boolean {
  if (!clients.has(ws) || ws.readyState !== ws.OPEN) return false;
  const schema = channelSchema(channel);
  if (!schema) return false;
  const validation = getTransportPayloadValidator().validatePush(channel, data, schema);
  if (!validation.ok) return false;
  const payload = JSON.stringify({ type: "push" as const, channel, data: validation.data });
  return sendPush(ws, channel, payload, Buffer.byteLength(payload, "utf8"));
}

/**
 * Broadcast a PTY data chunk as a binary WebSocket frame.
 *
 * Uses the terminal-binary envelope so clients can decode ptyId + seq without
 * a preceding text header. Non-PTY channels continue to use JSON `broadcast`.
 */
export function broadcastTerminalData(
  ptyId: string,
  seq: number,
  payload: Uint8Array,
): void {
  const frame = encodeTerminalDataFrame(ptyId, seq, payload);
  for (const ws of clients) {
    if (ws.readyState === ws.OPEN) {
      sendPush(ws, "terminal.data", frame, frame.byteLength);
    }
  }
}

/**
 * Reset module-level state to a clean baseline.
 *
 * FOR TESTING ONLY. Do not call this in production code.
 * Resets `_sessionCount` to 0, clears `sessionChangeListeners`, and
 * empties the `clients` set so each test starts from a known state.
 */
export function _resetForTest(): void {
  _sessionCount = 0;
  sessionChangeListeners.length = 0;
  clients.clear();
  queuedPushBytes.clear();
  threadSubscriptions.clear();
}
