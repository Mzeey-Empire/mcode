import { PULL_REQUEST_ATTACHMENT_ACCEPTED_TYPES_MESSAGE } from "@mcode/contracts/pull-request-attachments";
import type {
  PullRequestIdentity,
  PullRequestMutationExpected,
  PullRequestPostCommentResult,
} from "@mcode/contracts/pull-requests";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getPullRequestMutationIdentityKey,
  getPullRequestMutationLaneKey,
  usePullRequestMutationStore,
  type PullRequestMutationLane,
} from "@/features/pull-requests/state/pullRequestMutationStore";
import type { PullRequestAttachmentTransport, PullRequestMutationTransport } from "@/transport/pull-request-mutations";
import type { PullRequestTransport } from "@/transport/pull-requests";
import { PullRequestCommentDock, type PullRequestCommentDockProps } from "../PullRequestCommentDock";

const MEBIBYTE = 1_024 * 1_024;
const STAGED_ID = "11111111-1111-4111-8111-111111111111";
const identity: PullRequestIdentity = {
  provider: "github",
  repositoryNodeId: "R_repo",
  owner: "Mzeey-Empire",
  repository: "mcode",
  number: 42,
};
const expected: PullRequestMutationExpected = {
  providerNodeId: "PR_42",
  state: "open",
  readiness: "ready",
  baseOid: "a".repeat(40),
  headOid: "b".repeat(40),
};

function readTransport(): PullRequestTransport {
  return {
    getCapabilities: vi.fn().mockResolvedValue({ ok: false }),
    list: vi.fn().mockResolvedValue({ ok: false }),
    get: vi.fn().mockResolvedValue({ ok: false }),
    timeline: vi.fn().mockResolvedValue({ ok: false }),
    files: vi.fn().mockResolvedValue({ ok: false }),
    patch: vi.fn().mockResolvedValue({ ok: false }),
    cancel: vi.fn().mockResolvedValue({ ok: true, cancelled: false }),
  };
}

function mutations(postComment: PullRequestMutationTransport["postComment"]): PullRequestMutationTransport {
  const unavailable = vi.fn().mockResolvedValue({ ok: false, error: { code: "remote_unavailable", message: "offline" } });
  return {
    postComment,
    submitReview: unavailable,
    setReadiness: unavailable,
    close: unavailable,
    reopen: unavailable,
    setThreadResolved: unavailable,
    replyToThread: unavailable,
    merge: unavailable,
    mergeStack: unavailable,
    enableAutoMerge: unavailable,
    disableAutoMerge: unavailable,
    requestReview: unavailable,
    removeReviewRequest: unavailable,
    addLabel: unavailable,
    removeLabel: unavailable,
  };
}

function acceptedComment(idempotencyKey: string): PullRequestPostCommentResult {
  return {
    ok: true,
    effect: "comment",
    idempotencyKey,
    comment: {
      providerNodeId: "COMMENT_1",
      url: "https://github.com/Mzeey-Empire/mcode/pull/42#issuecomment-1",
      createdAt: "2026-07-12T01:00:00.000Z",
    },
  };
}

function stagingTransport() {
  return {
    stage: vi.fn().mockImplementation(async (header: { fileName: string; sizeBytes: number }) => ({
      ok: true,
      attachment: { id: STAGED_ID, name: header.fileName, kind: "image", sizeBytes: header.sizeBytes },
    })),
  } satisfies PullRequestAttachmentTransport;
}

function renderDock(overrides: Partial<PullRequestCommentDockProps> & { postComment?: PullRequestMutationTransport["postComment"] } = {}) {
  const { postComment = vi.fn(), ...props } = overrides;
  return render(
    <PullRequestCommentDock
      identity={identity}
      expected={expected}
      capability={{ allowed: true }}
      attachmentsCapability={{ allowed: true }}
      mutationTransport={mutations(postComment)}
      readTransport={readTransport()}
      attachmentTransport={stagingTransport()}
      {...props}
    />,
  );
}

function field(): HTMLTextAreaElement {
  return screen.getByRole("textbox", { name: "Comment on #42" });
}

function capsule(): HTMLElement {
  return screen.getByRole("region", { name: "Add a comment" }).querySelector("[data-slot='pull-request-comment-dock']")!;
}

function picture(name: string, size?: number): File {
  const file = new File(["pixels"], name, { type: "image/png" });
  if (size !== undefined) Object.defineProperty(file, "size", { value: size });
  return file;
}

function fileInput(): HTMLInputElement {
  return screen.getByTestId("pull-request-comment-file-input") as HTMLInputElement;
}

