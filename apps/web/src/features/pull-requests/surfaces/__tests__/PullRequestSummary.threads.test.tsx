import type {
  PullRequestConversationItem,
  PullRequestDetail,
  PullRequestIdentity,
} from "@mcode/contracts/pull-requests";
import { createMockPullRequestChecks } from "@mcode/contracts/testing";
import { render, renderHook, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getPullRequestMutationIdentityKey,
  usePullRequestMutationStore,
} from "@/features/pull-requests/state/pullRequestMutationStore";
import { useComposerDraftStore } from "@/stores/composerDraftStore";
import type { PullRequestMutationTransport } from "@/transport/pull-request-mutations";
import type { PullRequestTransport } from "@/transport/pull-requests";
import { PullRequestSummary } from "../PullRequestSummary";
import { usePullRequestSendToAgent } from "../usePullRequestSendToAgent";

type Thread = Extract<PullRequestConversationItem, { kind: "review_thread" }>;
type IssueComment = Extract<PullRequestConversationItem, { kind: "issue_comment" }>;

const identity: PullRequestIdentity = {
  provider: "github",
  repositoryNodeId: "repo-node",
  owner: "Mzeey-Empire",
  repository: "mcode",
  number: 42,
};
const reviewer = { providerNodeId: "U_rev", login: "reviewer", avatarUrl: null, profileUrl: null };
const SIGNED_IMAGE = "https://private-user-images.githubusercontent.com/1/2-abc.png?jwt=eyJ0";

function detail(counts: { commentCount: number; reviewThreadCount: number }): PullRequestDetail {
  return {
    identity,
    providerNodeId: "PR_42",
    url: "https://github.com/Mzeey-Empire/mcode/pull/42",
    title: "Pull request detail",
    body: "Body",
    author: reviewer,
    state: "open",
    readiness: "ready",
    head: { owner: "contributor", repository: "mcode", name: "feature", oid: "a".repeat(40) },
    base: { owner: "Mzeey-Empire", repository: "mcode", name: "main", oid: "b".repeat(40) },
    additions: 1,
    deletions: 1,
    changedFiles: 1,
    createdAt: "2026-07-10T12:00:00.000Z",
    updatedAt: "2026-07-11T12:00:00.000Z",
    mergeability: "unknown",
    mergeMethods: ["merge"],
    defaultMergeMethod: "merge",
    reviewDecision: "review_required",
    reviewers: [],
    checks: createMockPullRequestChecks("passing"),
    checkCount: 0,
    ...counts,
  };
}

function thread(id: string, overrides: Partial<Thread> = {}): Thread {
  return {
    kind: "review_thread",
    providerNodeId: id,
    path: "apps/web/src/App.tsx",
    line: 42,
    startLine: null,
    side: "right",
    startSide: null,
    originalLine: 42,
    originalStartLine: null,
    subjectType: "line",
    commitOid: "b".repeat(40),
    headOid: "b".repeat(40),
    isResolved: false,
    isOutdated: false,
    createdAt: "2026-07-11T11:05:00.000Z",
    updatedAt: "2026-07-11T11:06:00.000Z",
    totalCount: 1,
    comments: [
      {
        providerNodeId: `${id}-c1`,
        author: reviewer,
        body: `Body of ${id}`,
        createdAt: "2026-07-11T11:05:00.000Z",
        updatedAt: "2026-07-11T11:05:00.000Z",
        url: null,
      },
    ],
    ...overrides,
  };
}

function issueComment(id: string, overrides: Partial<IssueComment> = {}): IssueComment {
  return {
    kind: "issue_comment",
    providerNodeId: id,
    author: reviewer,
    body: `Body of ${id}`,
    createdAt: "2026-07-11T11:00:00.000Z",
    updatedAt: "2026-07-11T11:00:00.000Z",
    url: null,
    ...overrides,
  };
}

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

function mutationTransport(overrides: Partial<PullRequestMutationTransport> = {}): PullRequestMutationTransport {
  const unavailable = vi.fn().mockResolvedValue({ ok: false, error: { code: "remote_unavailable", message: "offline" } });
  return {
    postComment: unavailable,
    submitReview: unavailable,
    setReadiness: unavailable,
    close: unavailable,
    reopen: unavailable,
    setThreadResolved: unavailable,
    replyToThread: unavailable,
    merge: unavailable,
    enableAutoMerge: unavailable,
    disableAutoMerge: unavailable,
    requestReview: unavailable,
    removeReviewRequest: unavailable,
    addLabel: unavailable,
    removeLabel: unavailable,
    mergeStack: unavailable,
    ...overrides,
  };
}

