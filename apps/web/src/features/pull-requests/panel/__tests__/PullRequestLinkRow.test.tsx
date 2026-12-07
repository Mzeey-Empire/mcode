import type { PullRequestTarget } from "@mcode/contracts/github";
import type { ThreadPullRequest } from "@mcode/contracts/models/thread-pull-request";
import type { ThreadPullRequestLinkResult } from "@mcode/contracts/thread-pull-request-links";
import { createMockThread, createMockThreadPullRequest } from "@mcode/contracts/testing";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTransport } from "@/__tests__/mocks/transport";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useDiffStore } from "@/stores/diffStore";
import { useToastStore } from "@/stores/toastStore";
import { PullRequestsListPanel } from "../PullRequestsListPanel";
import { usePullRequestPanelStore } from "../pullRequestPanelStore";

vi.mock("@/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/transport")>()),
  getTransport: () => mockTransport,
}));

const THREAD_ID = "thread-1";
const linkThreadPullRequest = vi.mocked(mockTransport.linkThreadPullRequest);
const unlinkThreadPullRequest = vi.mocked(mockTransport.unlinkThreadPullRequest);
const listPullRequestTargets = vi.mocked(mockTransport.listPullRequestTargets);

/** The suggestion cache outlives a test, so each test searches its own workspace. */
let workspaceNumber = 0;
let workspaceId = "";

function target(number: number, title: string, state: PullRequestTarget["state"]): PullRequestTarget {
  return { number, title, headRefName: `branch-${number}`, author: "octo", isCrossRepository: false, url: `https://github.com/acme/app/pull/${number}`, state };
}

const TARGETS: readonly PullRequestTarget[] = [
  target(42, "Cache the lookup", "open"),
  target(45, "Fix the flaky retry", "open"),
  target(46, "Add the link field", "open"),
  target(47, "Draft idea", "draft"),
  target(48, "Old merge", "merged"),
  target(49, "Abandoned try", "closed"),
];

const LINKS: ThreadPullRequest[] = [
  createMockThreadPullRequest({ number: 42, repository: "acme/app", title: "Cache the lookup", source: "manual", linkVersion: "g1" }),
  createMockThreadPullRequest({ number: 45, state: "unresolved", repository: null, title: null, linkVersion: null }),
];

function linked(number: number): ThreadPullRequestLinkResult {
  return {
    outcome: "linked",
    link: createMockThreadPullRequest({ number, repository: "acme/app", title: `Linked ${number}`, source: "manual", linkVersion: "g2" }),
  };
}

function renderList() {
  return render(
    <TooltipProvider>
      <PullRequestsListPanel workspaceId={workspaceId} threadId={THREAD_ID} />
    </TooltipProvider>,
  );
}

async function openField(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Link pull request" }));
  return screen.getByRole("combobox", { name: "Link pull request" });
}

function rowIds(): Array<string | null> {
  return [...document.querySelectorAll("[data-pull-request-row]")].map((row) => row.getAttribute("data-pull-request-row"));
}

