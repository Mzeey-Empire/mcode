import { z } from "zod";
import { ThreadPullRequestSchema, ThreadPullRequestSourceSchema } from "@mcode/contracts/models/thread-pull-request";
import { databaseWriteOperation } from "../../../runtime/persistence/sqlite/database-write-operation.js";

/** PR mutations admitted only through the link funnel. */
export const threadPullRequestWriteOperations = {
  followBranch: databaseWriteOperation("threadPullRequests.followBranch", z.tuple([
    z.string(), z.array(ThreadPullRequestSchema()),
  ]), z.array(ThreadPullRequestSchema()).nullable()),
  link: databaseWriteOperation("threadPullRequests.link", z.tuple([
    z.string(), ThreadPullRequestSchema(), ThreadPullRequestSourceSchema,
  ]), z.object({ outcome: z.enum(["linked", "alreadyLinked", "numberTaken", "invalid"]), links: z.array(ThreadPullRequestSchema()) })),
  refresh: databaseWriteOperation("threadPullRequests.refresh", z.tuple([
    z.string(), ThreadPullRequestSchema().nullable(), z.string().nullable(),
  ]), z.array(ThreadPullRequestSchema()).nullable()),
  unlink: databaseWriteOperation("threadPullRequests.unlink", z.tuple([z.string(), z.number().int().positive()]), z.array(ThreadPullRequestSchema())),
  forgetBranch: databaseWriteOperation("threadPullRequests.forgetBranch", z.tuple([z.string()]),
    z.array(ThreadPullRequestSchema()).nullable()),
};
