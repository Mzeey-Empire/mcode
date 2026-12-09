/**
 * Frames on the terminal data socket, which the terminal I/O worker serves
 * apart from the main WebSocket so typing and output never wait on the
 * server's main event loop. Output uses the binary frame from
 * terminal-legacy-binary.ts; every other frame is one JSON text message.
 */

import { z } from "zod";
import { lazySchema } from "../utils/lazySchema.js";

// The binary output frame stores the ptyId length in one byte.
const ptyId = z.string().min(1).max(255);
const requestId = z.number().int().nonnegative();
const seq = z.number().int().min(-1);
const checkpointSize = z.object({
  cols: z.number().int().positive().max(1_000),
  rows: z.number().int().positive().max(500),
}).strict();

/** The terminal grid against which a renderer checkpoint was serialized. */
export type TerminalCheckpointSize = z.infer<typeof checkpointSize>;

/** How a reattaching client restores a terminal: replayed delta, renderer checkpoint, or reset. */
export const TerminalReattachResultSchema = lazySchema(() =>
  z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("delta"), replayThrough: z.number().int().min(-1).optional() }),
    z.object({
      mode: z.literal("checkpoint"),
      checkpoint: z.string(),
      checkpointThrough: z.number().int().min(-1),
      size: checkpointSize.optional(),
      replayThrough: z.number().int().min(-1).optional(),
    }),
    z.object({
      mode: z.literal("reset"),
      discardThrough: z.number().int().min(-1),
    }),
  ]),
);

/** How a reattaching client restores a terminal. */
export type TerminalReattachResult = z.infer<ReturnType<typeof TerminalReattachResultSchema>>;

/** Client to server frames on the terminal data socket. */
export const TerminalDataClientFrameSchema = lazySchema(() =>
  z.discriminatedUnion("t", [
    // Continuations are held until a write with more omitted or false arrives.
    z.object({ t: z.literal("write"), ptyId, data: z.string().max(65_536), more: z.boolean().optional(), id: requestId.optional() }).strict(),
    z.object({ t: z.literal("resize"), ptyId, cols: z.number().int().positive(), rows: z.number().int().positive() }).strict(),
    z.object({ t: z.literal("pause"), ptyId }).strict(),
    z.object({ t: z.literal("resume"), ptyId }).strict(),
    z.object({ t: z.literal("reattach"), id: requestId, ptyId, lastSeq: seq, cold: z.boolean().optional() }).strict(),
    z.object({ t: z.literal("checkpoint"), id: requestId, ptyId, seq, data: z.string().max(8 * 1024 * 1024), size: checkpointSize.optional() }).strict(),
  ]),
);

/** One client frame on the terminal data socket. */
export type TerminalDataClientFrame = z.infer<ReturnType<typeof TerminalDataClientFrameSchema>>;

/** Server to client JSON frames on the terminal data socket; output frames are binary. */
export const TerminalDataServerFrameSchema = lazySchema(() =>
  z.discriminatedUnion("t", [
    // Sent after the replayed output frames, on the same socket, so the client
    // knows every frame before this reply belongs to the replay.
    z.object({ t: z.literal("reattached"), id: requestId, result: TerminalReattachResultSchema() }).strict(),
    z.object({ t: z.literal("checkpointed"), id: requestId, accepted: z.boolean() }).strict(),
    /** A reattach or checkpoint the server could not serve, such as one for a closed terminal. */
    z.object({ t: z.literal("failed"), id: requestId, error: z.string() }).strict(),
    /** One write was rejected; subsequent writes may still be attempted. */
    z.object({ t: z.literal("inputRejected"), ptyId, id: requestId.optional() }).strict(),
    /** A correlated write was admitted to its host session. */
    z.object({ t: z.literal("written"), id: requestId }).strict(),
    /** Follows the terminal's final output frame on the same socket. */
    z.object({ t: z.literal("exit"), ptyId, seq: z.number().int().nonnegative(), runSeq: z.number().int().nonnegative(), code: z.number(), exitCode: z.number().int().nullable().optional() }).strict(),
    /** Lifecycle only, delivered to every authenticated socket. Never rendered. */
    z.object({ t: z.literal("lifecycle"), ptyId, runSeq: z.number().int().nonnegative(), exitCode: z.number().int().nullable() }).strict(),
    /** The first frame on every connection, including reconnects. */
    z.object({ t: z.literal("lifecycleSnapshot"), terminals: z.array(z.object({
      ptyId, runSeq: z.number().int().nonnegative(), state: z.enum(["running", "exited"]), exitCode: z.number().int().nullable(),
    }).strict()) }).strict(),
  ]),
);

/** One server JSON frame on the terminal data socket. */
export type TerminalDataServerFrame = z.infer<ReturnType<typeof TerminalDataServerFrameSchema>>;
