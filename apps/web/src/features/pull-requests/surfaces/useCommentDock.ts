import {
  PULL_REQUEST_MUTATION_BODY_MAX_BYTES,
  type PullRequestCapability,
  type PullRequestIdentity,
  type PullRequestMutationExpected,
} from "@mcode/contracts/pull-requests";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type RefObject,
} from "react";
import {
  selectPullRequestCommentDraft,
  selectPullRequestCommentFiles,
  selectPullRequestMutationLane,
  selectPullRequestOutcomeUnknownLane,
} from "@/features/pull-requests/state/pull-request-mutation-selectors";
import {
  usePullRequestMutationStore,
  type PullRequestMutationLane,
} from "@/features/pull-requests/state/pullRequestMutationStore";
import type { PullRequestAttachmentTransport, PullRequestMutationTransport } from "@/transport/pull-request-mutations";
import type { PullRequestTransport } from "@/transport/pull-requests";
import { pullRequestCapabilityReason } from "./PullRequestMutationError";

const textEncoder = new TextEncoder();

/** Inputs the docked comment box needs from the pull request view. */
export interface CommentDockOptions {
  identity: PullRequestIdentity;
  expected: PullRequestMutationExpected | null;
  capability: PullRequestCapability | null | undefined;
  mutationTransport?: PullRequestMutationTransport;
  readTransport?: PullRequestTransport;
  attachmentTransport?: PullRequestAttachmentTransport;
  onRefresh?: () => Promise<boolean> | boolean;
  /** Called once GitHub accepts the comment, so the view can bring it into sight. */
  onPosted?: () => void;
}

interface CommentDockFacts {
  body: string;
  capability: PullRequestCapability | null | undefined;
  hasExpected: boolean;
  lane: PullRequestMutationLane;
  outcomeUnknownLane: PullRequestMutationLane | null;
  uploading: boolean;
}

/** Whether something other than the text itself stops a send: no permission, a send in flight, or an unresolved failure. */
function isSendBlocked(
  unavailableReason: string | null,
  submitting: boolean,
  lane: PullRequestMutationLane,
  outcomeUnknownLane: PullRequestMutationLane | null,
): boolean {
  return Boolean(unavailableReason) || submitting || Boolean(outcomeUnknownLane) || lane.status === "error";
}

/** What the box may do right now, derived from its draft and the comment lane. */
function deriveCommentDockState(facts: CommentDockFacts) {
  const { body, lane, outcomeUnknownLane } = facts;
  const unavailableReason =
    pullRequestCapabilityReason(facts.capability) ?? (facts.hasExpected ? null : "Base or head commit identity is unavailable.");
  const byteCount = textEncoder.encode(body).byteLength;
  const overLimit = byteCount > PULL_REQUEST_MUTATION_BODY_MAX_BYTES;
  const submitting = lane.status === "submitting" || facts.uploading;
  const blocked = isSendBlocked(unavailableReason, submitting, lane, outcomeUnknownLane);
  return {
    displayedError: outcomeUnknownLane?.error ?? lane.error,
    unavailableReason,
    byteCount,
    overLimit,
    submitting,
    canSend: !blocked && body.trim().length > 0 && !overLimit,
  };
}

/** Focus the field, cursor at the end, each time something outside the box raises a new focus request. */
function useCommentFocusRequest(fieldRef: RefObject<HTMLTextAreaElement | null>, onFocus: () => void): void {
  const focusRequest = usePullRequestMutationStore((state) => state.commentFocusRequest);
  const handled = useRef(focusRequest);
  useEffect(() => {
    if (focusRequest === handled.current) return;
    handled.current = focusRequest;
    onFocus();
    const field = fieldRef.current;
    field?.focus();
    field?.setSelectionRange(field.value.length, field.value.length);
  }, [fieldRef, focusRequest, onFocus]);
}

/**
 * State and actions of the docked comment box: the draft and chosen files live in the mutation store so they
 * survive a tab switch, while growth, preview, and the last upload error belong to this one mounted box.
 */
