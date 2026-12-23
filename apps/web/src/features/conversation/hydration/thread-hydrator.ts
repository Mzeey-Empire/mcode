import {
  cachePrefetchedHistoryPage,
  cacheRecord,
  compactConversationTail,
  applyConversationMemoryPressure as applyCacheMemoryPressure,
  evictCachedRecord,
  getCachedRecord,
  hasCachedRecord,
  hasPrefetchedHistoryPage,
  projectConversationCacheState,
  takePrefetchedHistoryPage,
} from "./record-cache";
import type { ConversationCacheState } from "./record-cache";
import {
  createEmptyThreadRecord,
  deleteThreadRecord,
  getThreadRecord,
  patchThreadRecord,
  providerNoticeSessionId,
} from "@/stores/thread-record";
import type { ThreadRecord } from "@/stores/thread-record";
import { mergeFileEvidence, recordedEvidencePaths } from "@/stores/thread-store/file-evidence";
import type { GoalLookupResult } from "@mcode/contracts/models/goal";
import { resolveGoalLookupGoal } from "@/lib/goal-lookup";
import type {
  HydrateMode,
  ThreadHydratorDeps,
  ThreadHydratorOptions,
  ThreadHydratorTransport,
  ThreadHydratorWriteState,
  DisplayHydrationOptions,
} from "./types";
import { SnapshotBuilder, snapshotBuilder } from "./snapshot-builder";
import { AuxiliaryHydrator } from "./auxiliary-hydrator";
import { CONVERSATION_OLDER_PAGE_MAX_BYTES, type ConversationOlderPage, type ConversationOlderPageIdentity } from "@mcode/contracts/models/conversation-older-page";
import { type ConversationPage } from "@mcode/contracts/models/conversation-page";
import { type ConversationTail } from "@mcode/contracts/models/conversation-tail";
import {
  recordRunningFetchRequired,
  recordRunningResidentHit,
  recordThreadCommit,
} from "@/lib/thread-switch-telemetry";
import { conversationHydration, type ConversationHydratorOwner } from "@/transport/conversationHydrationLayer";
import type { DeferredWorkHandle } from "./deferred-work";
import { hasResidentContent } from "./resident-content";
import { ReplayGenerationChangedError } from "@/transport/replay-generation-error";
import { readConversationRevision } from "./conversation-revision";

interface PendingHistoryPrefetch {
  expectedEpoch: number;
  expectedRevision: number;
  promise: Promise<void>;
}

/** Read the transcript revision that an active page fetch must not replace. */
function conversationRevision(record: ThreadRecord): number {
  return readConversationRevision(record);
}

/**
 * True only after a history page has committed. Records populated solely by
 * live events (streaming, tools, error appends) have resident content but no
 * committed window, so hasMoreMessages can never become true for them.
 */
function hasCommittedWindow(
  record: Pick<ThreadRecord, "oldestLoadedSequence" | "hasMoreMessages">,
): boolean {
  return record.oldestLoadedSequence !== 0 || record.hasMoreMessages;
}

function mergeMessageMetadata<T>(
  cached: Record<string, T>,
  resident: Record<string, T>,
  retainedMessageIds: Set<string>,
): Record<string, T> {
  return Object.fromEntries(
    Object.entries({ ...cached, ...resident }).filter(([messageId]) => retainedMessageIds.has(messageId)),
  );
}

function findLatestTurnWithChanges(
  messages: ConversationCacheState["messages"],
  persistedFilesChanged: ConversationCacheState["persistedFilesChanged"],
): string | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message && (persistedFilesChanged[message.id]?.length ?? 0) > 0) {
      return message.id;
    }
  }
  return null;
}

/**
 * Snapshot rows cover only legacy turns reliably, so a snapshot refresh keeps
 * the paths that evidence rows recorded. Live rows may use local message ids.
 */
function withRecordedEvidencePaths(
  snapshotPaths: Record<string, string[]>,
  record: Pick<ConversationCacheState, "fileEvidence" | "serverMessageIds">,
): Record<string, string[]> {
  const localByServer = new Map(Object.entries(record.serverMessageIds).map(([local, server]) => [server, local]));
  return { ...snapshotPaths, ...recordedEvidencePaths(record.fileEvidence, (id) => localByServer.get(id) ?? id) };
}

/** Either side may hold the resolved copy, so a stale `tracking` copy never wins. */
function mergeConversationFileEvidence(
  resident: Pick<ConversationCacheState, "fileEvidence">,
  cached: Pick<ConversationCacheState, "fileEvidence">,
): ConversationCacheState["fileEvidence"] {
  return mergeFileEvidence(resident.fileEvidence, Object.values(cached.fileEvidence));
}

function chooseSettledFileEffectSummary(
  resident: ConversationCacheState["settledFileEffectSummary"],
  cached: ConversationCacheState["settledFileEffectSummary"],
): ConversationCacheState["settledFileEffectSummary"] {
  if (!resident) return cached;
  if (!cached) return resident;
  return resident.revision >= cached.revision ? resident : cached;
}

interface FetchCommitOptions {
  skipPrepare?: boolean;
  fetchLimit?: number;
  prefetchEarlierHistory?: boolean;
}

interface FetchCommitContext extends ResidentSnapshot {
  epoch: number;
  invalidationGeneration: number;
  conversationRevision: number;
  noticeState: NoticeCollectionSnapshot;
}

interface LoadedActiveConversation {
  page: ConversationPage;
  usedTail: boolean;
  snapshots: Promise<Awaited<ReturnType<ThreadHydratorTransport["listSnapshots"]>>>;
  goalLookup: Promise<GoalLookupResult | null>;
}

function cachedConversationIsNewer(
  resident: ConversationCacheState,
  cached: ConversationCacheState,
): boolean {
  const residentSequence = resident.messages.at(-1)?.sequence;
  const cachedSequence = cached.messages.at(-1)?.sequence;
  return residentSequence == null || (cachedSequence != null && cachedSequence > residentSequence);
}

function mergedConversationMessages(
  cached: ConversationCacheState,
  resident: ConversationCacheState,
): ConversationCacheState["messages"] {
  const messagesById = new Map(cached.messages.map((message) => [message.id, message]));
  for (const message of resident.messages) messagesById.set(message.id, message);
  return [...messagesById.values()].sort((left, right) => left.sequence - right.sequence || left.id.localeCompare(right.id));
}

function mergedConversationMetadata(
  cached: ConversationCacheState,
  resident: ConversationCacheState,
  messageIds: Set<string>,
): Pick<ConversationCacheState, "persistedToolCallCounts" | "persistedFilesChanged" | "fileEvidence" | "serverMessageIds" | "narrativeByMessage" | "answeredPlanMessageIds" | "assistantResponseKeys" | "settledFileEffectSummary"> {
  const persistedFilesChanged = mergeMessageMetadata(cached.persistedFilesChanged, resident.persistedFilesChanged, messageIds);
  return {
    fileEvidence: mergeConversationFileEvidence(resident, cached),
    persistedToolCallCounts: mergeMessageMetadata(cached.persistedToolCallCounts, resident.persistedToolCallCounts, messageIds),
    persistedFilesChanged,
    serverMessageIds: mergeMessageMetadata(cached.serverMessageIds, resident.serverMessageIds, messageIds),
    narrativeByMessage: mergeMessageMetadata(cached.narrativeByMessage, resident.narrativeByMessage, messageIds),
    answeredPlanMessageIds: new Set([...cached.answeredPlanMessageIds, ...resident.answeredPlanMessageIds].filter((messageId) => messageIds.has(messageId))),
    assistantResponseKeys: mergeMessageMetadata(cached.assistantResponseKeys, resident.assistantResponseKeys, messageIds),
    settledFileEffectSummary: chooseSettledFileEffectSummary(resident.settledFileEffectSummary, cached.settledFileEffectSummary),
  };
}

interface NoticeCollectionSnapshot {
  readonly sessionId: ThreadRecord["noticeSessionId"];
  readonly revision: string;
}

type NoticeCollectionState = Pick<ConversationCacheState, "sessionNotices" | "noticeSessionId">;

function noticeCollectionState(
  record: Pick<ThreadRecord, "sessionNotices" | "noticeSessionId"> | undefined,
): NoticeCollectionState {
  const sessionId = record?.noticeSessionId !== undefined
    ? record.noticeSessionId
    : providerNoticeSessionId(record?.sessionNotices ?? []);
  return { sessionNotices: record?.sessionNotices ?? [], noticeSessionId: sessionId };
}

function hasNoticeCollection(state: NoticeCollectionState): boolean {
  return state.noticeSessionId !== undefined || state.sessionNotices.length > 0;
}

function isExplicitEmptyNoticeSession(state: NoticeCollectionState): boolean {
  return state.noticeSessionId !== undefined && state.sessionNotices.length === 0;
}

function coalesceSessionNotices(
  secondary: NoticeCollectionState,
  preferred: NoticeCollectionState,
): ThreadRecord["sessionNotices"] {
  const noticesByKey = new Map<string, ThreadRecord["sessionNotices"][number]>();
  for (const notice of [...secondary.sessionNotices, ...preferred.sessionNotices]) {
    if ((notice.systemNotice?.sessionId ?? null) !== preferred.noticeSessionId) continue;
    const key = notice.systemNotice?.noticeKey ?? notice.id;
    noticesByKey.delete(key);
    noticesByKey.set(key, notice);
  }
  return [...noticesByKey.values()].slice(-20);
}

function noticeCollectionSnapshot(
  record: Pick<ThreadRecord, "sessionNotices" | "noticeSessionId"> | undefined,
): NoticeCollectionSnapshot {
  const state = noticeCollectionState(record);
  return {
    sessionId: state.noticeSessionId,
    revision: JSON.stringify([
      state.noticeSessionId === undefined ? "unknown" : state.noticeSessionId,
      state.sessionNotices.map((notice) => [notice.id, notice.content, notice.systemNotice]),
    ]),
  };
}

function hasNoticeCollectionChanged(
  current: Pick<ThreadRecord, "sessionNotices" | "noticeSessionId">,
  previous: NoticeCollectionSnapshot,
): boolean {
  const next = noticeCollectionSnapshot(current);
  return next.sessionId !== previous.sessionId || next.revision !== previous.revision;
}

