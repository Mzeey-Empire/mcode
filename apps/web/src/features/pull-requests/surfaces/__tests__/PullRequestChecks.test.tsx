import type { PullRequestCheck, PullRequestCheckState } from "@mcode/contracts/pull-requests";
import { createMockPullRequestChecks } from "@mcode/contracts/testing";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openLink } from "@/features/links/open-link";
import { PullRequestChecksContent, type PullRequestChecksContentProps } from "../PullRequestChecks";

vi.mock("@/features/links/open-link", () => ({ openLink: vi.fn() }));

const RUN_URL = "https://github.com/Mzeey-Empire/mcode/actions/runs/1";

function check(name: string, state: PullRequestCheckState, overrides: Partial<PullRequestCheck> = {}): PullRequestCheck {
  return {
    providerNodeId: `node-${name}`,
    kind: "check_run",
    name,
    state,
    isRequired: null,
    detailsUrl: null,
    startedAt: null,
    completedAt: null,
    updatedAt: "2026-07-11T11:02:00.000Z",
    ...overrides,
  };
}

function renderChecks(props: Partial<PullRequestChecksContentProps> = {}) {
  return render(
    <PullRequestChecksContent
      counts={{ checkCount: 0, checks: createMockPullRequestChecks("passing", { passing: 0 }) }}
      checks={[]}
      loading={false}
      loaded
      boundedData={null}
      hasMore={false}
      onLoadMore={undefined}
      threadId="thread-1"
      {...props}
    />,
  );
}

beforeEach(() => {
  vi.mocked(openLink).mockClear();
});

describe("PullRequestChecksContent", () => {
  it("lists a failing and a running check with their state, name and finished duration", () => {
    const failing = check("unit", "failing", {
      startedAt: "2026-07-11T11:00:00.000Z",
      completedAt: "2026-07-11T11:02:14.000Z",
      detailsUrl: RUN_URL,
    });
    const running = check("e2e", "pending", { startedAt: "2026-07-11T11:00:00.000Z" });
    renderChecks({
      counts: { checkCount: 2, checks: createMockPullRequestChecks("failing", { failing: 1, running: 1, passing: 0 }) },
      checks: [running, failing],
    });

    const rows = within(screen.getByRole("list", { name: "Loaded checks" })).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual(["unit2m 14s", "e2e"]);
    expect(rows[0]!.querySelector('[data-check-state="failing"]')).not.toBeNull();
    expect(rows[1]!.querySelector('[data-check-state="pending"]')).not.toBeNull();
  });

  it("opens a run through the Links settings and leaves the browser's own navigation alone", () => {
    renderChecks({
      counts: { checkCount: 1, checks: createMockPullRequestChecks("failing", { failing: 1, passing: 0 }) },
      checks: [check("unit", "failing", { detailsUrl: RUN_URL })],
    });

    // fireEvent.click returns false when a handler prevented the browser's own navigation.
    const navigated = fireEvent.click(screen.getByRole("link", { name: "unit, failed, open run" }));

    expect(navigated).toBe(false);
    expect(openLink).toHaveBeenCalledOnce();
    expect(vi.mocked(openLink).mock.calls[0]![0]).toMatchObject({ url: RUN_URL, threadId: "thread-1" });
  });

  it("shows a check without a run link as a plain row that opens nothing", async () => {
    const user = userEvent.setup();
    renderChecks({
      counts: { checkCount: 1, checks: createMockPullRequestChecks("pending", { running: 1, passing: 0 }) },
      checks: [check("policy", "pending")],
    });

    await user.click(screen.getByText("policy"));

    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(openLink).not.toHaveBeenCalled();
  });

  it("folds passing checks under their count and shows them when it opens", async () => {
    const user = userEvent.setup();
    renderChecks({
      counts: { checkCount: 3, checks: createMockPullRequestChecks("failing", { failing: 1, passing: 2 }) },
      checks: [check("lint", "passing"), check("unit", "failing"), check("build", "passing")],
    });

    expect(screen.getByText("unit")).toBeVisible();
    expect(screen.queryByText("lint")).not.toBeInTheDocument();
    const fold = screen.getByRole("button", { name: "2 passed" });
    expect(fold).toHaveAttribute("aria-expanded", "false");

    await user.click(fold);

    expect(fold).toHaveAttribute("aria-expanded", "true");
    expect(
      within(screen.getByRole("list", { name: "Passed checks" })).getAllByRole("listitem").map((row) => row.textContent),
    ).toEqual(["lint", "build"]);

    await user.click(fold);
    expect(screen.queryByText("lint")).not.toBeInTheDocument();
  });

  it("counts passing checks from the pull request before any check page has loaded", () => {
    renderChecks({
      counts: { checkCount: 9, checks: createMockPullRequestChecks("passing", { passing: 9 }) },
      checks: [check("lint", "passing")],
      loaded: false,
    });

    expect(screen.getByRole("button", { name: "9 passed" })).toBeVisible();
  });

  it("says nothing ran when the pull request has no checks, without waiting for a check page", () => {
    renderChecks({ loaded: false });

    expect(screen.getByText("No checks ran on this pull request")).toBeVisible();
    expect(screen.queryByRole("button", { name: /passed/ })).not.toBeInTheDocument();
  });
});
