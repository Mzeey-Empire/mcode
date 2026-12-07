import { z } from "zod";
import {
  PULL_REQUEST_CURSOR_MAX_LENGTH,
  PULL_REQUEST_FILE_MAX_COUNT,
  PullRequestCheckSchema,
  PullRequestConversationItemSchema,
  PullRequestDetailSchema,
  PullRequestFileSchema,
  PullRequestPatchResultSchema,
  PullRequestTimelineItemSchema,
} from "./pull-requests.js";
import { lazySchema } from "./utils/lazySchema.js";

/** Most records one saved lane may hold; a lane holds a few pages, never the whole pull request. */
const SAVED_LANE_MAX_RECORDS = 1_000;

const savedCursor = z.string().min(1).max(PULL_REQUEST_CURSOR_MAX_LENGTH).nullable();
const savedOid = z.string().regex(/^[0-9a-f]{40,64}$/i);

/**
 * One pull request detail page saved in the browser so a revisit after a restart paints at once.
 *
 * It holds what the server returned, validated with the same schemas as a live read, and never the web stores'
 * own state: no optimistic edits, Viewed marks, commit picks or review baselines. A lane the viewer never loaded
 * is null. The record is rebuilt from scratch when its shape changes, so there is no migration.
 */
export const PullRequestSavedCopySchema = lazySchema(() =>
  z.object({
    /** JSON of [server, GitHub host, viewer node id, repository node id, number]; the record's identity. */
    key: z.string().min(1).max(1_024),
    savedAt: z.number().int().nonnegative(),
    lastAccessedAt: z.number().int().nonnegative(),
    /** UTF-8 bytes of the record when it was written, which the eviction budget counts. */
    bytes: z.number().int().nonnegative(),
    detail: PullRequestDetailSchema(),
    checks: z
      .object({
        items: z.array(PullRequestCheckSchema()).max(SAVED_LANE_MAX_RECORDS),
        nextCursor: savedCursor,
      })
      .nullable(),
    comments: z
      .object({
        items: z.array(PullRequestConversationItemSchema()).max(SAVED_LANE_MAX_RECORDS),
        nextCursor: savedCursor,
      })
      .nullable(),
    timelineFirstPage: z
      .object({
        items: z.array(PullRequestTimelineItemSchema()).max(SAVED_LANE_MAX_RECORDS),
        olderCursor: savedCursor,
        newerCursor: savedCursor,
        hasMoreOlder: z.boolean(),
        hasMoreNewer: z.boolean(),
      })
      .nullable(),
    /** Complete All commits file lists with the patches that were loaded, each qualified by its base and head. */
    codeSnapshots: z
      .array(
        z.object({
          baseOid: savedOid,
          headOid: savedOid,
          files: z.array(PullRequestFileSchema()).max(PULL_REQUEST_FILE_MAX_COUNT),
          patches: z
            .array(PullRequestPatchResultSchema().refine((result) => result.ok, "Only a patch that loaded is saved"))
            .max(PULL_REQUEST_FILE_MAX_COUNT),
        }),
      )
      .max(4),
  }),
);

/** One pull request detail page saved in the browser. */
export type PullRequestSavedCopy = z.infer<ReturnType<typeof PullRequestSavedCopySchema>>;