function mergeSessionNotices(
  resident: Pick<ThreadRecord, "sessionNotices" | "noticeSessionId">,
  cached: Pick<ConversationCacheState, "sessionNotices" | "noticeSessionId">,
  preferResident: boolean | undefined,
): Pick<ConversationCacheState, "sessionNotices" | "noticeSessionId"> {
  const residentState = noticeCollectionState(resident);
  const cachedState = noticeCollectionState(cached);
  const preferred = preferResident === false || !hasNoticeCollection(residentState)
    ? cachedState
    : residentState;
  const secondary = preferred === residentState ? cachedState : residentState;
  if (preferred.noticeSessionId === undefined || isExplicitEmptyNoticeSession(preferred)) return preferred;
  if (preferred.noticeSessionId !== secondary.noticeSessionId) return preferred;
  return { ...preferred, sessionNotices: coalesceSessionNotices(secondary, preferred) };
}

/** Resident rows and their narrative when a fetch started, so the commit can tell what changed during it. */
interface ResidentSnapshot {
  readonly messages: ThreadRecord["messages"];
  readonly narrativeByMessage: ThreadRecord["narrativeByMessage"];
}

function residentSnapshot(record: Pick<ThreadRecord, "messages" | "narrativeByMessage">): ResidentSnapshot {
  return { messages: record.messages, narrativeByMessage: record.narrativeByMessage };
}

/** Rows added or updated after the fetch began. Store writes replace rows and narrative entries, so identity tells. */
function rowsChangedSince(record: ThreadRecord, snapshot: ResidentSnapshot): Set<string> {
  const before = new Map(snapshot.messages.map((message) => [message.id, message]));
  return new Set(record.messages
    .filter((message) => before.get(message.id) !== message
      || record.narrativeByMessage[message.id] !== snapshot.narrativeByMessage[message.id])
    .map((message) => message.id));
}

/**
 * Per-message metadata comes from the side whose copy of the row was kept. `residentFallback`
 * names fetched rows that may keep resident metadata the page does not carry.
 */
function metadataFromKeptRows<T>(
  fetched: Record<string, T>,
  resident: Record<string, T>,
  messages: ConversationCacheState["messages"],
  fetchedRowIds: ReadonlySet<string>,
  residentFallback: ReadonlySet<string> = new Set(),
): Record<string, T> {
  const picked: Record<string, T> = {};
  for (const { id } of messages) {
    const value = !fetchedRowIds.has(id) ? resident[id] : fetched[id] ?? (residentFallback.has(id) ? resident[id] : undefined);
    if (value !== undefined) picked[id] = value;
  }
  return picked;
}

/**
 * True when the resident rows older than the page join it with no row missing between them.
 * `serverSequence` cannot prove adjacency: hidden rows (internal rows, session and routine
 * notices) take sequence numbers pages skip, and deleted notices leave gaps, so rows a page
 * shows side by side can be any distance apart. Row identity can: the resident window must
 * hold every row the page shows from its oldest up to the newest resident row inside it. A
 * resident window gets a hole only where live events were missed, and the rows after a missed
 * span are newer than it, so a hole reaching into the page shows as a page row the window
 * lacks. A missed span ending exactly at the page's oldest row is the one case this cannot see.
 */
function pageConnectsToResidentRows(resident: ConversationCacheState["messages"], fetched: ConversationCacheState): boolean {
  const residentSequences = new Set(resident.flatMap(({ serverSequence }) => serverSequence === undefined ? [] : [serverSequence]));
  const residentInPage = fetched.messages.filter(({ sequence }) => residentSequences.has(sequence));
  const newestResidentInPage = residentInPage.at(-1)?.sequence;
  return newestResidentInPage !== undefined
    && fetched.messages.every(({ sequence }) => sequence > newestResidentInPage || residentSequences.has(sequence));
}

/** The store replaces a timeline notice by its key, so only the newest row per key stays. */
function withoutReplacedNotices(messages: ConversationCacheState["messages"]): ConversationCacheState["messages"] {
  const newestByKey = new Map<string, string>();
  for (const { id, systemNotice } of messages) {
    if (systemNotice?.noticeKey !== undefined) newestByKey.set(systemNotice.noticeKey, id);
  }
  return messages.filter(({ id, systemNotice }) =>
    systemNotice?.noticeKey === undefined || newestByKey.get(systemNotice.noticeKey) === id);
}

/** The rows {@link mergeFetchedServerWindow} keeps, in order, and where each came from. */
function mergedWindowRows(
  resident: ConversationCacheState["messages"],
  fetched: ConversationCacheState,
  changed: ReadonlySet<string>,
  connects: boolean,
): { messages: ConversationCacheState["messages"]; fetchedRowIds: Set<string>; keptOlderRows: boolean } {
  // An empty page with no older history means the server holds no rows at all.
  const newestCovered = fetched.messages.at(-1)?.sequence
    ?? (fetched.hasMoreMessages ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY);
  const keptBelow = connects ? (fetched.messages[0]?.sequence ?? Number.NEGATIVE_INFINITY) : Number.NEGATIVE_INFINITY;
  const fetchedRows = fetched.messages.filter((message) => !changed.has(message.id));
  const fetchedIds = new Set(fetched.messages.map((message) => message.id));
  const residentRows = resident.filter(({ id, serverSequence }) =>
    changed.has(id) || (!fetchedIds.has(id)
      && (serverSequence === undefined || serverSequence > newestCovered || serverSequence < keptBelow)));
  const messages = withoutReplacedNotices([...fetchedRows, ...residentRows]
    .sort((left, right) => left.sequence - right.sequence || left.id.localeCompare(right.id)));
  return {
    messages,
    fetchedRowIds: new Set(fetchedRows.map((message) => message.id)),
    keptOlderRows: messages.some(({ serverSequence }) => serverSequence !== undefined && serverSequence < keptBelow),
  };
}

/** Options for {@link mergeFetchedServerWindow}. */
interface FetchedServerWindowOptions {
  snapshot: ResidentSnapshot;
  preferResidentNotices: boolean;
  /** The read below the tail failed, so the page may not reach the resident rows below it. */
  residentRowsBelowUnread: boolean;
}

/** What {@link mergeFetchedServerWindow} committed, and what the hydrator must follow up on. */
interface MergedServerWindow {
  conversation: ConversationCacheState;
  /** False when the page could not be joined to the resident rows, so the transcript stayed as it was. */
  reconciled: boolean;
}

/**
 * Merge a page read from the server's tail, extended down over the resident window when it
 * had older rows (see {@link ThreadHydrator.extendTailOverResidentRows}). The page speaks for
 * every server row from its oldest to its newest: a resident server row there that it lacks
 * was removed or replaced. Resident server rows older than the page stay only when the page
 * joins them (see {@link pageConnectsToResidentRows}); otherwise rows are missing between them,
 * so they leave and reload on scroll. Rows newer than the page were saved after it was read and
 * stay, as do live rows the server has not saved (no `serverSequence`) and rows that changed
 * after the fetch began, which the page may predate. A refreshed row keeps its resident
 * narrative when the page carries none.
 */
function mergeFetchedServerWindow(
  resident: ThreadRecord,
  fetched: ConversationCacheState,
  options: FetchedServerWindowOptions,
): MergedServerWindow {
  const residentState = projectConversationCacheState(resident);
  const connects = fetched.hasMoreMessages && pageConnectsToResidentRows(residentState.messages, fetched);
  // Committing a tail that does not reach the rows below it would drop them or leave a hole, so
  // the resident transcript stays as it is until a refresh whose read below the tail succeeds.
  if (options.residentRowsBelowUnread && !connects) {
    return {
      conversation: { ...residentState, ...mergeSessionNotices(resident, fetched, options.preferResidentNotices) },
      reconciled: false,
    };
  }
  const { messages, fetchedRowIds, keptOlderRows } = mergedWindowRows(
    residentState.messages, fetched, rowsChangedSince(resident, options.snapshot), connects);
  const retainedIds = new Set(messages.map((message) => message.id));
  const pick = <T>(select: (state: ConversationCacheState) => Record<string, T>, residentFallback?: ReadonlySet<string>) =>
    metadataFromKeptRows(select(fetched), select(residentState), messages, fetchedRowIds, residentFallback);
  const fileEvidence = mergeConversationFileEvidence(residentState, fetched);
  const serverMessageIds = pick((state) => state.serverMessageIds);
  // A pending page can land after the resolved push, so its paths come from the merged evidence.
  const persistedFilesChanged = withRecordedEvidencePaths(pick((state) => state.persistedFilesChanged), { fileEvidence, serverMessageIds });
  const conversation: ConversationCacheState = {
    ...fetched,
    ...mergeSessionNotices(resident, fetched, options.preferResidentNotices),
    messages,
    oldestLoadedSequence: messages[0]?.sequence ?? fetched.oldestLoadedSequence,
    newestLoadedSequence: messages.at(-1)?.sequence ?? fetched.newestLoadedSequence,
    // Scrolling up continues from the oldest kept row, so its side says whether more exist.
    hasMoreMessages: keptOlderRows ? residentState.hasMoreMessages : fetched.hasMoreMessages,
    hasNewerMessages: fetched.hasNewerMessages || residentState.hasNewerMessages,
    fileEvidence,
    persistedToolCallCounts: pick((state) => state.persistedToolCallCounts),
    persistedFilesChanged,
    serverMessageIds,
    narrativeByMessage: pick((state) => state.narrativeByMessage, fetchedRowIds),
    answeredPlanMessageIds: new Set([...fetched.answeredPlanMessageIds, ...residentState.answeredPlanMessageIds].filter((id) => retainedIds.has(id))),
    // Response keys are client turn identity the server never sends, and an id keeps its turn.
    assistantResponseKeys: pick((state) => state.assistantResponseKeys, fetchedRowIds),
    settledFileEffectSummary: chooseSettledFileEffectSummary(residentState.settledFileEffectSummary, fetched.settledFileEffectSummary),
    latestTurnWithChanges: findLatestTurnWithChanges(messages, persistedFilesChanged),
    lastHydratedAt: residentState.lastHydratedAt,
  };
  return { conversation, reconciled: true };
}

/** True when an older page answers the request it was read for. */
function olderPageAnswers(older: ConversationOlderPage, request: ConversationOlderPageIdentity): boolean {
  const { identity } = older;
  return identity.threadId === request.threadId
    && identity.cursor.beforeSequence === request.cursor.beforeSequence
    && identity.generation === request.generation
    && identity.conversationRevision === request.conversationRevision;
}