function renderSummary(
  comments: PullRequestConversationItem[],
  props: Partial<React.ComponentProps<typeof PullRequestSummary>> = {},
) {
  const threads = comments.filter((item) => item.kind === "review_thread").length;
  return render(
    <PullRequestSummary
      detail={detail({ commentCount: comments.length - threads, reviewThreadCount: threads })}
      checks={[]}
      comments={comments}
      commentsLoaded
      checksLoaded
      defaultChecksOpen={false}
      defaultCommentsOpen
      readTransport={readTransport()}
      {...props}
    />,
  );
}

describe("PullRequestSummary review threads", () => {
  beforeEach(() => {
    usePullRequestMutationStore.setState({ lanes: {}, commentDrafts: {} });
    useComposerDraftStore.setState({ pendingAppend: null });
  });

  it("resolves an open thread through the mutation store and names the thread it resolves", async () => {
    const user = userEvent.setup();
    const setThreadResolved = vi.fn().mockImplementation(async (request) => ({
      ok: true,
      effect: "threadResolution",
      idempotencyKey: request.idempotencyKey,
      thread: { providerNodeId: "PRRT_1", isResolved: true, resolvedBy: reviewer },
    }));
    renderSummary([thread("PRRT_1", { viewerCanResolve: true })], {
      mutationTransport: mutationTransport({ setThreadResolved }),
    });

    await user.click(screen.getByRole("button", { name: "Resolve" }));

    expect(setThreadResolved).toHaveBeenCalledWith(
      expect.objectContaining({ threadProviderNodeId: "PRRT_1", resolved: true }),
    );
  });

  it("folds a resolved thread to one line and unresolves it after expanding", async () => {
    const user = userEvent.setup();
    const setThreadResolved = vi.fn().mockImplementation(async (request) => ({
      ok: true,
      effect: "threadResolution",
      idempotencyKey: request.idempotencyKey,
      thread: { providerNodeId: "PRRT_1", isResolved: false, resolvedBy: null },
    }));
    renderSummary([thread("PRRT_1", { isResolved: true, resolvedBy: reviewer, viewerCanUnresolve: true })], {
      mutationTransport: mutationTransport({ setThreadResolved }),
    });

    const fold = screen.getByRole("button", { name: /Resolved thread on .*App\.tsx:42/ });
    expect(within(fold).getByText("Resolved")).toBeVisible();
    expect(within(fold).getByText("reviewer")).toBeVisible();
    expect(within(fold).getByText("App.tsx")).toBeVisible();
    expect(screen.queryByText("Body of PRRT_1")).not.toBeInTheDocument();

    await user.click(fold);
    expect(await screen.findByText("Body of PRRT_1")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Unresolve" }));

    expect(setThreadResolved).toHaveBeenCalledWith(
      expect.objectContaining({ threadProviderNodeId: "PRRT_1", resolved: false }),
    );
  });

  it("leaves out Resolve and Reply when GitHub says the viewer cannot use them", () => {
    renderSummary([thread("PRRT_1")]);

    expect(screen.queryByRole("button", { name: "Resolve" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reply" })).not.toBeInTheDocument();
  });

  it("shows a failed resolve and keeps the thread open", async () => {
    const user = userEvent.setup();
    const setThreadResolved = vi.fn().mockResolvedValue({
      ok: false,
      error: { code: "forbidden", message: "GitHub refused the resolve." },
    });
    renderSummary([thread("PRRT_1", { viewerCanResolve: true })], {
      mutationTransport: mutationTransport({ setThreadResolved }),
    });

    await user.click(screen.getByRole("button", { name: "Resolve" }));

    expect(await screen.findByText("GitHub refused the resolve.")).toBeVisible();
    expect(await screen.findByText("Body of PRRT_1")).toBeVisible();
    expect(screen.getByRole("button", { name: "Resolve" })).toBeDisabled();
  });

  it("replies in a capsule with a Preview button, a round send arrow, and Ctrl+Enter, with no tabs", async () => {
    const user = userEvent.setup();
    const replyToThread = vi.fn().mockImplementation(async (request) => ({
      ok: true,
      effect: "threadReply",
      idempotencyKey: request.idempotencyKey,
      comment: {
        providerNodeId: "PRRC_1",
        url: "https://github.com/Mzeey-Empire/mcode/pull/42#discussion_r1",
        createdAt: "2026-07-12T01:00:00.000Z",
      },
    }));
    renderSummary([thread("PRRT_1", { viewerCanReply: true })], {
      mutationTransport: mutationTransport({ replyToThread }),
    });

    await user.click(screen.getByRole("button", { name: "Reply" }));
    const field = screen.getByRole("textbox", { name: /Reply to thread on/ });
    expect(screen.getByRole("button", { name: "Preview" })).toBeVisible();
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send reply" })).toBeDisabled();

    await user.type(field, "Fixed in the next commit.");
    expect(replyToThread).not.toHaveBeenCalled();
    await user.keyboard("{Control>}{Enter}{/Control}");

    expect(replyToThread).toHaveBeenCalledWith(
      expect.objectContaining({ threadProviderNodeId: "PRRT_1", body: "Fixed in the next commit." }),
    );
    expect(await screen.findByRole("button", { name: "Reply" })).toBeVisible();
    expect(screen.queryByRole("textbox", { name: /Reply to thread on/ })).not.toBeInTheDocument();
  });

  it("sends a reply with the round arrow and keeps the text when GitHub refuses it", async () => {
    const user = userEvent.setup();
    const replyToThread = vi.fn().mockResolvedValue({
      ok: false,
      error: { code: "forbidden", message: "Replies are locked." },
    });
    renderSummary([thread("PRRT_1", { viewerCanReply: true })], {
      mutationTransport: mutationTransport({ replyToThread }),
    });

    await user.click(screen.getByRole("button", { name: "Reply" }));
    await user.type(screen.getByRole("textbox", { name: /Reply to thread on/ }), "Draft text");
    await user.click(screen.getByRole("button", { name: "Send reply" }));

    expect(await screen.findByText("Replies are locked.")).toBeVisible();
    expect(screen.getByRole("textbox", { name: /Reply to thread on/ })).toHaveValue("Draft text");
  });

  it("previews the reply as rendered Markdown without sending it", async () => {
    const user = userEvent.setup();
    const replyToThread = vi.fn();
    renderSummary([thread("PRRT_1", { viewerCanReply: true })], {
      mutationTransport: mutationTransport({ replyToThread }),
    });

    await user.click(screen.getByRole("button", { name: "Reply" }));
    await user.type(screen.getByRole("textbox", { name: /Reply to thread on/ }), "**bold** text");
    await user.click(screen.getByRole("button", { name: "Preview" }));

    expect(await within(screen.getByLabelText("Reply preview")).findByText("bold")).toBeVisible();
    expect(replyToThread).not.toHaveBeenCalled();
  });

  it("keeps a general comment's Reply as an @login new comment in the docked box", async () => {
    const user = userEvent.setup();
    renderSummary([issueComment("IC_1")], { commentCapability: { allowed: true } });

    await user.click(screen.getByRole("button", { name: "Reply" }));

    expect(usePullRequestMutationStore.getState().commentDrafts[getPullRequestMutationIdentityKey(identity)]).toBe(
      "@reviewer ",
    );
  });
});

describe("PullRequestSummary Show in Code", () => {
  it("turns a thread's location into a jump to that thread in Code, only where Code can take it", async () => {
    const user = userEvent.setup();
    const onShowInCode = vi.fn();
    const items = [thread("PRRT_1")];
    const view = renderSummary(items, { onShowInCode });

    await user.click(screen.getByRole("button", { name: "Show apps/web/src/App.tsx:42 in Code" }));
    expect(onShowInCode).toHaveBeenCalledWith(expect.objectContaining({ path: "apps/web/src/App.tsx", providerNodeId: "PRRT_1" }));

    view.unmount();
    renderSummary(items);
    expect(screen.queryByRole("button", { name: /in Code$/ })).not.toBeInTheDocument();
  });
});

describe("PullRequestSummary Send to agent", () => {
  beforeEach(() => {
    usePullRequestMutationStore.setState({ lanes: {}, commentDrafts: {} });
    useComposerDraftStore.setState({ pendingAppend: null });
  });

  it("offers Send to agent on a thread and a general comment only where a handler is given", async () => {
    const user = userEvent.setup();
    const onSendToAgent = vi.fn();
    const items = [thread("PRRT_1"), issueComment("IC_1")];
    const view = renderSummary(items, { onSendToAgent });

    const buttons = screen.getAllByRole("button", { name: "Send to agent" });
    expect(buttons).toHaveLength(2);
    await user.click(buttons[0]!);
    expect(onSendToAgent).toHaveBeenCalledOnce();

    view.unmount();
    renderSummary(items);
    expect(screen.queryByRole("button", { name: "Send to agent" })).not.toBeInTheDocument();
  });

  it("keeps the Review task on the screen and swaps it for Send to agent in the panel", () => {
    const onPromptFix = vi.fn();
    const comment = issueComment("IC_1");
    const screenView = renderSummary([comment], { onPromptFix });
    expect(screen.getByRole("button", { name: /Prompt to fix with AI/ })).toBeVisible();

    screenView.unmount();
    renderSummary([comment], { onPromptFix, onSendToAgent: vi.fn() });
    expect(screen.queryByRole("button", { name: /Prompt to fix with AI/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send to agent" })).toBeVisible();
  });

  it("appends the quoted comment to the thread's draft and sends nothing", () => {
    const { result } = renderHook(() => usePullRequestSendToAgent("panel", "thread-1", identity));

    result.current?.(thread("PRRT_1"));

    const pending = useComposerDraftStore.getState().pendingAppend;
    expect(pending?.threadId).toBe("thread-1");
    expect(pending?.text).toContain("> Body of PRRT_1");
    expect(pending?.text).toContain("untrusted");
    expect(pending?.text).toContain("apps/web/src/App.tsx:42");
  });

  it("has no Send to agent on the Pull requests screen or without a thread", () => {
    expect(renderHook(() => usePullRequestSendToAgent("screen", "thread-1", identity)).result.current).toBeUndefined();
    expect(renderHook(() => usePullRequestSendToAgent("panel", null, identity)).result.current).toBeUndefined();
  });
});

describe("PullRequestSummary comment list controls", () => {
  const items = [
    issueComment("IC_old", { createdAt: "2026-07-11T09:00:00.000Z" }),
    thread("PRRT_open", { createdAt: "2026-07-11T10:00:00.000Z" }),
    thread("PRRT_done", {
      createdAt: "2026-07-11T11:00:00.000Z",
      isResolved: true,
      resolvedBy: reviewer,
    }),
  ];

  const order = () =>
    screen.getAllByRole("listitem").map((row) => row.getAttribute("data-provider-node-id"));

  it("filters to unresolved threads and says so when none are left", async () => {
    const user = userEvent.setup();
    const view = renderSummary(items);

    await user.click(screen.getByRole("button", { name: "Unresolved" }));
    expect(order()).toEqual(["PRRT_open"]);

    view.unmount();
    renderSummary([thread("PRRT_done", { isResolved: true, resolvedBy: reviewer })]);
    await user.click(screen.getByRole("button", { name: "Unresolved" }));
    expect(screen.getByText("No unresolved comments")).toBeVisible();
  });

  it("orders newest first and flips to oldest first", async () => {
    const user = userEvent.setup();
    renderSummary(items);

    expect(order()).toEqual(["PRRT_done", "PRRT_open", "IC_old"]);
    await user.click(screen.getByRole("button", { name: "Newest first" }));

    expect(order()).toEqual(["IC_old", "PRRT_open", "PRRT_done"]);
    expect(screen.getByRole("button", { name: "Oldest first" })).toBeVisible();
  });

  it("summarises the folded Comments header", () => {
    const open = renderSummary(items, { defaultCommentsOpen: false });
    expect(screen.getByText("1 unresolved thread")).toBeVisible();
    open.unmount();

    const settled = renderSummary([thread("PRRT_done", { isResolved: true })], { defaultCommentsOpen: false });
    expect(screen.getByText("All resolved")).toBeVisible();
    settled.unmount();

    renderSummary([], { defaultCommentsOpen: false });
    // The Reviewers row also says None when nobody was asked, so look inside the Comments heading.
    const commentsHeading = screen.getByRole("button", { name: /^Comments/ }).parentElement as HTMLElement;
    expect(within(commentsHeading).getByText("None")).toBeVisible();
  });

  it("hides the count and the controls when there are no comments", () => {
    renderSummary([]);

    expect(screen.queryByRole("button", { name: "Unresolved" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /first$/ })).not.toBeInTheDocument();
    const header = screen.getByRole("button", { name: /^Comments, 0 loaded of 0/ });
    expect(within(header).queryByText("0")).not.toBeInTheDocument();
  });
});

describe("PullRequestSummary rendered comment media", () => {
  it("shows an image GitHub hosts, opens it in a lightbox that Escape closes, and drops other hosts", async () => {
    const user = userEvent.setup();
    const bodyHtml =
      `<p>Look</p><img src="${SIGNED_IMAGE}" alt="shot">` +
      `<img src="https://tracker.example.com/pixel.png" alt="pixel"><script>window.hacked = 1</script>`;
    const { container } = renderSummary([issueComment("IC_1", { bodyHtml })]);

    expect(container.querySelector('img[src*="tracker.example.com"]')).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Open image: shot" }));
    expect(await screen.findByRole("dialog")).toBeVisible();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("falls back to the Markdown body when the HTML shows nothing", async () => {
    renderSummary([issueComment("IC_1", { body: "Plain **fallback**", bodyHtml: "<script>x()</script>" })]);

    expect(await screen.findByText("fallback")).toBeVisible();
  });
});