describe("PullRequestCommentDock", () => {
  beforeEach(() => {
    usePullRequestMutationStore.getState().reset();
    usePullRequestMutationStore.setState({ lanes: {}, commentDrafts: {}, commentFiles: {}, commentFocusRequest: 0 });
  });

  describe("shape", () => {
    it("rests as one line reading Comment on the pull request number, with no Preview or Cancel", () => {
      renderDock();

      expect(field()).toHaveAttribute("rows", "1");
      expect(field()).toHaveAttribute("placeholder", "Comment on #42");
      expect(capsule()).toHaveAttribute("data-expanded", "false");
      expect(screen.queryByRole("button", { name: "Preview" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Comment" })).not.toBeInTheDocument();
      expect(screen.queryByRole("tab")).not.toBeInTheDocument();
    });

    it("stays one line on focus and grows with Preview and Cancel once there is text", async () => {
      const user = userEvent.setup();
      renderDock();

      await user.click(field());
      expect(capsule()).toHaveAttribute("data-expanded", "false");
      expect(screen.queryByRole("button", { name: "Preview" })).not.toBeInTheDocument();

      await user.type(field(), "First line");
      expect(capsule()).toHaveAttribute("data-expanded", "true");
      expect(screen.getByRole("button", { name: "Preview" })).toBeVisible();
      expect(screen.getByRole("button", { name: "Cancel" })).toBeVisible();
    });

    it("returns to one line when the text is emptied", async () => {
      const user = userEvent.setup();
      renderDock();
      await user.type(field(), "abc");
      expect(capsule()).toHaveAttribute("data-expanded", "true");

      await user.clear(field());

      expect(capsule()).toHaveAttribute("data-expanded", "false");
      expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
    });

    it("folds on Escape, keeps the draft, and leaves the event unclaimed once folded", async () => {
      const user = userEvent.setup();
      renderDock();
      await user.type(field(), "Keep me");

      const firstEscape = fireEvent.keyDown(field(), { key: "Escape" });
      expect(firstEscape).toBe(false);
      expect(capsule()).toHaveAttribute("data-expanded", "false");
      expect(field()).toHaveValue("Keep me");

      const secondEscape = fireEvent.keyDown(field(), { key: "Escape" });
      expect(secondEscape).toBe(true);
    });

    it("discards the draft on Cancel and returns to one line", async () => {
      const user = userEvent.setup();
      renderDock();
      await user.type(field(), "Throw this away");

      await user.click(screen.getByRole("button", { name: "Cancel" }));

      expect(field()).toHaveValue("");
      expect(capsule()).toHaveAttribute("data-expanded", "false");
      expect(usePullRequestMutationStore.getState().commentDrafts[getPullRequestMutationIdentityKey(identity)]).toBe("");
    });

    it("previews the draft as rendered Markdown and returns to editing", async () => {
      const user = userEvent.setup();
      renderDock();
      await user.type(field(), "**bold** text");

      await user.click(screen.getByRole("button", { name: "Preview" }));
      expect(
        await within(screen.getByLabelText("Comment preview")).findByText("bold", {}, { timeout: 5_000 }),
      ).toBeVisible();
      expect(screen.queryByRole("textbox", { name: "Comment on #42" })).not.toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: "Preview" }));
      expect(field()).toHaveValue("**bold** text");
    });
  });

  describe("sending", () => {
    it("does not write while drafting and shows a busy state after an explicit send", async () => {
      const user = userEvent.setup();
      let resolve!: (result: PullRequestPostCommentResult) => void;
      const postComment = vi.fn().mockImplementation(
        () => new Promise<PullRequestPostCommentResult>((done) => { resolve = done; }),
      );
      const onPosted = vi.fn();
      renderDock({ postComment, onPosted });
      await user.type(field(), "Check the retry boundary.");
      expect(postComment).not.toHaveBeenCalled();

      await user.click(screen.getByRole("button", { name: "Send comment" }));

      expect(postComment).toHaveBeenCalledOnce();
      expect(screen.getByRole("region", { name: "Add a comment" })).toHaveAttribute("aria-busy", "true");
      expect(screen.getByRole("button", { name: "Sending comment" })).toBeDisabled();
      const request = postComment.mock.calls[0]![0];
      expect(request).toMatchObject({ identity, expected, body: "Check the retry boundary." });
      expect(request.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/i);
      expect(onPosted).not.toHaveBeenCalled();

      resolve(acceptedComment(request.idempotencyKey));
      expect(await screen.findByText("Comment posted.")).toBeVisible();
      expect(field()).toHaveValue("");
      expect(capsule()).toHaveAttribute("data-expanded", "false");
      expect(onPosted).toHaveBeenCalledOnce();
    });

    it("sends on Ctrl+Enter and on Cmd+Enter, once each", async () => {
      const user = userEvent.setup();
      const postComment = vi.fn().mockImplementation(async (request) => acceptedComment(request.idempotencyKey));
      renderDock({ postComment });
      await user.type(field(), "Keyboard comment");

      fireEvent.keyDown(field(), { key: "Enter", ctrlKey: true });
      await act(async () => {});
      expect(postComment).toHaveBeenCalledOnce();

      await user.type(field(), "Second comment");
      fireEvent.keyDown(field(), { key: "Enter", metaKey: true });
      await act(async () => {});
      expect(postComment).toHaveBeenCalledTimes(2);
    });

    it("cannot send an empty or blank draft", async () => {
      const user = userEvent.setup();
      const postComment = vi.fn();
      renderDock({ postComment });

      fireEvent.keyDown(field(), { key: "Enter", ctrlKey: true });
      expect(screen.getByRole("button", { name: "Send comment" })).toBeDisabled();
      await user.type(field(), "   ");
      fireEvent.keyDown(field(), { key: "Enter", ctrlKey: true });

      expect(postComment).not.toHaveBeenCalled();
    });

    it("sends a double press of Ctrl+Enter once", async () => {
      const user = userEvent.setup();
      let resolve!: (result: PullRequestPostCommentResult) => void;
      const postComment = vi.fn().mockImplementation(
        () => new Promise<PullRequestPostCommentResult>((done) => { resolve = done; }),
      );
      renderDock({ postComment });
      await user.type(field(), "Once only");

      fireEvent.keyDown(field(), { key: "Enter", ctrlKey: true });
      fireEvent.keyDown(field(), { key: "Enter", ctrlKey: true });

      expect(postComment).toHaveBeenCalledOnce();
      resolve(acceptedComment("k"));
      await act(async () => {});
    });

    it("is unavailable, with the reason shown, when the viewer may not comment", () => {
      renderDock({ capability: { allowed: false, reason: "forbidden" } });

      expect(field()).toBeDisabled();
      expect(screen.getByRole("button", { name: "Send comment" })).toBeDisabled();
      expect(screen.getByText("GitHub does not allow this action.")).toBeVisible();
    });
  });

  describe("failure", () => {
    it("keeps the draft, retries with the same key, and blocks on an unknown outcome until a refresh", async () => {
      const user = userEvent.setup();
      const calls: Array<{ idempotencyKey: string }> = [];
      const postComment = vi.fn().mockImplementation(async (request) => {
        calls.push(request);
        return {
          ok: false,
          error: calls.length === 1
            ? { code: "rate_limited", message: "Slow down" }
            : { code: "conflict", conflictReason: "outcome_unknown", message: "Unknown" },
        } satisfies PullRequestPostCommentResult;
      });
      const onRefresh = vi.fn();
      const onPosted = vi.fn();
      renderDock({ postComment, onRefresh, onPosted });
      await user.type(field(), "Retain me");
      await user.click(screen.getByRole("button", { name: "Send comment" }));
      expect(field()).toHaveValue("Retain me");

      await user.click(screen.getByRole("button", { name: "Retry confirmed effect" }));
      expect(calls[1]?.idempotencyKey).toBe(calls[0]?.idempotencyKey);
      expect(await screen.findByText(/outcome could not be confirmed/i)).toBeVisible();
      expect(field()).toBeDisabled();

      await user.click(screen.getByRole("button", { name: "Check remote state" }));
      expect(onRefresh).toHaveBeenCalledOnce();
      expect(screen.getByRole("button", { name: "Send comment" })).toBeDisabled();
      expect(field()).toHaveValue("Retain me");
      expect(onPosted).not.toHaveBeenCalled();
    });

    it("blocks comments for an unknown review outcome until a successful explicit refresh", async () => {
      const user = userEvent.setup();
      const postComment = vi.fn();
      const unknownError = {
        code: "conflict" as const,
        conflictReason: "outcome_unknown" as const,
        message: "The remote outcome could not be confirmed.",
      };
      const reviewLane: PullRequestMutationLane = {
        effect: "review",
        status: "error",
        idempotencyKey: "review-receipt",
        request: null,
        error: unknownError,
        result: { ok: false, error: unknownError },
        draftSnapshotKey: null,
        updatedAt: 1,
      };
      const reviewLaneKey = getPullRequestMutationLaneKey(identity, "review");
      usePullRequestMutationStore.setState({ lanes: { [reviewLaneKey]: reviewLane } });
      usePullRequestMutationStore.getState().setCommentDraft(identity, "Wait for certainty");
      const onRefresh = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      renderDock({ postComment, onRefresh });

      expect(await screen.findByText(/outcome could not be confirmed/i)).toBeVisible();
      expect(field()).toBeDisabled();
      expect(screen.getByRole("button", { name: "Send comment" })).toBeDisabled();

      await user.click(screen.getByRole("button", { name: "Check remote state" }));
      expect(usePullRequestMutationStore.getState().lanes[reviewLaneKey]).toEqual(reviewLane);

      await user.click(screen.getByRole("button", { name: "Check remote state" }));
      await vi.waitFor(() => expect(usePullRequestMutationStore.getState().lanes[reviewLaneKey]).toBeUndefined());
      expect(field()).toBeEnabled();
      expect(screen.getByRole("button", { name: "Send comment" })).toBeEnabled();
      expect(postComment).not.toHaveBeenCalled();
    });

    it("stops offering Retry for a comment the user cancelled", async () => {
      const user = userEvent.setup();
      const postComment = vi.fn().mockResolvedValue({
        ok: false,
        error: { code: "rate_limited", message: "Slow down" },
      } satisfies PullRequestPostCommentResult);
      renderDock({ postComment });
      await user.type(field(), "Do not repost me");
      await user.click(screen.getByRole("button", { name: "Send comment" }));
      expect(await screen.findByRole("button", { name: "Retry confirmed effect" })).toBeVisible();

      await user.click(screen.getByRole("button", { name: "Cancel" }));

      expect(screen.queryByRole("button", { name: "Retry confirmed effect" })).not.toBeInTheDocument();
      expect(field()).toBeEnabled();
      expect(field()).toHaveValue("");
    });
  });

  describe("files", () => {
    it("hides + when the CLI or host cannot attach, and shows it when it can", () => {
      const { unmount } = renderDock({ attachmentsCapability: undefined });
      expect(screen.queryByRole("button", { name: "Attach images or video" })).not.toBeInTheDocument();
      unmount();

      const second = renderDock({ attachmentsCapability: { allowed: false, reason: "forbidden" } });
      expect(screen.queryByRole("button", { name: "Attach images or video" })).not.toBeInTheDocument();
      expect(screen.queryByTestId("pull-request-comment-file-input")).not.toBeInTheDocument();
      second.unmount();

      renderDock({ attachmentsCapability: { allowed: true } });
      expect(screen.getByRole("button", { name: "Attach images or video" })).toBeVisible();
    });

    it("offers only images and video in the picker", () => {
      renderDock();

      const accept = fileInput().getAttribute("accept") ?? "";
      expect(accept.split(",")).toEqual(expect.arrayContaining([".png", ".gif", ".mp4", ".mov", ".webm"]));
      expect(accept).not.toMatch(/mp3|wav|m4a|audio/);
      expect(fileInput()).toHaveAttribute("multiple");
    });

    it("shows chosen files in the capsule before sending, and removes one on request", async () => {
      const user = userEvent.setup();
      renderDock();

      await user.upload(fileInput(), [picture("one.png"), picture("two.png")]);

      const list = screen.getByRole("list", { name: "Attached files" });
      expect(within(list).getByText("one.png")).toBeVisible();
      expect(within(list).getByText("two.png")).toBeVisible();

      await user.click(screen.getByRole("button", { name: "Remove one.png" }));
      expect(within(list).queryByText("one.png")).not.toBeInTheDocument();
      expect(within(list).getByText("two.png")).toBeVisible();
    });

    it("refuses audio with the accepted-types message and adds no chip", async () => {
      const user = userEvent.setup({ applyAccept: false });
      renderDock();

      await user.upload(fileInput(), new File(["tone"], "voice.mp3", { type: "audio/mpeg" }));

      expect(await screen.findByRole("alert")).toHaveTextContent(PULL_REQUEST_ATTACHMENT_ACCEPTED_TYPES_MESSAGE);
      expect(screen.queryByRole("list", { name: "Attached files" })).not.toBeInTheDocument();
    });

    it("refuses an image over 10 MB before anything is uploaded", async () => {
      const user = userEvent.setup();
      const attachmentTransport = stagingTransport();
      renderDock({ attachmentTransport });

      await user.upload(fileInput(), picture("huge.png", 10 * MEBIBYTE + 1));

      expect(await screen.findByRole("alert")).toHaveTextContent("huge.png is over the 10 MB limit for images and GIFs.");
      expect(screen.queryByRole("list", { name: "Attached files" })).not.toBeInTheDocument();
      expect(attachmentTransport.stage).not.toHaveBeenCalled();
    });

    it("refuses a video over 100 MB before anything is uploaded", async () => {
      const user = userEvent.setup();
      const attachmentTransport = stagingTransport();
      renderDock({ attachmentTransport });

      const long = new File(["v"], "long.mov", { type: "video/quicktime" });
      Object.defineProperty(long, "size", { value: 100 * MEBIBYTE + 1 });

      await user.upload(fileInput(), long);

      expect(await screen.findByRole("alert")).toHaveTextContent("long.mov is over the 100 MB video limit.");
      expect(screen.queryByRole("list", { name: "Attached files" })).not.toBeInTheDocument();
      expect(attachmentTransport.stage).not.toHaveBeenCalled();
    });

    it("uploads the chosen files, then posts one comment that names them", async () => {
      const user = userEvent.setup();
      const attachmentTransport = stagingTransport();
      const postComment = vi.fn().mockImplementation(async (request) => acceptedComment(request.idempotencyKey));
      const onPosted = vi.fn();
      renderDock({ postComment, attachmentTransport, onPosted });
      await user.upload(fileInput(), picture("shot.png"));
      await user.type(field(), "See the screenshot");

      await user.click(screen.getByRole("button", { name: "Send comment" }));

      expect(await screen.findByText("Comment posted.")).toBeVisible();
      expect(attachmentTransport.stage).toHaveBeenCalledOnce();
      expect(attachmentTransport.stage.mock.calls[0]?.[0]).toMatchObject({
        owner: "Mzeey-Empire",
        fileName: "shot.png",
      });
      expect(postComment).toHaveBeenCalledOnce();
      expect(postComment.mock.calls[0]![0]).toMatchObject({
        body: "See the screenshot",
        attachments: [{ id: STAGED_ID }],
      });
      expect(screen.queryByRole("list", { name: "Attached files" })).not.toBeInTheDocument();
      expect(onPosted).toHaveBeenCalledOnce();
    });

    it("posts nothing and keeps the draft and files when an upload fails", async () => {
      const user = userEvent.setup();
      const attachmentTransport = {
        stage: vi.fn().mockResolvedValue({
          ok: false,
          error: { code: "remote_unavailable", message: "The upload was refused by the server." },
        }),
      } satisfies PullRequestAttachmentTransport;
      const postComment = vi.fn();
      const onPosted = vi.fn();
      renderDock({ postComment, attachmentTransport, onPosted });
      await user.upload(fileInput(), picture("shot.png"));
      await user.type(field(), "See the screenshot");

      await user.click(screen.getByRole("button", { name: "Send comment" }));

      expect(await screen.findByRole("alert")).toHaveTextContent("The upload was refused by the server.");
      expect(postComment).not.toHaveBeenCalled();
      expect(onPosted).not.toHaveBeenCalled();
      expect(field()).toHaveValue("See the screenshot");
      expect(within(screen.getByRole("list", { name: "Attached files" })).getByText("shot.png")).toBeVisible();
      expect(screen.getByRole("button", { name: "Send comment" })).toBeEnabled();
    });

    it("keeps the draft and files when the post fails after the upload", async () => {
      const user = userEvent.setup();
      const attachmentTransport = stagingTransport();
      const postComment = vi.fn().mockResolvedValue({
        ok: false,
        error: { code: "rate_limited", message: "Slow down" },
      } satisfies PullRequestPostCommentResult);
      renderDock({ postComment, attachmentTransport });
      await user.upload(fileInput(), picture("shot.png"));
      await user.type(field(), "See the screenshot");

      await user.click(screen.getByRole("button", { name: "Send comment" }));

      expect(await screen.findByRole("button", { name: "Retry confirmed effect" })).toBeVisible();
      expect(field()).toHaveValue("See the screenshot");
      expect(within(screen.getByRole("list", { name: "Attached files" })).getByText("shot.png")).toBeVisible();
      expect(screen.queryByText("Comment posted.")).not.toBeInTheDocument();
    });
  });

  describe("focus request", () => {
    it("focuses the field with the cursor at the end when something outside asks for it", () => {
      usePullRequestMutationStore.getState().setCommentDraft(identity, "@reviewer ");
      renderDock();
      expect(field()).not.toHaveFocus();

      act(() => usePullRequestMutationStore.getState().requestCommentFocus());

      expect(field()).toHaveFocus();
      expect(field().selectionStart).toBe("@reviewer ".length);
      expect(field().selectionEnd).toBe("@reviewer ".length);
    });

    it("does not steal focus for a request made before it mounted", () => {
      usePullRequestMutationStore.getState().requestCommentFocus();

      renderDock();

      expect(field()).not.toHaveFocus();
    });
  });
});