/** A refreshed tail, joined with the page below it when that read was needed and succeeded. */
interface CoveringPage {
  page: ConversationPage;
  /** The read below the tail was needed and failed, so the page may not reach the resident rows. */
  residentRowsBelowUnread: boolean;
}

/** Join an older page read just below a tail page into one page covering both. */
function joinOlderPage(older: ConversationOlderPage, tail: ConversationPage): ConversationPage {
  return {
    messages: [...older.messages, ...tail.messages],
    sessionNotices: tail.sessionNotices,
    hasMore: older.hasMore,
    answeredPlanMessageIds: [...(older.answeredPlanMessageIds ?? []), ...(tail.answeredPlanMessageIds ?? [])],
    narrativeByMessage: { ...older.narrativeByMessage, ...tail.narrativeByMessage },
    turnFileEvidence: [...(older.turnFileEvidence ?? []), ...(tail.turnFileEvidence ?? [])],
  };
}

/** Merge a cached or prefetched copy, keeping the resident copy of rows both hold. */
function mergeResidentConversationCacheState(
  resident: ThreadRecord,
  cached: ConversationCacheState,
  options: { preferResidentNotices?: boolean } = {},
): ConversationCacheState {
  const residentCacheState = projectConversationCacheState(resident);
  const noticeState = mergeSessionNotices(resident, cached, options.preferResidentNotices);
  if (cachedConversationIsNewer(residentCacheState, cached)) {
    const fileEvidence = mergeConversationFileEvidence(residentCacheState, cached);
    // A pending page can land after the resolved push, so its paths come from the merged evidence.
    const persistedFilesChanged = withRecordedEvidencePaths(cached.persistedFilesChanged, { fileEvidence, serverMessageIds: cached.serverMessageIds });
    return { ...cached, ...noticeState, fileEvidence, persistedFilesChanged,
      latestTurnWithChanges: findLatestTurnWithChanges(cached.messages, persistedFilesChanged) };
  }
  const messages = mergedConversationMessages(cached, residentCacheState);
  const retainedMessageIds = new Set(messages.map((message) => message.id));
  const metadata = mergedConversationMetadata(cached, residentCacheState, retainedMessageIds);

  return {
    ...cached,
    ...residentCacheState,
    messages,
    ...noticeState,
    oldestLoadedSequence: messages[0]?.sequence ?? residentCacheState.oldestLoadedSequence,
    newestLoadedSequence: messages.at(-1)?.sequence ?? residentCacheState.newestLoadedSequence,
    hasMoreMessages: cached.hasMoreMessages || residentCacheState.hasMoreMessages,
    hasNewerMessages: cached.hasNewerMessages || residentCacheState.hasNewerMessages,
    ...metadata,
    latestTurnWithChanges: findLatestTurnWithChanges(messages, metadata.persistedFilesChanged),
  };
}

function normalizeTailMessages(tail: ConversationTail): ConversationPage["messages"] {
  return tail.messages.map((message) => ({
    ...message,
    tool_calls: null,
    files_changed: null,
  }));
}

function residentActiveFetchOptions(hasResidentContent: boolean): {
  skipPrepare: true;
  fetchLimit: number;
  prefetchEarlierHistory: true;
} | undefined {
  return hasResidentContent
    ? { skipPrepare: true, fetchLimit: MESSAGE_FETCH_SIZE, prefetchEarlierHistory: true }
    : undefined;
}

/** Latest messages fetched before the selected thread first paints. */
export const MESSAGE_FETCH_SIZE = 2;

/** Maximum messages retained across the tail and warmed older-history page. */
export const BACKGROUND_PREFETCH_LIMIT = 100;

/** Tail messages whose persisted narrative detail warms before their rows mount. */
const NARRATIVE_PREFETCH_TAIL_MESSAGES = 10;

/** Older messages warmed after first paint and held outside live React state. */
export const HISTORY_PREFETCH_SIZE = BACKGROUND_PREFETCH_LIMIT - MESSAGE_FETCH_SIZE;

/** Auxiliary side-effect refresh TTL (permissions, tasks, plans). */
export const HYDRATION_TTL_MS = 2000;

/** Maximum time auxiliary work may wait for an active hydration to settle. */
export const ACTIVE_HYDRATION_MAX_DELAY_MS = 500;

/**
 * Owns the full "load this thread" flow: cache lookup, RPC fetch, record
 * commit, auxiliary fanout, and narrative prefetch.
 */
export class ThreadHydrator {
  private hydrationOwner: ConversationHydratorOwner | undefined;
  private readonly auxiliaryHydrator: AuxiliaryHydrator;
  private readonly activeHydrates = new Map<string, Promise<void>>();
  /** Invalidation generation each active hydrate started under. */
  private readonly activeHydrateGenerations = new WeakMap<Promise<void>, number>();
  private readonly backgroundHydrates = new Map<string, Promise<void>>();
  private readonly residentHydrates = new Map<string, Promise<void>>();
  private readonly residentHydrateGenerations = new Map<string, number>();
  private readonly pendingHistoryPrefetches = new Map<string, PendingHistoryPrefetch>();
  private readonly deferredWork = new Map<string, DeferredWorkHandle>();
  private readonly invalidationGenerations = new Map<string, number>();
  private readonly activeHydrationWaiters = new Set<() => void>();
  /**
   * Threads whose last refresh kept the transcript as it was because the page could not be joined
   * to the resident rows. Their resident and cached copies are stale, so the next load fetches
   * instead of restoring. `lastHydratedAt` cannot say this: auxiliary hydration advances it too.
   */
  private readonly unreconciledRefreshes = new Set<string>();

  constructor(private readonly deps: ThreadHydratorDeps) {
    this.auxiliaryHydrator = new AuxiliaryHydrator({
      getTransport: deps.getTransport,
      getState: deps.getState,
      setState: deps.setState,
      getWorkspaceThread: deps.getWorkspaceThread,
      getTasksForThread: deps.getTasksForThread,
      setTasksForThread: deps.setTasksForThread,
      addPlanForThread: deps.addPlanForThread,
      reconcilePlanQuestions: deps.reconcilePlanQuestions,
      getPlanQuestionsRevision: deps.getPlanQuestionsRevision,
      setPlanCommentsForThread: deps.setPlanCommentsForThread,
      beginPendingImplementRead: deps.beginPendingImplementRead,
      shallowEqualBy: deps.shallowEqualBy,
      coerceTaskStatus: deps.coerceTaskStatus,
    }, () => this.owner);
  }

  private get owner(): ConversationHydratorOwner {
    return this.hydrationOwner ??= conversationHydration().openHydratorOwner();
  }

  /** Retire this hydrator without allowing held transport responses to apply. */
  dispose(): void {
    this.owner.close();
  }

  private transport(): ThreadHydratorTransport {
    return this.deps.getTransport();
  }

  /**
   * Load a thread's in-memory record.
   * Active mode commits to the live store; background mode writes the cache only.
   */
  async hydrate(
    threadId: string,
    mode: HydrateMode,
    opts?: ThreadHydratorOptions,
  ): Promise<void> {
    await this.owner.run(
      () => mode === "background" ? this.hydrateBackground(threadId) : this.hydrateActive(threadId, opts),
      () => {},
      (error) => { if (mode === "active") this.failFetchCommit(threadId, error); },
    );
  }

  /** Hydrate a leased transcript without changing selected workspace state. */
  async hydrateResident(threadId: string, opts: DisplayHydrationOptions): Promise<void> {
    await this.owner.run(() => this.hydrateResidentOwned(threadId, opts), () => {});
  }

  private async hydrateResidentOwned(threadId: string, opts: DisplayHydrationOptions): Promise<void> {
    if (!opts.isCurrent()) return;
    if (await this.awaitResidentHydration(threadId, opts)) return;
    if (this.owner.closed) return;
    if (this.restoreResidentContent(threadId, opts)) return;
    await this.startResidentHydration(threadId, opts);
  }

  private async awaitResidentHydration(threadId: string, opts: DisplayHydrationOptions): Promise<boolean> {
    const existing = this.residentHydrates.get(threadId);
    if (!existing || opts.force) return false;
    await existing;
    if (this.owner.closed) return true;
    if (this.residentHydrateGenerations.get(threadId) !== opts.generation && opts.isCurrent()) {
      await this.hydrateResident(threadId, opts);
    }
    return true;
  }

  private restoreResidentContent(threadId: string, opts: DisplayHydrationOptions): boolean {
    const resident = this.deps.getState().records.get(threadId);
    if (!this.mayRestore(threadId, opts)) return false;
    if (resident && hasResidentContent(resident) && hasCommittedWindow(resident)) {
      this.synchronizeConversation(threadId);
      this.prefetchVisibleNarrative(threadId);
      return true;
    }
    const cached = getCachedRecord(threadId);
    if (!cached || !hasCommittedWindow(cached)) return false;
    if (!opts.isCurrent()) return true;
    this.restoreFromCache(threadId, this.compactCachedRecordForRestore(threadId, cached), {
      bumpLoadEpoch: true,
      select: false,
    });
    this.synchronizeConversation(threadId);
    this.prefetchVisibleNarrative(threadId);
    return true;
  }

  private async startResidentHydration(threadId: string, opts: DisplayHydrationOptions): Promise<void> {
    const hydration = this.fetchResidentAndCommit(threadId, opts).finally(() => {
      if (this.owner.closed) return;
      if (this.residentHydrates.get(threadId) === hydration) {
        this.residentHydrates.delete(threadId);
        this.residentHydrateGenerations.delete(threadId);
      }
      this.pruneInvalidationGeneration(threadId);
    });
    this.residentHydrates.set(threadId, hydration);
    this.residentHydrateGenerations.set(threadId, opts.generation);
    await hydration;
  }

  /** Finalize a released display transcript and prevent late responses from restoring it. */
  releaseResident(threadId: string, generation: number, isCurrent: () => boolean): void {
    if (isCurrent()) return;
    const activeGeneration = this.residentHydrateGenerations.get(threadId);
    if (activeGeneration !== undefined && activeGeneration !== generation) return;
    this.cancelDeferredForThread(threadId);
    this.invalidationGenerations.set(
      threadId,
      (this.invalidationGenerations.get(threadId) ?? 0) + 1,
    );
    const state = this.deps.getState();
    const record = state.records.get(threadId);
    if (record) cacheRecord(threadId, projectConversationCacheState(record));
    this.deps.setState((latest: ThreadHydratorWriteState) => {
      if (latest.currentThreadId === threadId || this.deps.isDisplayConversationVisible?.(threadId)) {
        return {};
      }
      return { records: deleteThreadRecord(latest.records, threadId) };
    });
    void generation;
  }

