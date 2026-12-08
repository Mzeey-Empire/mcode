import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PullRequestDiffConversation } from "@/features/pull-requests/lib/pull-request-code-items";
import { usePullRequestReviewDraftStore } from "@/features/pull-requests/state/pullRequestReviewDraftStore";
import { FIXTURE_IDENTITY, createPullRequestDetail } from "../../__tests__/fixtures";
import { PullRequestInlineThread, type PullRequestInlineThreadProps } from "../PullRequestInlineThread";
import { pullRequestMutationExpected } from "../PullRequestMutationError";
import { PullRequestCodeThreadProvider } from "../pullRequestCodeThreadContext";

vi.mock("../RemoteMarkdown", () => ({
  RemoteMarkdown: ({ content }: { content: string }) => <p>{content}</p>,
}));

const row: PullRequestDiffConversation = {
  path: "src/a.ts",
  threads: [
    {
      kind: "review_thread",
      providerNodeId: "thread-1",
      path: "src/a.ts",
      line: 8,
      startLine: 8,
      side: "right",
      startSide: "right",
      originalLine: 7,
      originalStartLine: 7,
      subjectType: "line",
      commitOid: "a".repeat(40),
      headOid: "b".repeat(40),
      isResolved: false,
      isOutdated: true,
      createdAt: "2026-07-11T10:00:00.000Z",
      updatedAt: "2026-07-11T10:00:00.000Z",
      totalCount: 1,
      comments: [
        {
          providerNodeId: "comment-1",
          author: null,
          body: "Remote body",
          createdAt: "2026-07-11T10:00:00.000Z",
          updatedAt: "2026-07-11T10:00:00.000Z",
          url: "https://github.com/owner/repo/pull/1#discussion_r1",
        },
      ],
    },
  ],
  drafts: [
    {
      localId: "draft-1",
      path: "src/a.ts",
      coordinate: {
        subjectType: "line",
        side: "right",
        startSide: "right",
        line: 8,
        startLine: 8,
        originalSide: "left",
        originalStartSide: "left",
        originalLine: 7,
        originalStartLine: 7,
        commitOid: "a".repeat(40),
        headOid: "b".repeat(40),
      },
      outdated: true,
    },
  ],
};

function renderThread(
  props: Omit<PullRequestInlineThreadProps, "getRemovedLines"> & Partial<Pick<PullRequestInlineThreadProps, "getRemovedLines">>,
) {
  return render(
    <PullRequestCodeThreadProvider
      value={{ identity: FIXTURE_IDENTITY, expected: pullRequestMutationExpected(createPullRequestDetail()) }}
    >
      <PullRequestInlineThread getRemovedLines={() => null} {...props} />
    </PullRequestCodeThreadProvider>,
  );
}

function withBody(body: string, overrides: Partial<(typeof row.threads)[number]> = {}): PullRequestDiffConversation {
  const [thread] = row.threads;
  return {
    ...row,
    drafts: [],
    threads: [{ ...thread, ...overrides, comments: [{ ...thread.comments[0], body }] }],
  };
}

