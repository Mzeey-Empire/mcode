import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PullRequestDiffInlineRow } from "@/features/pull-requests/lib/pull-request-diff-row-model";
import { usePullRequestReviewDraftStore } from "@/features/pull-requests/state/pullRequestReviewDraftStore";
import { FIXTURE_IDENTITY, createPullRequestDetail } from "../../__tests__/fixtures";
import { PullRequestInlineThread, type PullRequestInlineThreadProps } from "../PullRequestInlineThread";
import { pullRequestMutationExpected } from "../PullRequestMutationError";
import { PullRequestCodeThreadProvider } from "../pullRequestCodeThreadContext";

vi.mock("../RemoteMarkdown", () => ({
  RemoteMarkdown: ({ content }: { content: string }) => <p>{content}</p>,
}));

const row: PullRequestDiffInlineRow = {
  kind: "inline",
  key: "inline-1",
  snapshotKey: "snapshot-a",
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
  placement: "outdated",
  anchorLineKey: "line-8",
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
      coordinate: null,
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

function withBody(body: string, overrides: Partial<(typeof row.threads)[number]> = {}): PullRequestDiffInlineRow {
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
      row,
      onUpdateDraft: () => true,
      onRemoveDraft: vi.fn(),
      onRestoreFocus: vi.fn(),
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

  it("updates drafts and restores the originating line after discard", async () => {
    const user = userEvent.setup();
    const update = vi.fn(() => true);
    const remove = vi.fn();
    const restore = vi.fn();
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      callback(0);
      return 1;
    });
    renderThread({
      row,
      onUpdateDraft: update,
      onRemoveDraft: remove,
      onRestoreFocus: restore,
    });

    const editor = screen.getByRole("textbox", { name: "Review draft" });
    expect(editor).toHaveAttribute("placeholder", "Request change");
    fireEvent.change(editor, { target: { value: "Revised" } });
    expect(update).toHaveBeenLastCalledWith("draft-1", "Revised");
    await user.click(screen.getByRole("button", { name: "Discard" }));
    expect(remove).toHaveBeenCalledWith("draft-1");
    expect(restore).toHaveBeenCalledWith("line-8");
  });

  it("closes the editor without discarding an autosaved draft", async () => {
    const user = userEvent.setup();
    const remove = vi.fn();
    const restore = vi.fn();
    renderThread({
      row,
      onUpdateDraft: () => true,
      onRemoveDraft: remove,
      onRestoreFocus: restore,
    });

    await user.click(screen.getByRole("button", { name: "Done" }));

    expect(remove).not.toHaveBeenCalled();
    expect(restore).toHaveBeenCalledWith("line-8");
  });

  it("folds a resolved thread to one line and opens it on request", async () => {
    renderThread({
      row: withBody("Settled remark", { isResolved: true }),
      onUpdateDraft: () => true,
      onRemoveDraft: vi.fn(),
      onRestoreFocus: vi.fn(),
    });

    expect(screen.queryByText("Settled remark")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /^Resolved thread on src\/a\.ts/ }));
    expect(screen.getByText("Settled remark")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Fold resolved thread" }));
    expect(screen.queryByText("Settled remark")).not.toBeInTheDocument();
  });

  it("shows a suggested change as removed and added lines without an Apply button", () => {
    renderThread({
      row: withBody("Prefer a constant.\n\n```suggestion\nconst limit = 2;\n```"),
      getRemovedLines: () => ["const limit = 1;"],
      onUpdateDraft: () => true,
      onRemoveDraft: vi.fn(),
      onRestoreFocus: vi.fn(),
    });

    const change = screen.getByRole("figure", { name: "Suggested change" });
    expect(change.querySelector('[data-suggestion-line="remove"]')).toHaveTextContent("const limit = 1;");
    expect(change.querySelector('[data-suggestion-line="add"]')).toHaveTextContent("const limit = 2;");
    expect(screen.getByText("Prefer a constant.")).toBeVisible();
    expect(screen.queryByRole("button", { name: /apply|commit suggestion/i })).not.toBeInTheDocument();
  });

  it("draws a suggestion's added lines alone when the diff does not hold the lines it replaces", () => {
    renderThread({
      row: withBody("```suggestion\nconst limit = 2;\n```"),
      getRemovedLines: () => null,
      onUpdateDraft: () => true,
      onRemoveDraft: vi.fn(),
      onRestoreFocus: vi.fn(),
    });

    const change = screen.getByRole("figure", { name: "Suggested change" });
    expect(change.querySelectorAll('[data-suggestion-line="remove"]')).toHaveLength(0);
    expect(change.querySelectorAll('[data-suggestion-line="add"]')).toHaveLength(1);
  });
});
