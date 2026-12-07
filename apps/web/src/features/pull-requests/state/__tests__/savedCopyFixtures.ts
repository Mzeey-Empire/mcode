import type { PullRequestSavedCopy } from "@mcode/contracts/pull-request-saved-copy";
import type {
  PullRequestActor,
  PullRequestCheck,
  PullRequestFile,
  PullRequestPatchResult,
  PullRequestTimelineItem,
} from "@mcode/contracts/pull-requests";
import { FIXTURE_IDENTITY, createPullRequestDetail } from "../../__tests__/fixtures";
import { savedCopyKey, type SavedCopyKeyParts } from "../pullRequestSavedCopies";

export const OLD_HEAD = "a".repeat(40);
export const NEW_HEAD = "c".repeat(40);
export const BASE = "b".repeat(40);

/** The server the tests talk to: the desktop app's own, named "local" whatever its port. */
export const TEST_WS_URL = "ws://127.0.0.1:4455";

export const GITHUB_HOST = "github.com";

export function viewerActor(nodeId: string): PullRequestActor {
  return { providerNodeId: nodeId, login: nodeId, avatarUrl: null, profileUrl: null };
}

export function keyPartsFor(viewerNodeId: string, number = FIXTURE_IDENTITY.number): SavedCopyKeyParts {
  return {
    serverOrigin: "local",
    host: GITHUB_HOST,
    viewerNodeId,
    repositoryNodeId: FIXTURE_IDENTITY.repositoryNodeId,
    number,
  };
}

export function check(name: string): PullRequestCheck {
  return {
    providerNodeId: `check-${name}`,
    kind: "check_run",
    name,
    state: "passing",
    isRequired: null,
    detailsUrl: null,
    startedAt: null,
    completedAt: null,
    updatedAt: "2026-07-11T12:00:00.000Z",
  };
}

export function timelineItem(id: string): PullRequestTimelineItem {
  return { kind: "opened", providerNodeId: id, occurredAt: "2026-07-11T11:00:00.000Z", actor: null, url: null };
}

export function changedFile(index: number): PullRequestFile {
  return {
    locator: `file_${index}`,
    path: `src/file-${index}.ts`,
    previousPath: null,
    changeType: "modified",
    additions: 1,
    deletions: 1,
    changes: 2,
    blobOid: index.toString(16).padStart(40, "0"),
    patchStatus: "available",
  };
}

export function patchOf(file: PullRequestFile, headOid: string): Extract<PullRequestPatchResult, { ok: true }> {
  const patch = "@@ -1 +1 @@\n-old\n+new";
  return {
    ok: true,
    status: "available",
    locator: file.locator,
    path: file.path,
    previousPath: file.previousPath,
    changeType: file.changeType,
    blobOid: file.blobOid,
    baseOid: BASE,
    headOid,
    patch,
    parsedLineCount: 3,
    fetchedAt: "2026-07-11T12:00:00.000Z",
    staleAt: "2026-07-11T12:00:30.000Z",
  };
}

/** A saved copy for the fixture pull request. Pass only what a test is about. */
export function makeSavedCopy(
  viewerNodeId: string,
  overrides: Partial<Omit<PullRequestSavedCopy, "bytes">> & { title?: string; headOid?: string; number?: number } = {},
): Omit<PullRequestSavedCopy, "bytes"> {
  const { title, headOid = OLD_HEAD, number, ...record } = overrides;
  const base = createPullRequestDetail();
  const detail = createPullRequestDetail({
    title: title ?? "Saved title",
    identity: number === undefined ? base.identity : { ...base.identity, number },
    head: { ...base.head, oid: headOid },
    base: { ...base.base, oid: BASE },
  });
  return {
    key: savedCopyKey(keyPartsFor(viewerNodeId, detail.identity.number)),
    savedAt: Date.parse("2026-07-11T11:00:00.000Z"),
    lastAccessedAt: Date.parse("2026-07-11T11:00:00.000Z"),
    detail,
    checks: { items: [check("saved-build")], nextCursor: null },
    comments: null,
    timelineFirstPage: null,
    codeSnapshots: [],
    ...record,
  };
}
