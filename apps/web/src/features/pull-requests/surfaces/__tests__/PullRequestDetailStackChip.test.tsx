import type { PullRequestStackMembership } from "@mcode/contracts/models/pull-request-stack";
import { createMockPullRequestStackMembership, createMockThread, createMockThreadPullRequest } from "@mcode/contracts/testing";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTransport } from "@/__tests__/mocks/transport";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useDiffStore } from "@/stores/diffStore";
import { useUiStore } from "@/stores/uiStore";
import { FIXTURE_IDENTITY, createPullRequestDetail } from "../../__tests__/fixtures";
import { usePullRequestStackStore } from "../../stacks/pullRequestStackStore";
import { PullRequestDetailStackChip } from "../PullRequestDetailStackChip";

vi.mock("@/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/transport")>()),
  getTransport: () => mockTransport,
}));

const THREAD_ID = "thread-1";
const WORKSPACE_ID = "ws-1";
const REPOSITORY = "Mzeey-Empire/mcode";
const readStacks = vi.mocked(mockTransport.readPullRequestStacks);

const link = (number: number, title: string) =>
  createMockThreadPullRequest({ number, title, repository: REPOSITORY, linkVersion: `g${number}` });

function answerWith(stack: PullRequestStackMembership): void {
  readStacks.mockResolvedValue({ ok: true, stacks: [{ owner: "Mzeey-Empire", repository: "mcode", stack }] });
}

function renderChip(number: number, threadId: string | null = THREAD_ID) {
  const detail = createPullRequestDetail({ identity: { ...FIXTURE_IDENTITY, number }, title: `Title ${number}` });
  return render(
    <TooltipProvider>
      <PullRequestDetailStackChip detail={detail} threadId={threadId} />
    </TooltipProvider>,
  );
}

describe("PullRequestDetailStackChip", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    usePullRequestStackStore.setState({ byThread: {}, asked: {} });
    useDiffStore.setState({ rightPanelByThread: {}, rightPanelFallbackByWorkspace: {} });
    readStacks.mockResolvedValue({ ok: true, stacks: [] });
    useWorkspaceStore.setState({
      threads: [createMockThread({ id: THREAD_ID, workspace_id: WORKSPACE_ID, pull_requests: [link(41, "Base"), link(42, "Middle")] })],
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("shows nothing for a pull request that stands alone", async () => {
    renderChip(42);
    await act(async () => {});

    expect(screen.queryByRole("button", { name: /^Stack,/ })).not.toBeInTheDocument();
  });

  it("reports the position and size of GitHub's stack", async () => {
    answerWith(createMockPullRequestStackMembership([41, 42, 43]));
    renderChip(42);

    const chip = await screen.findByRole("button", { name: "Stack, 2 of 3" });
    expect(chip).toHaveAttribute("aria-haspopup", "menu");
    expect(chip).toHaveTextContent("2/3");
  });

  it("counts only the members still to merge", async () => {
    answerWith(createMockPullRequestStackMembership([41, 42, 43], {
      members: [
        { number: 41, state: "merged", draft: false, readiness: "ready" },
        { number: 42, state: "open", draft: false, readiness: "ready" },
        { number: 43, state: "open", draft: false, readiness: "ready" },
      ],
    }));
    renderChip(43);

    expect(await screen.findByRole("button", { name: "Stack, 2 of 2" })).toBeVisible();
  });

  it("opens a member in the thread's panel from the menu without linking it", async () => {
    const user = userEvent.setup();
    answerWith(createMockPullRequestStackMembership([41, 42, 43]));
    renderChip(42);

    await user.click(await screen.findByRole("button", { name: "Stack, 2 of 3" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitemradio").map((row) => row.textContent)).toEqual([
      "#41 Base",
      "#42 Title 42",
      "#43",
    ]);
    expect(within(menu).getByRole("menuitemradio", { name: /#42/ })).toHaveAttribute("aria-checked", "true");

    await user.click(within(menu).getByRole("menuitemradio", { name: "#43" }));

    expect(useDiffStore.getState().rightPanelByThread[THREAD_ID]?.activeTabId).toBe("pull-request:mzeey-empire/mcode#43");
    expect(useWorkspaceStore.getState().threads[0]?.pull_requests.map((entry) => entry.number)).toEqual([41, 42]);
  });

  it("opens a member on the Pull requests screen when there is no thread", async () => {
    const user = userEvent.setup();
    answerWith(createMockPullRequestStackMembership([41, 42]));
    renderChip(42, null);

    await user.click(await screen.findByRole("button", { name: "Stack, 2 of 2" }));
    await user.click(await within(await screen.findByRole("menu")).findByRole("menuitemradio", { name: "#41" }));

    expect(useUiStore.getState().primarySurface).toBe("pullRequests");
  });

  it("chains pull requests from their branches when GitHub reports no stack", async () => {
    useWorkspaceStore.setState({
      threads: [createMockThread({
        id: THREAD_ID,
        workspace_id: WORKSPACE_ID,
        pull_requests: [createMockThreadPullRequest({
          number: 41, title: "Base", repository: REPOSITORY, state: "open",
          headRepository: REPOSITORY, headBranch: "feature/base", baseBranch: "main",
        })],
      })],
    });
    const detail = createPullRequestDetail({
      identity: { ...FIXTURE_IDENTITY, number: 42 },
      head: { owner: "Mzeey-Empire", repository: "mcode", name: "feature/top", oid: "a".repeat(40) },
      base: { owner: "Mzeey-Empire", repository: "mcode", name: "feature/base", oid: "b".repeat(40) },
    });
    render(
      <TooltipProvider>
        <PullRequestDetailStackChip detail={detail} threadId={THREAD_ID} />
      </TooltipProvider>,
    );

    expect(await screen.findByRole("button", { name: "Stack, 2 of 2" })).toBeVisible();
  });
});