export function useCommentDock(options: CommentDockOptions) {
  const { identity, expected, capability, mutationTransport, readTransport, attachmentTransport, onRefresh, onPosted } = options;
  const selectDraft = useMemo(() => selectPullRequestCommentDraft(identity), [identity]);
  const selectFiles = useMemo(() => selectPullRequestCommentFiles(identity), [identity]);
  const selectLane = useMemo(() => selectPullRequestMutationLane(identity, "comment"), [identity]);
  const selectUnknown = useMemo(() => selectPullRequestOutcomeUnknownLane(identity), [identity]);
  const body = usePullRequestMutationStore(selectDraft);
  const files = usePullRequestMutationStore(selectFiles);
  const lane = usePullRequestMutationStore(selectLane);
  const outcomeUnknownLane = usePullRequestMutationStore(selectUnknown);
  const [expandedByUser, setExpanded] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const sendingRef = useRef(false);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const stopPreviewing = useCallback(() => setPreviewing(false), []);

  const { displayedError, unavailableReason, byteCount, overLimit, submitting, canSend } = deriveCommentDockState({
    body,
    capability,
    hasExpected: expected !== null,
    lane,
    outcomeUnknownLane,
    uploading,
  });
  // Emptying the draft is itself a return to one line, so growth only counts while there is text.
  const expanded = expandedByUser && body.length > 0;
  useCommentFocusRequest(fieldRef, stopPreviewing);

  const dependencies = { mutationTransport, readTransport, attachmentTransport };

  const finishPosted = (): void => {
    setExpanded(false);
    setPreviewing(false);
    onPosted?.();
  };

  const send = async (): Promise<void> => {
    if (!canSend || !expected || sendingRef.current) return;
    sendingRef.current = true;
    setUploading(true);
    setLocalError(null);
    try {
      const result = await usePullRequestMutationStore.getState().sendComment({ identity, expected, body }, dependencies);
      if ("uploadFailed" in result) setLocalError(result.error.message);
      else if (result.ok) finishPosted();
    } finally {
      sendingRef.current = false;
      setUploading(false);
    }
  };

  const retry = async (): Promise<void> => {
    const result = await usePullRequestMutationStore.getState().retry(identity, "comment", dependencies);
    if (result?.ok && result.effect === "comment") finishPosted();
  };

  const refresh = async (): Promise<void> => {
    const store = usePullRequestMutationStore.getState();
    if (outcomeUnknownLane) {
      await store.acknowledgeOutcomeUnknownAfterRefresh(identity, async () => Boolean(await onRefresh?.()));
      return;
    }
    if (await onRefresh?.()) store.clearLane(identity, "comment");
  };

  const setDraft = (nextBody: string): void => {
    const accepted = usePullRequestMutationStore.getState().setCommentDraft(identity, nextBody);
    setLocalError(accepted ? null : "Comment exceeds the session draft limit.");
    if (accepted && nextBody.length > 0) setExpanded(true);
  };

  /** Discard the draft, chosen files and any failed attempt, and return to one line. */
  const cancel = (): void => {
    const store = usePullRequestMutationStore.getState();
    store.setCommentDraft(identity, "");
    for (const file of files) store.removeCommentFile(identity, file.key);
    // A failed post would otherwise keep offering Retry for text the user just threw away.
    store.clearLane(identity, "comment");
    setExpanded(false);
    setPreviewing(false);
    setLocalError(null);
  };

  const pickFiles = (event: ChangeEvent<HTMLInputElement>): void => {
    const picked = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (picked.length === 0) return;
    setLocalError(usePullRequestMutationStore.getState().addCommentFiles(identity, picked));
  };

  const removeFile = useCallback(
    (key: string): void => usePullRequestMutationStore.getState().removeCommentFile(identity, key),
    [identity],
  );

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void send();
    } else if (event.key === "Escape" && expanded) {
      // Keeps the draft but folds the box; claiming the event keeps the pane open for this one press.
      event.preventDefault();
      setExpanded(false);
      setPreviewing(false);
    }
  };

  return {
    body,
    files,
    expanded,
    previewing,
    localError,
    displayedError,
    unavailableReason,
    byteCount,
    overLimit,
    submitting,
    canSend,
    accepted: lane.status === "accepted",
    inputDisabled: Boolean(unavailableReason) || submitting || Boolean(displayedError),
    fieldRef,
    send,
    retry,
    refresh,
    setDraft,
    cancel,
    pickFiles,
    removeFile,
    handleKeyDown,
    togglePreview: () => setPreviewing((current) => !current),
  };
}

/** What the docked comment box shows and does; the view renders it without owning any of it. */
export type CommentDock = ReturnType<typeof useCommentDock>;
