type Listener = (data: unknown) => void;

/**
 * Minimal event emitter for push channel subscriptions.
 * Components subscribe via `on()` and receive server-pushed payloads.
 */
export class PushEmitter {
  private listeners = new Map<string, Set<Listener>>();

  /** Subscribe to a push channel. Returns an unsubscribe function. */
  on(channel: string, fn: Listener): () => void {
    let set = this.listeners.get(channel);
    if (!set) {
      set = new Set();
      this.listeners.set(channel, set);
    }
    set.add(fn);
    return () => {
      set!.delete(fn);
      if (set!.size === 0) this.listeners.delete(channel);
    };
  }

  /** Emit a payload to all listeners on a channel. */
  emit(channel: string, data: unknown): void {
    if (channel === "terminal.data") {
      data = decodeTerminalData(data);
      if (data === null) return;
    }
    const set = this.listeners.get(channel);
    if (set) {
      for (const fn of set) {
        try {
          fn(data);
        } catch (err) {
          console.error(`[PushEmitter] Error in listener for "${channel}":`, err);
        }
      }
    }
  }

  /** Return the set of channels that have at least one listener. */
  channels(): string[] {
    return [...this.listeners.keys()];
  }
}

/** Push subscriptions shared by the transport facade and plain store projections. */
export const pushEmitter = new PushEmitter();

/** Encoder reused across all legacy JSON terminal.data frames. */
const _legacyEncoder = new TextEncoder();

/** Maximum PTY payload size accepted by the client (4 MB). */
const MAX_PTY_PAYLOAD_BYTES = 4 * 1024 * 1024;

type PtyDataDetail = { ptyId: string; payload: Uint8Array; seq: number };

/**
 * Estimates decoded byte length from a base64 string without allocating.
 */
function approxBase64DecodedBytes(encoded: string): number {
  const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
  return Math.floor((encoded.length * 3) / 4) - padding;
}

function logOversizedPtyPayload(ptyId: string, byteLength: number, approximate = false): void {
  const measured = approximate ? `~${byteLength}` : byteLength;
  console.warn(
    `[ws-events] dropped oversized terminal.data payload (${measured} bytes) for PTY ${ptyId}`,
  );
}

function decodeBase64Payload(encoded: string): Uint8Array | null {
  try {
    const binary = atob(encoded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    console.warn("[ws-events] dropped terminal.data frame: invalid base64 payload");
    return null;
  }
}

function acceptPtyPayload(
  ptyId: string,
  payload: Uint8Array,
  approximate = false,
): Uint8Array | null {
  if (payload.byteLength <= MAX_PTY_PAYLOAD_BYTES) return payload;
  logOversizedPtyPayload(ptyId, payload.byteLength, approximate);
  return null;
}

function decodeBase64PtyPayload(ptyId: string, payload: string): Uint8Array | null {
  const approximateBytes = approxBase64DecodedBytes(payload);
  if (approximateBytes > MAX_PTY_PAYLOAD_BYTES) {
    logOversizedPtyPayload(ptyId, approximateBytes, true);
    return null;
  }
  const decoded = decodeBase64Payload(payload);
  return decoded ? acceptPtyPayload(ptyId, decoded) : null;
}

function decodeArrayPtyPayload(ptyId: string, payload: number[]): Uint8Array | null {
  if (payload.length > MAX_PTY_PAYLOAD_BYTES) {
    logOversizedPtyPayload(ptyId, payload.length);
    return null;
  }
  return new Uint8Array(payload);
}

function decodeIndexedPtyPayload(
  ptyId: string,
  payload: Record<string, number>,
): Uint8Array | null {
  return decodeArrayPtyPayload(ptyId, Object.values(payload));
}

function decodePtyPayload(data: Record<string, unknown>, ptyId: string): Uint8Array | null {
  const payload = data["payload"];
  if (payload instanceof Uint8Array) return acceptPtyPayload(ptyId, payload);
  if (typeof payload === "string" && data["encoding"] === "base64") {
    return decodeBase64PtyPayload(ptyId, payload);
  }
  if (Array.isArray(payload)) return decodeArrayPtyPayload(ptyId, payload as number[]);
  if (payload && typeof payload === "object") return decodeIndexedPtyPayload(ptyId, payload as Record<string, number>);
  return typeof data["data"] === "string" ? _legacyEncoder.encode(data["data"]) : null;
}

function decodeTerminalData(data: unknown): PtyDataDetail | null {
  if (!data || typeof data !== "object") return null;
  const record = data as Record<string, unknown>;
  if (typeof record["ptyId"] !== "string") return null;
  const ptyId = record["ptyId"];
  const sequence = typeof record["seq"] === "number" ? record["seq"] : 0;
  const payload = decodePtyPayload(record, ptyId);
  if (!payload) return null;
  if (payload.byteLength > MAX_PTY_PAYLOAD_BYTES) {
    console.warn(
      `[ws-events] dropping oversized terminal.data payload (${payload.byteLength} bytes) for PTY ${ptyId}`,
    );
    return null;
  }
  return { ptyId, payload, seq: sequence };
}

/** Subscribe synchronously through the transport facade, preserving frame delivery order. */
export function subscribePush(channel: string, listener: Listener): () => void {
  return pushEmitter.on(channel, listener);
}
