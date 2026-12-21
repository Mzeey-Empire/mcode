import type { Database } from "bun:sqlite";
import type { ApplicationDatabaseWriter } from "../../../runtime/persistence/sqlite/application-database-writer.js";
import { PullRequestReviewLinkRepo } from "../reviews/persistence/pull-request-review-link-repo.js";
import { PullRequestReviewLinkStore } from "../reviews/persistence/pull-request-review-link-store.js";

/** Build pull-request persistence from the ready database and its shared writer. */
export function createPullRequestRepositories({ db, writer }: { db: Database; writer: ApplicationDatabaseWriter }) {
  const reviewLinkStore = new PullRequestReviewLinkStore(db);
  return { reviewLinks: new PullRequestReviewLinkRepo(db, writer, reviewLinkStore), reviewLinkStore };
}

