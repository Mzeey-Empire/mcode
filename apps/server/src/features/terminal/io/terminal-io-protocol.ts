import { z } from "zod";
import { lazySchema } from "@mcode/contracts/utils/lazySchema";
import { PtyHostServerMessageSchema } from "../host/pty-host-protocol.js";

// Every message names its host because one worker outlives host generations:
// a replacement host can spawn while the previous one's exit is still in flight.
const hostId = z.number().int().positive();
const requestId = z.number().int().positive();
const ptyId = z.string().min(1);
const hostSessionId = z.string().min(1);
const hostGeneration = z.string().min(1);
const dimension = z.number().int().positive();

/** Main thread to terminal I/O worker. */
export const MainToIoMessageSchema = lazySchema(() => z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("spawnHost"),
    hostId,
    hostGeneration,
    platform: z.string().min(1),
    executablePath: z.string().min(1),
    entryPath: z.string().min(1),
    env: z.record(z.string()),
    forwardStderr: z.boolean(),
  }).strict(),
  z.object({
    kind: z.literal("hostMessage"),
    hostId,
    id: z.number().int().positive(),
    message: PtyHostServerMessageSchema(),
  }).strict(),
  z.object({
    kind: z.literal("killHost"),
    hostId,
    signal: z.string().min(1).optional(),
  }).strict(),
  z.object({
    kind: z.literal("route"),
    ptyId,
    hostSessionId,
    hostGeneration,
    phase: z.enum(["command", "shell"]),
  }).strict(),
  z.object({ kind: z.literal("unroute"), ptyId, hostSessionId }).strict(),
  z.object({ kind: z.literal("input"), id: requestId, ptyId, data: z.string() }).strict(),
  z.object({ kind: z.literal("resize"), id: requestId, ptyId, cols: dimension, rows: dimension }).strict(),
  z.object({
    kind: z.literal("close"),
    id: requestId,
    ptyId,
    hostSessionId,
    reason: z.enum(["user", "scope-reset", "workspace-delete", "app-shutdown"]),
  }).strict(),
]));

/** Terminal I/O worker to main thread. */
export const IoToMainMessageSchema = lazySchema(() => z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("hostSpawned"), hostId, pid: z.number().int().positive() }).strict(),
  z.object({ kind: z.literal("hostMessage"), hostId, message: z.unknown() }).strict(),
  z.object({ kind: z.literal("hostSendResult"), hostId, id: z.number().int().positive(), error: z.string().optional() }).strict(),
  z.object({ kind: z.literal("hostStderr"), hostId, text: z.string() }).strict(),
  z.object({ kind: z.literal("hostError"), hostId, message: z.string() }).strict(),
  z.object({ kind: z.literal("hostDisconnect"), hostId }).strict(),
  z.object({ kind: z.literal("hostExit"), hostId, code: z.number().int().nullable(), signal: z.string().nullable() }).strict(),
  z.object({ kind: z.literal("commandResult"), id: requestId, error: z.string().optional() }).strict(),
]));

/** One validated main-to-worker message. */
export type MainToIoMessage = z.infer<ReturnType<typeof MainToIoMessageSchema>>;
/** One validated worker-to-main message. */
export type IoToMainMessage = z.infer<ReturnType<typeof IoToMainMessageSchema>>;

/** Parses a message the worker received from the main thread. */
export function parseMainToIoMessage(value: unknown): MainToIoMessage {
  return MainToIoMessageSchema().parse(value);
}

/** Parses a message the main thread received from the worker. */
export function parseIoToMainMessage(value: unknown): IoToMainMessage {
  return IoToMainMessageSchema().parse(value);
}