  /** Fetch and commit one leased transcript while preserving the selected parent. */
  private async fetchResidentAndCommit(
    threadId: string,
    opts: DisplayHydrationOptions,
  ): Promise<void> {
    const stateBeforeLoad = this.deps.getState();
    const currentBeforeLoad = getThreadRecord(stateBeforeLoad.records, threadId);
    const expectedEpoch = currentBeforeLoad.loadEpoch + 1;
    const expectedInvalidationGeneration = this.invalidationGenerations.get(threadId) ?? 0;
    const hasContent = hasResidentContent(currentBeforeLoad);
    this.deps.setState((state: ThreadHydratorWriteState) => {
      if (!opts.isCurrent()) return {};
      return {
        records: patchThreadRecord(state.records, threadId, {
          ...(hasContent ? {} : { loading: true }),
          error: null,
          loadEpoch: expectedEpoch,
          settings: this.deps.getWorkspaceThreadSettings(threadId),
        }),
      };
    });

    await this.owner.run(async () => {
      const tail = await this.transport().loadConversationPage(threadId, MESSAGE_FETCH_SIZE);
      if (this.owner.closed) return;
      return this.extendTailOverResidentRows(threadId, tail);
    }, (covering) => {
      if (!covering) return;
      const { page, residentRowsBelowUnread } = covering;
      const stateAtCommit = this.deps.getState();
      const currentAtCommit = getThreadRecord(stateAtCommit.records, threadId);
      if (
        !opts.isCurrent()
        || currentAtCommit.loadEpoch !== expectedEpoch
        || (this.invalidationGenerations.get(threadId) ?? 0) !== expectedInvalidationGeneration
      ) return;

      const patch = snapshotBuilder.build({
        messages: page.messages,
        sessionNotices: page.sessionNotices,
        hasMore: page.hasMore,
        answeredPlanMessageIds: page.answeredPlanMessageIds,
        turnFileEvidence: page.turnFileEvidence,
      });
      const outcome: { merged?: MergedServerWindow } = {};
      this.deps.setState((state: ThreadHydratorWriteState) => {
        if (!opts.isCurrent()) return {};
        const current = getThreadRecord(state.records, threadId);
        if (
          current.loadEpoch !== expectedEpoch
          || (this.invalidationGenerations.get(threadId) ?? 0) !== expectedInvalidationGeneration
        ) return {};
        const fetchedConversation = projectConversationCacheState({
          ...createEmptyThreadRecord(),
          ...patch,
          narrativeByMessage: page.narrativeByMessage,
        });
        outcome.merged = mergeFetchedServerWindow(current, fetchedConversation, {
          snapshot: residentSnapshot(currentBeforeLoad),
          preferResidentNotices: hasNoticeCollectionChanged(current, noticeCollectionSnapshot(currentBeforeLoad)),
          residentRowsBelowUnread,
        });
        const { settledFileEffectSummary, ...conversationFields } = outcome.merged.conversation;
        return {
          records: patchThreadRecord(state.records, threadId, {
            ...conversationFields,
            ...(!current.fileEffectTurnId && settledFileEffectSummary
              ? { fileEffectSummary: settledFileEffectSummary }
              : {}),
            loading: false,
            isLoadingMore: false,
            isLoadingNewer: false,
            lastHydratedAt: Date.now(),
            settings: this.deps.getWorkspaceThreadSettings(threadId),
          }),
        };
      });
      this.settleRefresh(threadId, outcome.merged);
      const committed = this.deps.getState().records.get(threadId);
      if (committed && opts.isCurrent()) {
        this.synchronizeConversation(threadId);
        this.prefetchVisibleNarrative(threadId);
      }
    }, (error) => {
      if (opts.isCurrent()) this.failResidentFetch(threadId, expectedEpoch, error);
    });
  }

  private failResidentFetch(threadId: string, expectedEpoch: number, error: unknown): void {
    // A reply from a replaced replay generation is obsolete, not a failed refresh.
    if (error instanceof ReplayGenerationChangedError) return;
    this.deps.setState((state: ThreadHydratorWriteState) => {
      const current = getThreadRecord(state.records, threadId);
      if (current.loadEpoch !== expectedEpoch) return {};
      return {
        records: patchThreadRecord(state.records, threadId, {
          error: String(error),
          errorSource: "load",
          loading: false,
        }),
      };
    });
  }

  /** Return whether any active transcript hydration is currently in flight. */
  isActiveHydrationInFlight(): boolean {
    return this.activeHydrates.size > 0;
  }

  private notifyActiveHydrationSettled(): void {
    if (this.isActiveHydrationInFlight()) return;
    const waiters = [...this.activeHydrationWaiters];
    this.activeHydrationWaiters.clear();
    for (const waiter of waiters) waiter();
  }

  private waitForActiveHydration(maxDelayMs = ACTIVE_HYDRATION_MAX_DELAY_MS): Promise<void> {
    if (!this.isActiveHydrationInFlight()) return Promise.resolve();
    return this.owner.wait(this.activeHydrationWaiters, maxDelayMs);
  }

  private cancelDeferredForThread(threadId: string): void {
    for (const [key, handle] of this.deferredWork) {
      if (key === threadId || key.startsWith(`${threadId}:`)) {
        handle.cancel();
        this.deferredWork.delete(key);
      }
    }
  }

  /** Retain an inactive resident transcript through the bounded conversation cache. */
  retainInactiveConversation(threadId: string, settledExecutionId?: string): void {
    const state = this.deps.getState();
    if (state.currentThreadId === threadId) return;
    const record = state.records.get(threadId);
    if (!record) return;
    cacheRecord(threadId, projectConversationCacheState(record));
    if (settledExecutionId && record.turnExecutionId === settledExecutionId
      && !state.runningThreadIds.has(threadId)) {
      this.retireInactiveRecord(threadId, false);
    }
  }

  /** Apply cache pressure and project a critically trimmed active window into live state. */
  applyMemoryPressure(level: "warning" | "critical"): void {
    const state = this.deps.getState();
    for (const threadId of state.runningThreadIds) {
      if (threadId === state.currentThreadId || this.deps.isDisplayConversationVisible?.(threadId)) continue;
      const record = state.records.get(threadId);
      if (!record) continue;
      const tail = compactConversationTail(projectConversationCacheState(record));
      this.deps.setState(state => ({
        records: patchThreadRecord(state.records, threadId, { ...tail, narrativeByMessage: {} }),
      }));
    }
    const activeThreadId = this.deps.getState().currentThreadId;
    if (activeThreadId) {
      const activeRecord = getThreadRecord(this.deps.getState().records, activeThreadId);
      cacheRecord(activeThreadId, projectConversationCacheState(activeRecord));
    }
    const result = applyCacheMemoryPressure(level);
    if (!activeThreadId || !result.activeTrimmed) return;
    const bounded = getCachedRecord(activeThreadId);
    if (bounded) this.restoreFromCache(activeThreadId, bounded, { bumpLoadEpoch: false });
  }

  /** Discard a stale cached conversation before an authoritative mutation. */
  invalidateConversation(threadId: string): void {
    this.cancelDeferredForThread(threadId);
    if (
      this.activeHydrates.has(threadId)
      || this.backgroundHydrates.has(threadId)
      || this.residentHydrates.has(threadId)
    ) {
      this.invalidationGenerations.set(
        threadId,
        (this.invalidationGenerations.get(threadId) ?? 0) + 1,
      );
    }
    evictCachedRecord(threadId);
    this.deps.setState((state: ThreadHydratorWriteState) => {
      if (!state.records.has(threadId)) return {};
      return {
        records: patchThreadRecord(state.records, threadId, (record) => ({
          loading: false,
          isLoadingMore: false,
          isLoadingNewer: false,
          loadEpoch: record.loadEpoch + 1,
        })),
      };
    });
  }

  private pruneInvalidationGeneration(threadId: string): void {
    if (
      !this.activeHydrates.has(threadId)
      && !this.backgroundHydrates.has(threadId)
      && !this.residentHydrates.has(threadId)
    ) {
      this.invalidationGenerations.delete(threadId);
    }
  }

  /** Synchronize the current resident conversation into its bounded cache entry. */
  synchronizeConversation(threadId: string): void {
    const record = this.deps.getState().records.get(threadId);
    if (record) cacheRecord(threadId, projectConversationCacheState(record));
  }

  /**
   * Warm persisted narrative detail for the tail a display is about to paint.
   * Without this, a thread switch renders each assistant response first and
   * pops its reasoning/tool rows in above it once the visible-row fetch lands.
   * Running threads are skipped: their newest turn's detail is still being
   * persisted and the volatile timeline already covers it. The loader skips rows
   * whose detail is loaded, unless a refresh marked that detail stale.
   */
  private prefetchVisibleNarrative(threadId: string): void {
    const state = this.deps.getState();
    const isDisplayed =
      state.currentThreadId === threadId
      || this.deps.isDisplayConversationVisible?.(threadId) === true;
    if (!isDisplayed || state.runningThreadIds.has(threadId)) return;
    const record = state.records.get(threadId);
    if (!record) return;
    for (const message of record.messages.slice(-NARRATIVE_PREFETCH_TAIL_MESSAGES)) {
      if (message.role !== "assistant" || message.is_internal) continue;
      if (record.narrativeByMessage[message.id]) continue;
      void this.deps.loadNarrativeForMessage(message.id, threadId);
    }
  }

  /** True when a load may show resident or cached rows instead of fetching. */
  private mayRestore(threadId: string, opts: { force?: boolean } | undefined): boolean {
    return !opts?.force && !this.unreconciledRefreshes.has(threadId);
  }

  /**
   * Follow up on a committed refresh. One that could not reconcile leaves the thread to be fetched
   * by its next load.
   */
  private settleRefresh(threadId: string, merged: MergedServerWindow | undefined): void {
    if (!merged) return;
    if (!merged.reconciled) {
      this.unreconciledRefreshes.add(threadId);
      return;
    }
    this.unreconciledRefreshes.delete(threadId);
  }

