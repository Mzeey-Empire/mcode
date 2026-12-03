import type { PullRequestDetail } from "@mcode/contracts/pull-requests";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { createPullRequestDetail } from "../../__tests__/fixtures";
import {
  PullRequestDetailToolbar,
  type PullRequestDetailToolbarProps,
} from "../PullRequestDetailToolbar";

function renderToolbar(
  detail: PullRequestDetail,
  props: Partial<PullRequestDetailToolbarProps> = {},
) {
  return render(
    <TooltipProvider>
      <PullRequestDetailToolbar identity={detail.identity} model={detail} placement="screen" {...props} />
    </TooltipProvider>,
  );
}

describe("PullRequestDetailToolbar", () => {
  it("names the pull request and opens GitHub from its number and title", () => {
    renderToolbar(createPullRequestDetail());

    expect(screen.getByText("Mzeey-Empire/mcode")).toBeVisible();
    const title = screen.getByRole("link", { name: /Keep pull request state legible/ });
    expect(title).toHaveAttribute("href", "https://github.com/Mzeey-Empire/mcode/pull/42");
    expect(title).toHaveTextContent("#42");
  });

  it.each([
    "https://user:secret@github.com/Mzeey-Empire/mcode/pull/42",
    "javascript:alert(1)",
    "/Mzeey-Empire/mcode/pull/42",
  ])("leaves the title as plain text for the unsafe URL %s", (url) => {
    renderToolbar(createPullRequestDetail({ url }));

    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(screen.getByText("Keep pull request state legible across surfaces")).toBeVisible();
  });

  it("shows the repository and number without a title when the pull request is unavailable", () => {
    const detail = createPullRequestDetail();
    renderToolbar(detail, { model: null, unavailable: true });

    expect(screen.getByText("Mzeey-Empire/mcode")).toBeVisible();
    expect(screen.getByText("#42")).toBeVisible();
    expect(screen.queryByText(detail.title)).not.toBeInTheDocument();
  });

  it("closes from the screen's header row and has no Close in the panel", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const { unmount } = renderToolbar(createPullRequestDetail(), { onClose });

    await user.click(screen.getByRole("button", { name: "Close pull request detail" }));
    expect(onClose).toHaveBeenCalledOnce();
    unmount();

    renderToolbar(createPullRequestDetail(), { placement: "panel", onClose });
    expect(screen.queryByRole("button", { name: "Close pull request detail" })).not.toBeInTheDocument();
  });

  it("uses a back action in the narrow screen toolbar", async () => {
    const user = userEvent.setup();
    const onBack = vi.fn();
    renderToolbar(createPullRequestDetail(), { isNarrow: true, onBack });

    await user.click(screen.getByRole("button", { name: "Back to pull requests" }));
    expect(onBack).toHaveBeenCalledOnce();
  });

  it("says Another repository, with the reason on hover, for a pull request outside the thread's repository", async () => {
    const user = userEvent.setup();
    const detail = createPullRequestDetail();
    renderToolbar(detail, { detail, placement: "panel", ownRepository: "acme/widgets" });

    await user.hover(screen.getByText("Another repository"));
    expect(await screen.findByText(/Only acme\/widgets pull requests can link to this thread/)).toBeVisible();
  });

  it("keeps the thread's own repository's pull requests free of the Another repository label", () => {
    renderToolbar(createPullRequestDetail(), { placement: "panel", ownRepository: "mzeey-empire/mcode" });

    expect(screen.queryByText("Another repository")).not.toBeInTheDocument();
  });

  it("shows the thread's watch control only once the detail has loaded", () => {
    const detail = createPullRequestDetail();
    const watchSlot = <button type="button">Stop watching</button>;
    const { unmount } = renderToolbar(detail, { watchSlot });
    expect(screen.queryByRole("button", { name: "Stop watching" })).not.toBeInTheDocument();
    unmount();

    renderToolbar(detail, { detail, watchSlot });
    expect(screen.getByRole("button", { name: "Stop watching" })).toBeVisible();
  });

  it("keeps the refresh spinner aligned inside the actions menu", async () => {
    const user = userEvent.setup();
    const detail = createPullRequestDetail();
    renderToolbar(detail, { detail, capabilities: null, onRefresh: vi.fn(), refreshing: true });

    screen.getByRole("button", { name: "Pull request actions" }).focus();
    await user.keyboard("{Enter}");
    const refresh = await screen.findByRole("menuitem", { name: "Refresh" });
    expect(refresh.querySelector('[style*="--spinner-size"]')).toHaveStyle({ "--spinner-size": "16px" });
    expect(refresh).toHaveAccessibleDescription("A refresh is already running");
  });
});