describe("PullRequestInlineThread", () => {
  beforeEach(() => {
    usePullRequestReviewDraftStore.setState({
      drafts: {
        "draft-1": {
          localId: "draft-1",
          snapshotKey: "snapshot-a",
          identityKey: "identity-a",
          baseOid: "a".repeat(40),
          headOid: "b".repeat(40),
          kind: "inline",
          path: "src/a.ts",
          coordinate: null,
          threadProviderNodeId: null,
          body: "Draft body",
          bodyBytes: 10,
          createdAt: 1,
          updatedAt: 1,
          outdated: true,
        },
      },
      order: ["draft-1"],
      totalBodyBytes: 10,
    });
  });

  it("renders remote comments as inert content and labels outdated state", () => {
    renderThread({
      conversation: row,
      onUpdateDraft: () => true,
      onRemoveDraft: vi.fn(),
    });

    expect(screen.getByText("Remote body")).toBeVisible();
    expect(screen.getAllByText("Outdated")).toHaveLength(2);
    expect(screen.getByRole("article", { name: /^Review thread on src\/a\.ts/ })).toBeVisible();
    expect(screen.getByText("Local comment")).toBeVisible();
    expect(screen.getByText("Comment on line R8")).toBeVisible();
    expect(
      screen.queryByText("Line conversation", { exact: true }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "Open comment" }),
    ).not.toBeInTheDocument();
  });

  it("updates a draft as it is typed and discards it on request", async () => {
    const user = userEvent.setup();
    const update = vi.fn(() => true);
    const remove = vi.fn();
    renderThread({
      conversation: row,
      onUpdateDraft: update,
      onRemoveDraft: remove,
    });

    const editor = screen.getByRole("textbox", { name: "Review draft" });
    expect(editor).toHaveAttribute("placeholder", "Request change");
    fireEvent.change(editor, { target: { value: "Revised" } });
    expect(update).toHaveBeenLastCalledWith("draft-1", "Revised");
    await user.click(screen.getByRole("button", { name: "Discard" }));
    expect(remove).toHaveBeenCalledWith("draft-1");
  });

  it("discards the draft when Escape is pressed in its field", async () => {
    const remove = vi.fn();
    renderThread({ conversation: row, onUpdateDraft: () => true, onRemoveDraft: remove });

    await userEvent.type(screen.getByRole("textbox", { name: "Review draft" }), "{Escape}");

    expect(remove).toHaveBeenCalledWith("draft-1");
  });

  it("leaves the field without discarding an autosaved draft when Done is pressed", async () => {
    const user = userEvent.setup();
    const remove = vi.fn();
    renderThread({
      conversation: row,
      onUpdateDraft: () => true,
      onRemoveDraft: remove,
    });

    const editor = screen.getByRole("textbox", { name: "Review draft" });
    editor.focus();
    expect(editor).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Done" }));

    expect(editor).not.toHaveFocus();
    expect(remove).not.toHaveBeenCalled();
    expect(editor).toHaveValue("Draft body");
  });

  it("folds a resolved thread to one line and opens it on request", async () => {
    renderThread({
      conversation: withBody("Settled remark", { isResolved: true }),
      onUpdateDraft: () => true,
      onRemoveDraft: vi.fn(),
    });

    expect(screen.queryByText("Settled remark")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /^Resolved thread on src\/a\.ts/ }));
    expect(screen.getByText("Settled remark")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Fold resolved thread" }));
    expect(screen.queryByText("Settled remark")).not.toBeInTheDocument();
  });

  it("shows a suggested change as removed and added lines without an Apply button", () => {
    renderThread({
      conversation: withBody("Prefer a constant.\n\n```suggestion\nconst limit = 2;\n```"),
      getRemovedLines: () => ["const limit = 1;"],
      onUpdateDraft: () => true,
      onRemoveDraft: vi.fn(),
    });

    const change = screen.getByRole("figure", { name: "Suggested change" });
    expect(change.querySelector('[data-suggestion-line="remove"]')).toHaveTextContent("const limit = 1;");
    expect(change.querySelector('[data-suggestion-line="add"]')).toHaveTextContent("const limit = 2;");
    expect(screen.getByText("Prefer a constant.")).toBeVisible();
    expect(screen.queryByRole("button", { name: /apply|commit suggestion/i })).not.toBeInTheDocument();
  });

  it("draws a suggestion's added lines alone when the diff does not hold the lines it replaces", () => {
    renderThread({
      conversation: withBody("```suggestion\nconst limit = 2;\n```"),
      getRemovedLines: () => null,
      onUpdateDraft: () => true,
      onRemoveDraft: vi.fn(),
    });

    const change = screen.getByRole("figure", { name: "Suggested change" });
    expect(change.querySelectorAll('[data-suggestion-line="remove"]')).toHaveLength(0);
    expect(change.querySelectorAll('[data-suggestion-line="add"]')).toHaveLength(1);
  });
});