  /** Merge delayed file metadata only when the current cache still retains those messages. */
  mergeCachedFileChanges(threadId: string, filesChanged: Record<string, string[]>): void {
    const cached = getCachedRecord(threadId);
    if (!cached) return;
    const retainedMessageIds = new Set(cached.messages.map((message) => message.id));
    const retainedChanges = Object.fromEntries(
      Object.entries(filesChanged).filter(([messageId]) => retainedMessageIds.has(messageId)),
    );
    if (Object.keys(retainedChanges).length === 0) return;
    cacheRecord(threadId, {
      ...cached,
      persistedFilesChanged: { ...cached.persistedFilesChanged, ...retainedChanges },
    });
  }

  /** Consume a warmed older-history page through the conversation cache. */
  takePrefetchedHistoryPage(
    identity: ConversationOlderPageIdentity,
  ): ConversationOlderPage | undefined {
    return takePrefetchedHistoryPage(identity);
  }

  /** Retire the selected conversation when no thread remains active. */
  deactivate(): void {
    const threadId = this.deps.getState().currentThreadId;
    if (!threadId) return;

    this.deps.flushPendingTextDeltas();
    const hadActiveHydrate = this.activeHydrates.has(threadId);
    this.deps.setState((state: ThreadHydratorWriteState) => {
      if (state.currentThreadId !== threadId) return {};
      return {
        records: patchThreadRecord(state.records, threadId, (record) => ({
          loading: false,
          isLoadingMore: false,
          isLoadingNewer: false,
          loadEpoch: record.loadEpoch + 1,
        })),
        currentThreadId: null,
      };
    });
    this.retireInactiveRecord(threadId, hadActiveHydrate);
  }

  /** Speculative cache warm on sidebar hover — no live-store mutation. */
  private async hydrateBackground(threadId: string): Promise<void> {
    if (hasCachedRecord(threadId)) return;

    const active = this.activeHydrates.get(threadId);
    if (active) {
      await active;
      return;
    }

    const inFlight = this.backgroundHydrates.get(threadId);
    if (inFlight) {
      await inFlight;
      return;
    }

    if (this.isActiveHydrationInFlight()) {
      await this.waitForActiveHydration();
      if (this.owner.closed) return;
      if (hasCachedRecord(threadId)) return;
      const activeAfterWait = this.activeHydrates.get(threadId);
      if (activeAfterWait) {
        await activeAfterWait;
        return;
      }
      const backgroundAfterWait = this.backgroundHydrates.get(threadId);
      if (backgroundAfterWait) {
        await backgroundAfterWait;
        return;
      }
    }

    const hydrate = this.fetchAndCacheBackground(threadId).finally(() => {
      if (this.owner.closed) return;
      if (this.backgroundHydrates.get(threadId) === hydrate) {
        this.backgroundHydrates.delete(threadId);
      }
      this.pruneInvalidationGeneration(threadId);
    });
    this.backgroundHydrates.set(threadId, hydrate);
    await hydrate;
  }

  /** Cache-only fetch used by sidebar hover prefetches. */
  private async fetchAndCacheBackground(threadId: string): Promise<void> {
    const noticeStateBeforeFetch = noticeCollectionSnapshot(this.deps.getState().records.get(threadId));
    try {
      const workspaceThread = this.deps.getWorkspaceThread(threadId);
      const shouldFetchSnapshots = workspaceThread?.has_file_changes !== false;

      const [pageResult, snapshots] = await Promise.all([
        this.transport().loadConversationPage(threadId, MESSAGE_FETCH_SIZE),
        shouldFetchSnapshots
          ? this.transport().listSnapshots(threadId).catch(() => [] as Awaited<ReturnType<ThreadHydratorTransport["listSnapshots"]>>)
        : Promise.resolve([] as Awaited<ReturnType<ThreadHydratorTransport["listSnapshots"]>>),
      ]);
      if (this.owner.closed) return;
      const tailPage = pageResult;
      const patch = snapshotBuilder.build({
        messages: tailPage.messages,
        sessionNotices: tailPage.sessionNotices,
        hasMore: tailPage.hasMore,
        answeredPlanMessageIds: tailPage.answeredPlanMessageIds,
        snapshots,
        turnFileEvidence: tailPage.turnFileEvidence,
      });

      const record: ThreadRecord = {
        ...createEmptyThreadRecord(),
        ...patch,
        narrativeByMessage: tailPage.narrativeByMessage,
        settings: this.deps.getWorkspaceThreadSettings(threadId),
      };
      const cachedRecord = projectConversationCacheState(record);
      const resident = this.deps.getState().records.get(threadId);
      if (resident) {
        cacheRecord(threadId, mergeResidentConversationCacheState(resident, cachedRecord, {
          preferResidentNotices: hasNoticeCollectionChanged(resident, noticeStateBeforeFetch),
        }));
        return;
      }
      if (hasCachedRecord(threadId)) return;

      cacheRecord(threadId, cachedRecord);
    } catch {
      // Background prefetch is speculative; swallow errors silently.
    }
  }

  /** Active-thread load invoked from ChatView and workspaceStore. */
  private async hydrateActive(threadId: string, opts?: ThreadHydratorOptions): Promise<void> {
    const residentContent = this.prepareActiveThreadSelection(threadId);
    const inFlight = this.activeHydrates.get(threadId);
    // An invalidated hydrate discards its page, so joining it would leave the thread without history.
    // Reconnect recovery for a running thread invalidates and then refreshes during the first load.
    if (inFlight && this.activeHydrateGenerations.get(inFlight) === (this.invalidationGenerations.get(threadId) ?? 0)) {
      await this.joinActiveHydration(threadId, opts, residentContent, inFlight);
      return;
    }
    if (this.restoreActiveCache(threadId, opts)) return;
    if (this.refreshRunningResident(threadId, opts, residentContent)) return;
    if (this.deps.getState().runningThreadIds.has(threadId)) recordRunningFetchRequired(threadId);
    await this.startActiveHydration(threadId, opts, residentContent);
  }

  private prepareActiveThreadSelection(threadId: string): boolean {
    const outgoingThreadId = this.deps.getState().currentThreadId;
    if (outgoingThreadId && outgoingThreadId !== threadId) {
      this.cancelDeferredForThread(outgoingThreadId);
    }
    const outgoingHydrate = outgoingThreadId
      ? this.activeHydrates.get(outgoingThreadId)
      : undefined;
    queueMicrotask(() => {
      if (!this.owner.closed) this.deps.flushPendingTextDeltas();
    });
    // React records the outgoing viewport in a layout effect. Retiring on the
    // next frame lets that posture choose full-history or compact-tail caching.
    const retireOutgoingRecord = () => {
      if (outgoingThreadId && outgoingThreadId !== threadId) {
        this.retireInactiveRecord(outgoingThreadId, outgoingHydrate != null);
      }
    };
    this.owner.retireAfterPaint(retireOutgoingRecord);

    const resident = this.deps.getState().records.get(threadId);
    const residentContent = resident != null && hasResidentContent(resident);
    if (residentContent && this.deps.getState().runningThreadIds.has(threadId)) {
      recordRunningResidentHit(threadId);
    }
    return residentContent;
  }

  private async joinActiveHydration(
    threadId: string,
    opts: ThreadHydratorOptions | undefined,
    residentContent: boolean,
    inFlight: Promise<void>,
  ): Promise<void> {
    this.selectInFlightLayer(threadId, residentContent);
    await inFlight;
    if (this.owner.closed) return;
    const state = this.deps.getState();
    const current = getThreadRecord(state.records, threadId);
    if (state.currentThreadId === threadId && current.loading && !hasCachedRecord(threadId)) {
      await this.hydrateActive(threadId, opts);
    }
  }

  private restoreActiveCache(threadId: string, opts: ThreadHydratorOptions | undefined): boolean {
    const resident = this.deps.getState().records.get(threadId);
    // Pressure may evict the cache copy while a mounted transcript still owns its window.
    const cached = getCachedRecord(threadId) ?? (
      resident && this.deps.isDisplayConversationVisible?.(threadId)
        ? projectConversationCacheState(resident)
        : undefined
    );
    if (!cached || !this.mayRestore(threadId, opts) || !hasCommittedWindow(cached)) return false;
    this.restoreCachedActive(threadId, resident ? mergeResidentConversationCacheState(resident, cached) : cached, opts);
    return true;
  }

  private refreshRunningResident(threadId: string, opts: ThreadHydratorOptions | undefined, residentContent: boolean): boolean {
    if (!residentContent) return false;
    this.activateResidentLayer(threadId);
    if (!this.deps.getState().runningThreadIds.has(threadId) || !this.mayRestore(threadId, opts)) return false;
    // Records built only from live events (e.g. canonical replay of an orphaned
    // running turn after reload) have no committed history window; skipping the
    // fetch would leave hasMoreMessages false and older pages unreachable.
    const record = getThreadRecord(this.deps.getState().records, threadId);
    if (!hasCommittedWindow(record)) return false;
    const expectedEpoch = getThreadRecord(this.deps.getState().records, threadId).loadEpoch;
    this.synchronizeConversation(threadId);
    void this.owner.run(() => this.refreshThreadGoal(threadId, expectedEpoch), () => {});
    this.scheduleAuxiliaryHydration(threadId, expectedEpoch, {
      freshnessTtlMs: HYDRATION_TTL_MS,
      force: opts?.force ?? false,
      commitFileChangesToStore: true,
      expectedLoadEpoch: expectedEpoch,
    });
    return true;
  }

  private async startActiveHydration(threadId: string, opts: ThreadHydratorOptions | undefined, residentContent: boolean): Promise<void> {
    const hydrate = this.fetchActiveReusingBackground(threadId, opts, residentContent).finally(() => {
      if (this.owner.closed) return;
      if (this.activeHydrates.get(threadId) === hydrate) {
        this.activeHydrates.delete(threadId);
        this.discardInactiveLoadingRecord(threadId);
        this.notifyActiveHydrationSettled();
      }
      this.pruneInvalidationGeneration(threadId);
    });
    this.activeHydrates.set(threadId, hydrate);
    this.activeHydrateGenerations.set(hydrate, this.invalidationGenerations.get(threadId) ?? 0);
    await hydrate;
  }

