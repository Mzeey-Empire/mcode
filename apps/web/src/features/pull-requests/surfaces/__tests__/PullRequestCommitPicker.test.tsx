import type { PullRequestCommitsResult } from "@mcode/contracts/pull-requests";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockTransport } from "@/__tests__/mocks/transport";
import { installListboxLayout, scrollListTo } from "@/__tests__/helpers/picker-layout";
import {
  createCommitsResult,
  createPullRequestCommit,
  FIXTURE_IDENTITY,
  fixtureOid,
} from "../../__tests__/fixtures";
import { usePullRequestCommitsStore } from "../../state/pullRequestCommitsStore";
import { PullRequestCommitPicker } from "../PullRequestCommitPicker";

vi.mock("@/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/transport")>()),
  getTransport: () => mockTransport,
}));

installListboxLayout();

const HEAD = "a".repeat(40);

/** Pages of 30 newest first, as the server serves them: page 1 holds commits 34..5, page 2 holds 4..1. */
function serveThirtyFourCommits() {
  const newestFirst = Array.from({ length: 34 }, (_, index) => createPullRequestCommit(34 - index));
  const commits = vi.fn(
    async (request: { cursor?: string }): Promise<PullRequestCommitsResult> =>
      request.cursor
        ? createCommitsResult(newestFirst.slice(30), null, HEAD)
        : createCommitsResult(newestFirst.slice(0, 30), "cursor-2", HEAD),
  );
  vi.mocked(mockTransport.getPullRequestCommits).mockImplementation(commits);
  return commits;
}

async function renderPicker(selectedOid: string | null = null) {
  usePullRequestCommitsStore
    .getState()
    .activate({ viewerNodeId: "VIEWER_1", identity: FIXTURE_IDENTITY, headOid: HEAD });
  await act(async () => {
    await usePullRequestCommitsStore.getState().loadMore();
  });
  const onSelect = vi.fn();
  render(<PullRequestCommitPicker selectedOid={selectedOid} changedFiles={5} onSelect={onSelect} />);
  return { onSelect };
}

describe("PullRequestCommitPicker", () => {
  beforeEach(() => {
    usePullRequestCommitsStore.getState().reset();
    vi.mocked(mockTransport.getPullRequestCommits).mockReset();
  });

  it("stays one button for a 34-commit pull request and lists All commits first", async () => {
    serveThirtyFourCommits();
    await renderPicker();

    expect(screen.getAllByRole("button")).toHaveLength(1);
    const trigger = screen.getByRole("button", { name: "Comparison: All commits" });
    await userEvent.click(trigger);

    const options = await screen.findAllByRole("option");
    expect(options[0]).toHaveTextContent("All commits");
    expect(options[0]).toHaveTextContent("5 files");
    expect(options[0]).toHaveAttribute("aria-selected", "true");
    expect(options[1]).toHaveTextContent("Commit 34");
    expect(options[1]).toHaveTextContent(fixtureOid(34).slice(0, 7));
    expect(screen.getByText("30+ commits")).toBeVisible();
  });

  it("pages the rest in as the list scrolls to its end", async () => {
    const commits = serveThirtyFourCommits();
    await renderPicker();
    await userEvent.click(screen.getByRole("button", { name: "Comparison: All commits" }));
    await screen.findAllByRole("option");

    scrollListTo(0);

    expect(await screen.findByText("34 commits")).toBeVisible();
    expect(commits).toHaveBeenCalledTimes(2);
  });

  it("searches the whole list by subject and by SHA prefix, and says when nothing matches", async () => {
    const commits = serveThirtyFourCommits();
    await renderPicker();
    await userEvent.click(screen.getByRole("button", { name: "Comparison: All commits" }));
    const search = await screen.findByRole("combobox");

    // Commit 3 sits on the second page: a search loads it instead of hiding it behind paging.
    await userEvent.type(search, "Commit 3 ");
    await userEvent.clear(search);
    await userEvent.type(search, fixtureOid(3).slice(0, 5));
    await waitFor(() => expect(commits).toHaveBeenCalledTimes(2));
    const second = await screen.findAllByRole("option");
    expect(second).toHaveLength(1);
    expect(second[0]).toHaveTextContent("Commit 3");
    expect(screen.queryByRole("option", { name: /All commits/ })).not.toBeInTheDocument();

    await userEvent.clear(search);
    await userEvent.type(search, "Commit 34");
    const bySubject = await screen.findAllByRole("option");
    expect(bySubject).toHaveLength(1);
    expect(bySubject[0]).toHaveTextContent("Commit 34");

    await userEvent.clear(search);
    await userEvent.type(search, fixtureOid(12).slice(0, 5));
    const only = await screen.findAllByRole("option");
    expect(only).toHaveLength(1);
    expect(only[0]).toHaveTextContent("Commit 12");

    await userEvent.clear(search);
    await userEvent.type(search, "zzzz");
    expect(await screen.findByText("No commit matches")).toBeVisible();
  });

  it("names the picked commit on the trigger and reports the pick", async () => {
    serveThirtyFourCommits();
    const { onSelect } = await renderPicker(fixtureOid(7));

    expect(screen.getByRole("button", { name: `Comparison: ${fixtureOid(7).slice(0, 7)} Commit 7` })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: /Comparison:/ }));
    // Only the first rows of the list are mounted; the search brings the row to the top.
    await userEvent.type(await screen.findByRole("combobox"), "Commit 9");
    await userEvent.click(await screen.findByRole("option", { name: /Commit 9/ }));
    expect(onSelect).toHaveBeenCalledWith(fixtureOid(9));

    await userEvent.click(screen.getByRole("button", { name: /Comparison:/ }));
    await userEvent.click(await screen.findByRole("option", { name: /All commits/ }));
    expect(onSelect).toHaveBeenLastCalledWith(null);
  });
});
