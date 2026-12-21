import type { Database } from "bun:sqlite";

import type { BoundaryRunner } from "@mcode/shared/effect";
import type { HostRuntime } from "@mcode/shared/node/host-runtime";
import { ApplicationDatabaseWriter } from "../../../runtime/persistence/sqlite/application-database-writer.js";
import { TurnSnapshotRepo } from "../../agents/turns/persistence/turn-snapshot-repo.js";
import { SnapshotService } from "../diffs/snapshots/snapshot-service.js";
import { SnapshotRefPins } from "../diffs/snapshots/snapshot-ref-pins.js";
import { type StoreId } from "../diffs/snapshots/snapshot-store-identity.js";
import { TurnSnapshotRangeReader } from "../diffs/snapshots/turn-snapshot-range.js";
import type { GitExecutor } from "../git/execution/index.js";
import { RepositoryGitMutationLock } from "../git/repository-git-mutation-lock.js";

/** Build snapshot readers and pins from the ready database and shared Git dependencies. */
export function createProjectSnapshots({ db, writer, git, mutationLock, storeId, host, runner, turnSnapshots }: {
  db: Database;
  writer: ApplicationDatabaseWriter;
  git: GitExecutor;
  mutationLock: RepositoryGitMutationLock;
  storeId: StoreId;
  host: HostRuntime;
  runner: BoundaryRunner<never>;
  turnSnapshots: TurnSnapshotRepo;
}) {
  const snapshots = new SnapshotService(git, mutationLock, runner);
  return {
    snapshots,
    pins: new SnapshotRefPins(git, storeId, db, writer, mutationLock, snapshots, host, runner),
    ranges: new TurnSnapshotRangeReader(db, turnSnapshots),
  };
}