  /** Move an inactive transcript under the bounded LRU and compact tail readers. */
  private retireInactiveRecord(threadId: string, hadActiveHydrate: boolean): void {
    const state = this.deps.getState();
    if (state.currentThreadId === threadId) return;
    if (this.deps.isDisplayConversationVisible?.(threadId)) return;
    const resident = state.records.get(threadId);
    if (!resident) return;
    if (
      !hasResidentContent(resident)
      && (hadActiveHydrate || this.activeHydrates.has(threadId))
    ) return;

    const cached = this.compactCachedRecordForRestore(
      threadId,
      projectConversationCacheState(resident),
    );
    cacheRecord(threadId, cached);
    this.deps.setState((latest: ThreadHydratorWriteState) => {
      if (latest.currentThreadId === threadId) return {};
      if (latest.runningThreadIds.has(threadId)) {
        return {
          records: patchThreadRecord(latest.records, threadId, compactConversationTail(cached)),
        };
      }
      return {
        records: deleteThreadRecord(latest.records, threadId),
      };
    });
  }

  /** Remove an inactive empty loading shell after its hydrate result was discarded. */
  private discardInactiveLoadingRecord(threadId: string): void {
    this.deps.setState((state: ThreadHydratorWriteState) => {
      if (state.currentThreadId === threadId) return {};
      const resident = state.records.get(threadId);
      if (!resident || hasResidentContent(resident)) return {};
      return { records: deleteThreadRecord(state.records, threadId) };
    });
  }

  /** Makes a retained thread record visible while an existing background fetch settles. */
  private activateResidentLayer(threadId: string): void {
    this.deps.setState((state: ThreadHydratorWriteState) => {
      const current = getThreadRecord(state.records, threadId);
      return {
        records: patchThreadRecord(state.records, threadId, {
          loading: false,
          error: null,
          isLoadingMore: false,
          isLoadingNewer: false,
          loadEpoch: current.loadEpoch + 1,
          settings: this.deps.getWorkspaceThreadSettings(threadId),
        }),
        currentThreadId: threadId,
      };
    });
  }

  /** Active-thread cache miss path, reusing hover prefetches when available. */
  private async fetchActiveReusingBackground(
    threadId: string,
    opts?: ThreadHydratorOptions,
    hasResidentContent = false,
  ): Promise<void> {
    const residentFetchOptions = residentActiveFetchOptions(hasResidentContent);
    const background = this.backgroundHydrates.get(threadId);
    if (background) return this.reuseBackgroundHydration(threadId, opts, hasResidentContent, residentFetchOptions, background);
    await this.fetchAndCommit(threadId, opts, residentFetchOptions);
  }

  private async reuseBackgroundHydration(
    threadId: string,
    opts: ThreadHydratorOptions | undefined,
    hasResidentContent: boolean,
    residentFetchOptions: { skipPrepare: true; fetchLimit: number; prefetchEarlierHistory: true } | undefined,
    background: Promise<void>,
  ): Promise<void> {
    if (!hasResidentContent) this.selectInFlightLayer(threadId, false);
    await background;
    if (this.owner.closed) return;
    if (this.deps.getState().currentThreadId !== threadId) return;
    if (!this.mayRestore(threadId, opts)) return this.fetchAndCommit(threadId, opts, residentFetchOptions ?? { skipPrepare: true });
    const cached = getCachedRecord(threadId);
    if (!cached) return this.fetchAndCommit(threadId, opts, { skipPrepare: true });
    const resident = this.deps.getState().records.get(threadId);
    this.restoreCachedActive(threadId, resident ? mergeResidentConversationCacheState(resident, cached) : cached, opts, { bumpLoadEpoch: false });
  }

  /** Makes an already-loading thread current without invalidating its request epoch. */
  private selectInFlightLayer(threadId: string, hasResidentContent: boolean): void {
    this.deps.setState((state: ThreadHydratorWriteState) => ({
      records: patchThreadRecord(state.records, threadId, {
        loading: !hasResidentContent,
        error: null,
        settings: this.deps.getWorkspaceThreadSettings(threadId),
      }),
      currentThreadId: threadId,
    }));
  }

  /** Restore cached data to the active store and refresh auxiliary data. */
  private restoreCachedActive(
    threadId: string,
    cached: ConversationCacheState,
    opts?: ThreadHydratorOptions,
    restoreOpts?: { bumpLoadEpoch?: boolean },
  ): void {
    const renderableCachedRecord = this.compactCachedRecordForRestore(threadId, cached);
    this.restoreFromCache(threadId, renderableCachedRecord, restoreOpts);
    recordThreadCommit(threadId, "cache-restore");
    const expectedEpoch = getThreadRecord(this.deps.getState().records, threadId).loadEpoch;
    void this.owner.run(() => this.refreshThreadGoal(threadId, expectedEpoch), () => {});
    this.scheduleAuxiliaryHydration(threadId, expectedEpoch, {
      freshnessTtlMs: HYDRATION_TTL_MS,
      force: opts?.force,
      commitFileChangesToStore: true,
      expectedLoadEpoch: expectedEpoch,
    });
    if (
      renderableCachedRecord.hasMoreMessages &&
      renderableCachedRecord.messages.length <= MESSAGE_FETCH_SIZE
    ) {
      this.scheduleEarlierHistoryPrefetch(threadId, renderableCachedRecord);
    }
    this.prefetchVisibleNarrative(threadId);
  }

  /** Run auxiliary fanout after the first paint, unless this selection is superseded. */
  private scheduleAuxiliaryHydration(
    threadId: string,
    expectedEpoch: number,
    options: Parameters<AuxiliaryHydrator["hydrate"]>[1],
  ): void {
    this.deferredWork.get(threadId)?.cancel();
    let cancelled = false;
    let waitingForActive = false;
    let cancelWait: (() => void) | undefined;
    let resume: (() => void) | undefined;
    const startedAt = Date.now();
    const run = (allowActive = false) => {
      if (cancelled) return;
      if (!allowActive && this.isActiveHydrationInFlight()) {
        if (waitingForActive) return;
        waitingForActive = true;
        resume = () => run(false);
        this.activeHydrationWaiters.add(resume);
        cancelWait = this.owner.delay(
          Math.max(0, ACTIVE_HYDRATION_MAX_DELAY_MS - (Date.now() - startedAt)),
          () => run(true),
        );
        return;
      }
      waitingForActive = false;
      if (resume) this.activeHydrationWaiters.delete(resume);
      cancelWait?.();
      const state = this.deps.getState();
      const record = getThreadRecord(state.records, threadId);
      if (state.currentThreadId !== threadId || record.loadEpoch !== expectedEpoch) {
        this.deferredWork.delete(threadId);
        return;
      }
      this.auxiliaryHydrator.hydrate(threadId, options);
      this.deferredWork.delete(threadId);
    };
    const initial = this.owner.defer(() => run(), { maxDelayMs: 100 });
    const handle: DeferredWorkHandle = {
      cancel: () => {
        if (cancelled) return;
        cancelled = true;
        initial.cancel();
        if (resume) this.activeHydrationWaiters.delete(resume);
        cancelWait?.();
      },
      get cancelled() {
        return cancelled || initial.cancelled;
      },
    };
    this.deferredWork.set(threadId, handle);
  }

  /** Preserve the loaded window within the cache's message and byte budgets. */
  private compactCachedRecordForRestore(
    threadId: string,
    cached: ConversationCacheState,
  ): ConversationCacheState {
    cacheRecord(threadId, cached);
    // Splitting an already loaded window makes a retained viewport discard and
    // immediately remount its history when its fill effect consumes the prefetch.
    return getCachedRecord(threadId) ?? cached;
  }

  /** Restore cached conversation data without replacing resident live or auxiliary state. */
  private restoreFromCache(
    threadId: string,
    cached: ConversationCacheState,
    opts?: { bumpLoadEpoch?: boolean; select?: boolean },
  ): void {
    this.deps.setState((state: ThreadHydratorWriteState) => {
      const current = getThreadRecord(state.records, threadId);
      const isRunning = state.runningThreadIds.has(threadId);
      const ownsLiveFileEffects = isRunning || current.fileEffectTurnId.length > 0;
      const { settledFileEffectSummary, ...conversation } = cached;
      return {
        records: patchThreadRecord(state.records, threadId, {
          ...conversation,
          ...(!ownsLiveFileEffects && settledFileEffectSummary
            ? { fileEffectSummary: settledFileEffectSummary }
            : {}),
          error: null,
          loading: false,
          loadEpoch: opts?.bumpLoadEpoch === false ? current.loadEpoch : current.loadEpoch + 1,
          isLoadingMore: false,
          isLoadingNewer: false,
          settings: this.deps.getWorkspaceThreadSettings(threadId),
        }),
        ...(opts?.select === false ? {} : { currentThreadId: threadId }),
      };
    });
  }

  /** Apply lookup result semantics to the resident auxiliary record. */
  private applyGoalLookup(
    threadId: string,
    lookup: GoalLookupResult,
    expectedEpoch?: number,
  ): void {
    this.deps.setState((state: ThreadHydratorWriteState) => {
      const current = getThreadRecord(state.records, threadId);
      if (expectedEpoch != null && (
        state.currentThreadId !== threadId
        || current.loadEpoch !== expectedEpoch
      )) {
        return {};
      }
      const goal = resolveGoalLookupGoal(lookup, current.goal);
      return {
        records: patchThreadRecord(state.records, threadId, { goal }),
      };
    });
  }

  /** Merges file-change snapshots only into the load that requested them. */
  private applySnapshots(
    threadId: string,
    snapshots: Awaited<ReturnType<ThreadHydratorTransport["listSnapshots"]>>,
    expectedEpoch: number,
  ): void {
    const fileChanges = SnapshotBuilder.deriveFileChanges(snapshots);
    let applied = false;
    this.deps.setState((state: ThreadHydratorWriteState) => {
      const current = getThreadRecord(state.records, threadId);
      if (state.currentThreadId !== threadId || current.loadEpoch !== expectedEpoch) {
        return {};
      }
      applied = true;
      const ownsLiveFileEffects = current.fileEffectTurnId.length > 0
        || state.runningThreadIds.has(threadId);
      const persistedFilesChanged = withRecordedEvidencePaths(fileChanges.persistedFilesChanged, current);
      return {
        records: patchThreadRecord(state.records, threadId, {
          persistedFilesChanged,
          latestTurnWithChanges: findLatestTurnWithChanges(current.messages, persistedFilesChanged),
          ...(!ownsLiveFileEffects ? { fileEffectSummary: fileChanges.fileEffectSummary } : {}),
        }),
      };
    });

    const cached = getCachedRecord(threadId);
    if (!cached || !applied) return;
    const liveRecord = getThreadRecord(this.deps.getState().records, threadId);
    const ownsLiveFileEffects = liveRecord.fileEffectTurnId.length > 0
      || this.deps.getState().runningThreadIds.has(threadId);
    const cachedFilesChanged = withRecordedEvidencePaths(fileChanges.persistedFilesChanged, cached);
    cacheRecord(threadId, {
      ...cached,
      persistedFilesChanged: cachedFilesChanged,
      latestTurnWithChanges: findLatestTurnWithChanges(cached.messages, cachedFilesChanged),
      ...(!ownsLiveFileEffects
        ? { settledFileEffectSummary: fileChanges.fileEffectSummary }
        : {}),
    });
  }