describe("PullRequestLinkRow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    workspaceNumber += 1;
    workspaceId = `ws-link-${workspaceNumber}`;
    usePullRequestPanelStore.setState({ resolutions: {}, lists: {} });
    useDiffStore.setState({ rightPanelByThread: {}, rightPanelFallbackByWorkspace: {} });
    useToastStore.setState({ toasts: [] });
    useWorkspaceStore.setState({
      linkChecks: {},
      threads: [createMockThread({ id: THREAD_ID, workspace_id: workspaceId, pull_requests: LINKS })],
    });
    listPullRequestTargets.mockImplementation(async (params) => {
      const query = (params.query ?? "").toLowerCase();
      const items = TARGETS.filter((item) => !query || String(item.number).startsWith(query) || item.title.toLowerCase().includes(query));
      return { ok: true, items, total: items.length, nextCursor: null };
    });
    vi.mocked(mockTransport.checkStatus).mockResolvedValue({ threadId: THREAD_ID, links: [] });
  });

  afterEach(() => {
    cleanup();
  });

  it("turns the add row into a field that suggests pull requests of every state", async () => {
    const user = userEvent.setup();
    renderList();
    await act(async () => {});

    await openField(user);

    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual([
      expect.stringContaining("#42"),
      expect.stringContaining("#45"),
      expect.stringContaining("#46"),
      expect.stringContaining("#47"),
      expect.stringContaining("#48"),
    ]);
    expect(listPullRequestTargets).toHaveBeenCalledWith(expect.objectContaining({ workspaceId, states: ["open", "closed", "merged"] }));
  });

  it("picks with the arrow keys and Enter, links the pull request by address, and shows its row", async () => {
    const user = userEvent.setup();
    linkThreadPullRequest.mockResolvedValue(linked(47));
    renderList();
    await act(async () => {});
    const field = await openField(user);
    await screen.findAllByRole("option");

    // 46 leads the pickable ones (42 is linked, 45 is number-only); ArrowDown moves to 47.
    await user.keyboard("{ArrowDown}");
    expect(field).toHaveAttribute("aria-activedescendant", expect.stringMatching(/-47$/));
    await user.keyboard("{Enter}");

    expect(linkThreadPullRequest).toHaveBeenCalledWith(THREAD_ID, "https://github.com/acme/app/pull/47");
    expect(await screen.findByRole("button", { name: /Linked 47/ })).toBeVisible();
    expect(rowIds()).toContain("acme/app#47");
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  });

  it("says Linked on a pull request the thread holds and never links it", async () => {
    const user = userEvent.setup();
    renderList();
    await act(async () => {});
    const field = await openField(user);
    await user.type(field, "#42");

    const option = await screen.findByRole("option", { name: /#42/ });
    expect(within(option).getByText("Linked")).toBeVisible();
    expect(option).toHaveAttribute("aria-disabled", "true");
    await user.click(option);
    await user.keyboard("{Enter}");
    expect(linkThreadPullRequest).not.toHaveBeenCalled();
  });

  it("names the number-only link that holds a number, unlinks it from its row, and then links that number", async () => {
    const user = userEvent.setup();
    unlinkThreadPullRequest.mockResolvedValue({ outcome: "wasLinked" });
    linkThreadPullRequest.mockResolvedValue(linked(45));
    renderList();
    await act(async () => {});
    const field = await openField(user);
    await user.type(field, "45");

    const blocked = await screen.findByRole("option", { name: /Unlink the number-only #45 first/ });
    expect(blocked).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Enter}");
    expect(linkThreadPullRequest).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Unlink #45" }));

    expect(unlinkThreadPullRequest).toHaveBeenCalledWith(THREAD_ID, 45);
    expect(screen.queryByLabelText(/#45, unknown repository/)).not.toBeInTheDocument();
    const freed = await screen.findByRole("option", { name: /#45.*Fix the flaky retry/ });
    expect(freed).not.toHaveAttribute("aria-disabled");
    // The unlink refreshes the search, and Enter ignores rows until that search settles and highlights one.
    await waitFor(() => expect(field).toHaveAttribute("aria-activedescendant", freed.id));
    await user.click(field);
    await user.keyboard("{Enter}");
    expect(linkThreadPullRequest).toHaveBeenCalledWith(THREAD_ID, "https://github.com/acme/app/pull/45");
    expect(await screen.findByRole("button", { name: /Linked 45/ })).toBeVisible();
  });

  it("keeps the number-only link and says so when the server cannot be reached to unlink it", async () => {
    const user = userEvent.setup();
    unlinkThreadPullRequest.mockRejectedValue(new Error("offline"));
    renderList();
    await act(async () => {});

    await user.click(screen.getByRole("button", { name: "Unlink #45" }));

    expect(screen.getByLabelText(/#45, unknown repository/)).toBeVisible();
    expect(useToastStore.getState().toasts[0]).toMatchObject({ kind: "failed", title: "Couldn’t unlink #45", meta: "offline" });
  });

  it.each<[string, ThreadPullRequestLinkResult, string]>([
    ["another repository", { outcome: "otherRepository", reason: "PR must belong to the workspace repository (acme/app)." }, "PR must belong to the workspace repository (acme/app)."],
    ["a number held by a number-only link", { outcome: "numberTaken", link: LINKS[1]! }, "Unlink the number-only #45 first"],
    ["a number held by another repository", { outcome: "numberTaken", link: createMockThreadPullRequest({ number: 9, repository: "acme/other" }) }, "#9 is already linked from acme/other."],
    ["a pull request that is already linked", { outcome: "alreadyLinked", link: LINKS[0]! }, "#42 is already linked to this thread."],
    ["an address that is not a pull request", { outcome: "invalid", reason: "Expected a GitHub pull request URL." }, "Expected a GitHub pull request URL."],
    ["a pull request GitHub cannot read", { outcome: "unreadable", reason: "GitHub could not read this pull request." }, "GitHub could not read this pull request."],
  ])("shows the outcome of %s under the field and keeps the text", async (_name, result, message) => {
    const user = userEvent.setup();
    linkThreadPullRequest.mockResolvedValue(result);
    renderList();
    await act(async () => {});
    const field = await openField(user);

    await user.type(field, "https://github.com/acme/app/pull/9{Enter}");

    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(linkThreadPullRequest).toHaveBeenCalledWith(THREAD_ID, "https://github.com/acme/app/pull/9");
    expect(field).toHaveValue("https://github.com/acme/app/pull/9");
    expect(rowIds()).toEqual(["acme/app#42"]);
  });

  it("shows a pasted address from another repository as Another repository, and the server's reason on Enter", async () => {
    const user = userEvent.setup();
    linkThreadPullRequest.mockResolvedValue({ outcome: "otherRepository", reason: "PR must belong to the workspace repository (acme/app)." });
    renderList();
    await act(async () => {});
    const field = await openField(user);

    await user.type(field, "https://github.com/other/lib/pull/9");

    const option = await screen.findByRole("option", { name: /other\/lib #9/ });
    expect(within(option).getByText("Another repository")).toBeVisible();
    expect(within(option).getByRole("img", { name: "Unknown pull request state" })).toBeVisible();
    expect(listPullRequestTargets).not.toHaveBeenCalledWith(expect.objectContaining({ query: "9" }));
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent("PR must belong to the workspace repository (acme/app).");
  });

  it("says when nothing matches", async () => {
    const user = userEvent.setup();
    renderList();
    await act(async () => {});
    const field = await openField(user);

    await user.type(field, "zzz");

    expect(await screen.findByText(/No pull request in/)).toHaveTextContent("No pull request in acme/app matches “zzz”");
  });

  it("closes on Escape and returns focus to the add row", async () => {
    const user = userEvent.setup();
    renderList();
    await act(async () => {});
    await openField(user);

    await user.keyboard("{Escape}");

    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Link pull request" })).toHaveFocus();
  });

  it("offers the link field on a thread with no links", async () => {
    useWorkspaceStore.setState({ threads: [createMockThread({ id: THREAD_ID, workspace_id: workspaceId, pull_requests: [] })] });
    renderList();
    await act(async () => {});

    expect(screen.getByTestId("pull-requests-empty")).toBeVisible();
    expect(screen.getByRole("button", { name: "Link pull request" })).toBeVisible();
  });
});
