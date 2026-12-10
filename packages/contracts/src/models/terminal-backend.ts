import { z } from "zod";
import { lazySchema } from "../utils/lazySchema.js";

/** Reports the Terminal backend and protocol features selected for one server boot. */
export const TerminalBackendCapabilitiesSchema = lazySchema(() =>
    z.object({
      contractVersion: z.literal(0),
      backend: z.literal("legacy"),
      publicFrameVersion: z.literal(0),
      recovery: z
        .object({
          replay: z.literal(true),
          checkpoint: z.literal(true),
          gap: z.literal(true),
        })
        .strict(),
      /** The terminal I/O worker's data socket; the client reuses the main socket's host and query. */
      dataChannel: z.object({ port: z.number().int().min(1).max(65_535) }).strict().optional(),
    })
    .strict(),
);

/** Terminal backend capabilities selected for one server boot. */
export type TerminalBackendCapabilities = z.infer<
  ReturnType<typeof TerminalBackendCapabilitiesSchema>
>;
