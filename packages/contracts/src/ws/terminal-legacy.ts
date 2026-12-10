import { z } from "zod";
import { lazySchema } from "../utils/lazySchema.js";

/** Additive metadata shared by retained terminal records and create responses. */
const terminalMetadata = () => ({
  runSeq: z.number().int().nonnegative().optional(),
  shell: z.string().max(64).optional(),
  cwd: z.string().max(32_768).optional(),
  kind: z.enum(["shell", "action"]).optional(),
  actionId: z.string().max(256).optional(),
  state: z.enum(["pending", "running", "exited"]).optional(),
  exitCode: z.number().int().nullable().optional(),
  createdAt: z.string().datetime().optional(),
});

/** Server-owned terminal record, retained until explicitly closed. */
export const LegacyTerminalRecordSchema = lazySchema(() =>
  z.object({ ptyId: z.string(), threadId: z.string(), ...terminalMetadata() }),
);

/** Terminal identity and optional metadata returned by a server. */
export type LegacyTerminalRecord = z.infer<ReturnType<typeof LegacyTerminalRecordSchema>>;

/** Create response with a required shell name for existing clients. */
export type LegacyTerminalCreateResult = Omit<LegacyTerminalRecord, "threadId" | "shell"> & { shell: string };

/** Version 0 Terminal RPC definitions with additive record metadata. */
export const LegacyTerminalMethods = lazySchema(() => ({
  "terminal.create": {
    params: z.object({ threadId: z.string(), replacesPtyId: z.string().optional() }),
    result: z.object({ ptyId: z.string(), ...terminalMetadata(), shell: z.string().max(64) }),
  },
  "terminal.resize": {
    params: z.object({
      ptyId: z.string(),
      cols: z.number().int().min(1).max(500),
      rows: z.number().int().min(1).max(500),
    }),
    result: z.void(),
  },
  "terminal.kill": {
    params: z.object({ ptyId: z.string() }),
    result: z.void(),
  },
  "terminal.killByThread": {
    params: z.object({ threadId: z.string() }),
    result: z.void(),
  },
  "terminal.listActive": {
    params: z.object({}),
    result: z.array(LegacyTerminalRecordSchema()),
  },
  "terminal.hasChildren": {
    params: z.object({ ptyId: z.string() }),
    result: z.object({ hasChildren: z.boolean() }),
  },
} as const));
