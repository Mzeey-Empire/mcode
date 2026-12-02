import { render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { createPullRequestDetail } from "../../__tests__/fixtures";
import { PullRequestDetailHeader, pullRequestCheckoutCommand } from "../PullRequestDetailHeader";

const MERGE_OID = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

function renderHead(props: Parameters<typeof PullRequestDetailHeader>[0]) {
  return render(
    <TooltipProvider>
      <PullRequestDetailHeader {...props} />
    </TooltipProvider>,
  );
}

describe("PullRequestDetailHeader", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-07-11T12:06:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows who and when, the branches, and the size of an open pull request, without repeating the title", () => {
    renderHead({ detail: createPullRequestDetail() });

    expect(screen.getByText("octocat")).toBeVisible();
    expect(screen.getByText("updated 6m ago")).toBeVisible();
    expect(screen.getByLabelText("Base branch main")).toBeVisible();
    expect(screen.getByLabelText("Head branch feature/pr-detail")).toBeVisible();
    expect(screen.getByText("7 files")).toBeVisible();
    expect(screen.getByLabelText("128 additions")).toHaveTextContent("+128");
    expect(screen.getByLabelText("34 deletions")).toHaveTextContent("−34");
    expect(screen.queryByText("Keep pull request state legible across surfaces")).not.toBeInTheDocument();
  });

  it("offers the checkout command with the repository option outside a thread and omits it for the thread's own repository", () => {
    const { unmount } = renderHead({ detail: createPullRequestDetail() });
    expect(screen.getByText("gh pr checkout 42 -R Mzeey-Empire/mcode")).toBeVisible();
    expect(screen.getByRole("button", { name: "Copy checkout command" })).toBeVisible();
    unmount();

    renderHead({ detail: createPullRequestDetail(), ownRepository: "mzeey-empire/mcode" });
    expect(screen.getByText("gh pr checkout 42")).toBeVisible();
  });

  it("shows closed pull requests with the closing age and the checkout command", () => {
    renderHead({ detail: createPullRequestDetail({ state: "closed", closedAt: "2026-07-11T11:00:00.000Z" }) });

    expect(screen.getByText("closed 1h ago")).toBeVisible();
    expect(screen.getByText(/gh pr checkout 42/)).toBeVisible();
  });

  it("shows a merged pull request with its merge commit as a link and no Copy button", () => {
    renderHead({
      detail: createPullRequestDetail({
        state: "merged",
        mergedAt: "2026-07-11T11:54:00.000Z",
        closedAt: "2026-07-11T11:54:00.000Z",
        mergeCommit: { oid: MERGE_OID, url: `https://github.com/Mzeey-Empire/mcode/commit/${MERGE_OID}` },
      }),
    });

    expect(screen.getByText("merged 12m ago")).toBeVisible();
    const commit = screen.getByRole("link", { name: "Merge commit a1b2c3d, open on GitHub" });
    expect(commit).toHaveAttribute("href", `https://github.com/Mzeey-Empire/mcode/commit/${MERGE_OID}`);
    expect(within(commit).getByText("a1b2c3d")).toBeVisible();
    expect(screen.queryByRole("button", { name: /copy/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/gh pr checkout/)).not.toBeInTheDocument();
  });

  it("offers no checkout command and no head branch when the fork it came from is gone", () => {
    renderHead({
      detail: createPullRequestDetail({
        state: "merged",
        head: { owner: null, repository: null, name: "feature/pr-detail", oid: "a".repeat(40) },
      }),
    });

    expect(screen.queryByText(/gh pr checkout/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Head branch/)).not.toBeInTheDocument();
    expect(screen.getByText("Fork deleted")).toBeVisible();
  });

  it("paints the author from what is known while the detail loads", () => {
    const detail = createPullRequestDetail();
    renderHead({ known: { ...detail }, detail: null });

    expect(screen.getByText("octocat")).toBeVisible();
    expect(screen.getByText("octocat").closest("[aria-busy]")).toHaveAttribute("aria-busy", "true");
  });
});

describe("pullRequestCheckoutCommand", () => {
  const identity = { owner: "Mzeey-Empire", repository: "mcode", number: 7 };

  it("names the repository for any repository but the thread's own", () => {
    expect(pullRequestCheckoutCommand(identity, null)).toBe("gh pr checkout 7 -R Mzeey-Empire/mcode");
    expect(pullRequestCheckoutCommand(identity, "other/repo")).toBe("gh pr checkout 7 -R Mzeey-Empire/mcode");
    expect(pullRequestCheckoutCommand(identity, "mzeey-empire/mcode")).toBe("gh pr checkout 7");
  });
});