  /** Refresh one thread's active goal without blocking main hydration. */
  private async refreshThreadGoal(threadId: string, expectedEpoch: number): Promise<void> {
    try {
      const lookup = await this.transport().getThreadGoal(threadId);
      if (this.owner.closed) return;
      this.applyGoalLookup(threadId, lookup, expectedEpoch);
    } catch {
      // Best-effort hydration: message load remains the authoritative error surface.
    }
  }

  /** Prepare the live record for an active-thread load before the RPC settles. */
  private prepareActiveLoad(threadId: string): void {
    const { getState, setState } = this.deps;
    this.deferredWork.get(threadId)?.cancel();
    this.deferredWork.delete(threadId);
    const isRunning = getState().runningThreadIds.has(threadId);

    if (!isRunning) {
      getState().toolCallRecordCache.clear();
      setState((state: ThreadHydratorWriteState) => {
        const current = getThreadRecord(state.records, threadId);
        return {
          records: patchThreadRecord(state.records, threadId, {
            loading: true,
            error: null,
            messages: [],
            persistedToolCallCounts: {},
            persistedFilesChanged: {},
            latestTurnWithChanges: null,
            isLoadingMore: false,
            isLoadingNewer: false,
            loadEpoch: current.loadEpoch + 1,
            streaming: "",
            streamingPreview: "",
            toolCalls: [],
            currentTurnMessageId: "",
            thoughtSegments: [],
            hooks: [],
            approvals: [],
            isCompacting: false,
            agentStartTime: undefined,
            settings: this.deps.getWorkspaceThreadSettings(threadId),
          }),
          currentThreadId: threadId,
        };
      });
      return;
    }

    setState((state: ThreadHydratorWriteState) => {
      const current = getThreadRecord(state.records, threadId);
      return {
        records: patchThreadRecord(state.records, threadId, {
          loading: true,
          error: null,
          isLoadingMore: false,
          isLoadingNewer: false,
          loadEpoch: current.loadEpoch + 1,
          settings: this.deps.getWorkspaceThreadSettings(threadId),
        }),
        currentThreadId: threadId,
      };
    });
  }

  /** Cache-miss path: reset volatile state, fetch RPCs, commit, populate cache. */
  private async fetchAndCommit(
    threadId: string,
    opts?: ThreadHydratorOptions,
    commitOpts?: FetchCommitOptions,
  ): Promise<void> {
    const context = this.startFetchCommit(threadId, commitOpts);
    await this.owner.run(async () => {
      const tailLoaded = await this.loadActiveConversation(threadId, commitOpts);
      if (this.owner.closed) return;
      const covering = await this.extendTailOverResidentRows(threadId, tailLoaded.page);
      if (this.owner.closed) return;
      const loaded = { ...tailLoaded, page: covering.page };
      if (!this.fetchedPageCanCommit(threadId, context)) return this.settleDiscardedFetch(threadId, context);
      this.commitFetchedConversation(threadId, covering, context);
      recordThreadCommit(threadId, "network-fetch");
      // Fires concurrently with the tail followup so detail lands as close to
      // first paint as the transport allows.
      this.prefetchVisibleNarrative(threadId);
      this.scheduleFetchedConversationAuxiliaries(threadId, opts, context.epoch);
      const tailFollowupInvalidated = loaded.usedTail && await this.hydrateTailNarrative(threadId, context);
      if (this.owner.closed) return;
      this.cacheFetchedConversation(threadId, context, tailFollowupInvalidated);
      this.applyDeferredFetchResults(threadId, context.epoch, loaded, commitOpts);
    }, () => {}, (error) => this.failFetchCommit(threadId, error));
  }

  private startFetchCommit(threadId: string, options: FetchCommitOptions | undefined): FetchCommitContext {
    if (!options?.skipPrepare) this.prepareActiveLoad(threadId);
    const record = getThreadRecord(this.deps.getState().records, threadId);
    return {
      epoch: record.loadEpoch,
      invalidationGeneration: this.invalidationGenerations.get(threadId) ?? 0,
      conversationRevision: conversationRevision(record),
      ...residentSnapshot(record),
      noticeState: noticeCollectionSnapshot(record),
    };
  }

  private async loadActiveConversation(threadId: string, options: FetchCommitOptions | undefined): Promise<LoadedActiveConversation> {
    const shouldFetchSnapshots = this.deps.getWorkspaceThread(threadId)?.has_file_changes !== false;
    const snapshots = shouldFetchSnapshots
      ? this.transport().listSnapshots(threadId).catch(() => [] as Awaited<ReturnType<ThreadHydratorTransport["listSnapshots"]>>)
      : Promise.resolve([] as Awaited<ReturnType<ThreadHydratorTransport["listSnapshots"]>>);
    const goalLookup = this.transport().getThreadGoal(threadId).catch(() => null);
    const requestedLimit = options?.fetchLimit ?? MESSAGE_FETCH_SIZE;
    const tailLoader = this.transport().loadConversationTail;
    if (tailLoader != null && requestedLimit <= MESSAGE_FETCH_SIZE) {
      // The narrative page must land in the first commit: committing the bare
      // tail paints each response ahead of its reasoning and visibly reorders
      // the transcript. The tail call stays only as a fallback payload.
      const [tailResult, pageResult] = await Promise.allSettled([
        this.loadConversationTail(threadId, requestedLimit, tailLoader),
        this.transport().loadConversationPage(threadId, requestedLimit),
      ]);
      if (pageResult.status === "fulfilled") return { page: pageResult.value, usedTail: false, snapshots, goalLookup };
      if (tailResult.status === "fulfilled") return { page: tailResult.value, usedTail: true, snapshots, goalLookup };
      throw pageResult.reason;
    }
    const page = await this.transport().loadConversationPage(threadId, requestedLimit);
    return { page, usedTail: false, snapshots, goalLookup };
  }

  private async loadConversationTail(
    threadId: string,
    requestedLimit: number,
    loadTail: NonNullable<ThreadHydratorTransport["loadConversationTail"]>,
  ): Promise<ConversationPage> {
    const tail = await loadTail(threadId, Math.min(requestedLimit, MESSAGE_FETCH_SIZE));
    return { messages: normalizeTailMessages(tail), sessionNotices: tail.sessionNotices, hasMore: tail.hasMore, narrativeByMessage: {} };
  }

  private fetchCommitContextMatches(threadId: string, context: FetchCommitContext): boolean {
    const state = this.deps.getState();
    const record = getThreadRecord(state.records, threadId);
    return state.currentThreadId === threadId
      && record.loadEpoch === context.epoch
      && (this.invalidationGenerations.get(threadId) ?? 0) === context.invalidationGeneration
      && conversationRevision(record) === context.conversationRevision;
  }

  /**
   * The page merges into the resident record, so only a change to the resident rows makes it stale.
   * A running turn changes streaming text, tools and narrative faster than a page round trip, and
   * discarding on those would leave a reloaded running thread with no history.
   */
  private fetchedPageCanCommit(threadId: string, context: FetchCommitContext): boolean {
    const state = this.deps.getState();
    const record = getThreadRecord(state.records, threadId);
    return state.currentThreadId === threadId
      && record.loadEpoch === context.epoch
      && (this.invalidationGenerations.get(threadId) ?? 0) === context.invalidationGeneration
      && record.messages === context.messages;
  }

  private settleDiscardedFetch(threadId: string, context: FetchCommitContext): void {
    this.deps.setState((state: ThreadHydratorWriteState) => {
      const current = getThreadRecord(state.records, threadId);
      if (state.currentThreadId !== threadId || current.loadEpoch !== context.epoch) return {};
      return { records: patchThreadRecord(state.records, threadId, { loading: false, isLoadingMore: false, isLoadingNewer: false }) };
    });
  }

  private commitFetchedConversation(threadId: string, { page, residentRowsBelowUnread }: CoveringPage, context: FetchCommitContext): void {
    const patch = snapshotBuilder.build({ messages: page.messages, sessionNotices: page.sessionNotices, hasMore: page.hasMore, answeredPlanMessageIds: page.answeredPlanMessageIds, turnFileEvidence: page.turnFileEvidence });
    const outcome: { merged?: MergedServerWindow } = {};
    this.deps.setState((state: ThreadHydratorWriteState) => {
      const current = getThreadRecord(state.records, threadId);
      const fetchedConversation = projectConversationCacheState({ ...createEmptyThreadRecord(), ...patch, narrativeByMessage: page.narrativeByMessage });
      outcome.merged = mergeFetchedServerWindow(current, fetchedConversation, {
        snapshot: context,
        preferResidentNotices: hasNoticeCollectionChanged(current, context.noticeState),
        residentRowsBelowUnread,
      });
      const { settledFileEffectSummary, ...conversationFields } = outcome.merged.conversation;
      return {
        records: patchThreadRecord(state.records, threadId, {
          ...conversationFields,
          ...this.committedFileEffectSummary(current, state, threadId, settledFileEffectSummary),
          loading: false,
          isLoadingMore: false,
          isLoadingNewer: false,
          lastHydratedAt: Date.now(),
          settings: this.deps.getWorkspaceThreadSettings(threadId),
        }),
      };
    });
    this.settleRefresh(threadId, outcome.merged);
  }

  private committedFileEffectSummary(
    current: ThreadRecord,
    state: ThreadHydratorWriteState,
    threadId: string,
    settledSummary: ConversationCacheState["settledFileEffectSummary"],
  ): Partial<ThreadRecord> {
    const ownsLiveEffects = current.fileEffectTurnId.length > 0 || state.runningThreadIds.has(threadId);
    if (ownsLiveEffects) return { fileEffectSummary: current.fileEffectSummary };
    return settledSummary ? { fileEffectSummary: settledSummary } : {};
  }

  private scheduleFetchedConversationAuxiliaries(threadId: string, opts: ThreadHydratorOptions | undefined, epoch: number): void {
    this.scheduleAuxiliaryHydration(threadId, epoch, {
      freshnessTtlMs: HYDRATION_TTL_MS,
      force: opts?.force ?? true,
      commitFileChangesToStore: true,
      expectedLoadEpoch: epoch,
      skipFileChangeSnapshots: true,
    });
  }

  private currentFetchCommitContext(threadId: string): FetchCommitContext {
    const record = getThreadRecord(this.deps.getState().records, threadId);
    return { epoch: record.loadEpoch, invalidationGeneration: this.invalidationGenerations.get(threadId) ?? 0, conversationRevision: conversationRevision(record), ...residentSnapshot(record), noticeState: noticeCollectionSnapshot(record) };
  }

  private async hydrateTailNarrative(threadId: string, context: FetchCommitContext): Promise<boolean> {
    const tailContext = this.currentFetchCommitContext(threadId);
    if (tailContext.epoch !== context.epoch || tailContext.invalidationGeneration !== context.invalidationGeneration) return true;
    try {
      const narrativePage = await this.transport().loadConversationPage(threadId, MESSAGE_FETCH_SIZE);
      if (this.owner.closed) return true;
      if (!this.fetchCommitContextMatches(threadId, tailContext)) return true;
      this.commitTailNarrative(threadId, tailContext, narrativePage);
      return false;
    } catch {
      return !this.fetchCommitContextMatches(threadId, tailContext);
    }
  }

  private commitTailNarrative(threadId: string, context: FetchCommitContext, page: ConversationPage): void {
    this.deps.setState((state: ThreadHydratorWriteState) => {
      const current = getThreadRecord(state.records, threadId);
      if (!this.fetchCommitContextMatches(threadId, context)) return {};
      const retained = new Set(current.messages.map((message) => message.id));
      return {
        records: patchThreadRecord(state.records, threadId, {
          // Merge over resident detail: the followup page may omit narrative for
          // messages the visible-tail prefetch just warmed.
          narrativeByMessage: {
            ...current.narrativeByMessage,
            ...Object.fromEntries(Object.entries(page.narrativeByMessage).filter(([id]) => retained.has(id))),
          },
          answeredPlanMessageIds: new Set((page.answeredPlanMessageIds ?? []).filter((id) => retained.has(id))),
        }),
      };
    });
  }

  private cacheFetchedConversation(threadId: string, context: FetchCommitContext, tailFollowupInvalidated: boolean): void {
    const state = this.deps.getState();
    const record = getThreadRecord(state.records, threadId);
    if (tailFollowupInvalidated || state.currentThreadId !== threadId || record.loadEpoch !== context.epoch || (this.invalidationGenerations.get(threadId) ?? 0) !== context.invalidationGeneration) return;
    cacheRecord(threadId, projectConversationCacheState(record));
  }

  private applyDeferredFetchResults(threadId: string, epoch: number, loaded: LoadedActiveConversation, options: FetchCommitOptions | undefined): void {
    void this.owner.run(() => loaded.snapshots, (snapshots) => this.applySnapshots(threadId, snapshots, epoch));
    void this.owner.run(() => loaded.goalLookup, (goalLookup) => {
      if (goalLookup) this.applyGoalLookup(threadId, goalLookup, epoch);
    });
    // The merge can keep resident rows older than the page, and scrolling up asks for the page
    // below the oldest kept row, so warm that page rather than the one below the fetched page.
    if (options?.prefetchEarlierHistory !== false) {
      this.scheduleEarlierHistoryPrefetch(threadId, getThreadRecord(this.deps.getState().records, threadId));
    }
  }

  private failFetchCommit(threadId: string, error: unknown): void {
    // The new replay generation reloads this thread itself; a banner here would sit over its transcript.
    if (error instanceof ReplayGenerationChangedError) return;
    if (this.deps.getState().currentThreadId === threadId) {
      this.deps.setState((state: ThreadHydratorWriteState) => ({
        records: patchThreadRecord(state.records, threadId, { error: String(error), errorSource: "load", loading: false }),
      }));
    }
    evictCachedRecord(threadId);
  }

  /** Defers older history until the browser has had a chance to paint the tail. */
  private scheduleEarlierHistoryPrefetch(
    threadId: string,
    page: Pick<ThreadRecord, "messages"> & { hasMore?: boolean; hasMoreMessages?: boolean },
  ): void {
    if (!(page.hasMore ?? page.hasMoreMessages) || page.messages.length === 0) return;
    const before = page.messages[0].sequence;
    if (hasPrefetchedHistoryPage(threadId, before)) return;
    const epoch = getThreadRecord(this.deps.getState().records, threadId).loadEpoch;
    const prefetchKey = `${threadId}:${before}`;
    let cancelled = false;
    const start = async () => {
      if (cancelled) return;
      await this.waitForActiveHydration();
      if (cancelled || this.owner.closed) return;
      const state = this.deps.getState();
      if (state.currentThreadId !== threadId) return;
      const record = getThreadRecord(state.records, threadId);
      if (record.loadEpoch !== epoch) return;
      const existing = this.pendingHistoryPrefetches.get(prefetchKey);
      if (existing) return;
      const prefetch: PendingHistoryPrefetch = {
        expectedEpoch: epoch,
        expectedRevision: record.conversationRevision,
        promise: Promise.resolve(),
      };
      prefetch.promise = this.prefetchEarlierHistory(
        threadId,
        before,
        prefetch.expectedEpoch,
        prefetch.expectedRevision,
      ).finally(() => {
        if (this.pendingHistoryPrefetches.get(prefetchKey) === prefetch) {
          this.pendingHistoryPrefetches.delete(prefetchKey);
        }
        this.deferredWork.delete(prefetchKey);
      });
      this.pendingHistoryPrefetches.set(prefetchKey, prefetch);
    };
    const initial = this.owner.defer(() => {
      if (!cancelled) void this.owner.run(start, () => {});
    }, { maxDelayMs: 100 });
    const deferred: DeferredWorkHandle = {
      cancel: () => {
        cancelled = true;
        initial.cancel();
      },
      get cancelled() {
        return cancelled || initial.cancelled;
      },
    };
    this.deferredWork.set(prefetchKey, deferred);
  }

  /**
   * A refreshed tail holds only the newest rows, and sequences are sparse, so the tail alone cannot
   * say whether resident server rows below it are still current or whether rows are missing
   * between them. When such rows exist, read the page just below the tail so the committed page
   * covers them. The read is one page; when it does not reach the resident rows, they leave and
   * reload on scroll.
   */
  private async extendTailOverResidentRows(threadId: string, tail: ConversationPage): Promise<CoveringPage> {
    const tailOldest = tail.messages[0]?.sequence;
    if (!tail.hasMore || tailOldest === undefined) return { page: tail, residentRowsBelowUnread: false };
    const record = getThreadRecord(this.deps.getState().records, threadId);
    const hasResidentRowsBelow = record.messages.some(({ serverSequence }) => serverSequence !== undefined && serverSequence < tailOldest);
    if (!hasResidentRowsBelow) return { page: tail, residentRowsBelowUnread: false };
    const request = {
      threadId,
      cursor: { version: 1 as const, beforeSequence: tailOldest },
      direction: "older" as const,
      generation: record.loadEpoch,
      conversationRevision: record.conversationRevision,
      limit: HISTORY_PREFETCH_SIZE,
      maxBytes: CONVERSATION_OLDER_PAGE_MAX_BYTES,
    };
    const older = await this.transport().loadOlderConversationPage(request).catch(() => null);
    if (older && olderPageAnswers(older, request)) return { page: joinOlderPage(older, tail), residentRowsBelowUnread: false };
    console.debug("[threadHydration] Read below the refreshed tail of thread %s failed; resident rows below it stay unless the tail reaches them.", threadId);
    return { page: tail, residentRowsBelowUnread: true };
  }

  /** Cache the older history window without attaching it to live React state. */
  private async prefetchEarlierHistory(
    threadId: string,
    before: number,
    expectedEpoch: number,
    expectedRevision: number,
  ): Promise<void> {
    try {
      const request = {
        threadId,
        cursor: { version: 1 as const, beforeSequence: before },
        direction: "older" as const,
        generation: expectedEpoch,
        conversationRevision: expectedRevision,
        limit: HISTORY_PREFETCH_SIZE,
        maxBytes: CONVERSATION_OLDER_PAGE_MAX_BYTES,
      };
      const page = await this.transport().loadOlderConversationPage(request);
      if (this.owner.closed) return;
      const state = this.deps.getState();
      const current = getThreadRecord(state.records, threadId);
      if (
        state.currentThreadId !== threadId
        || current.loadEpoch !== expectedEpoch
        || current.conversationRevision !== expectedRevision
        || !olderPageAnswers(page, request)
        || page.identity.direction !== request.direction
      ) return;

      cachePrefetchedHistoryPage(threadId, before, {
        ...page, messages: page.messages.map((message) => ({ ...message, serverSequence: message.sequence })),
      });
    } catch {
      // The visible tail is complete; older history remains available on scroll.
    }
  }

}

/** Module-scoped hydrator instance registered by threadStore at init. */
let registeredHydrator: ThreadHydrator | null = null;

/** Register the live hydrator instance for prefetch and other callers. */
export function registerThreadHydrator(hydrator: ThreadHydrator): void {
  registeredHydrator = hydrator;
}

/** Return the registered hydrator; throws if threadStore has not initialized yet. */
export function getThreadHydrator(): ThreadHydrator {
  if (!registeredHydrator) {
    throw new Error("ThreadHydrator not initialized");
  }
  return registeredHydrator;
}

/** Factory for the production hydrator wired from threadStore. */
export function createThreadHydrator(deps: ThreadHydratorDeps): ThreadHydrator {
  return new ThreadHydrator(deps);
}

/** Test-only reset of the module-scoped hydrator pointer. */
export function __resetThreadHydratorForTests(): void {
  registeredHydrator = null;
}
