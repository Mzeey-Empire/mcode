import type { PullRequestFile } from "@mcode/contracts/pull-requests";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { PullRequestCodeFileTree, type PullRequestCodeFileTreeProps } from "../PullRequestCodeFileTree";

function file(path: string): PullRequestFile {
  return {
    locator: `loc_${path}`,
    path,
    previousPath: null,
    changeType: "modified",
    additions: 1,
    deletions: 1,
    changes: 2,
    blobOid: "c".repeat(40),
    patchStatus: "available",
  };
}

async function renderTree(paths: string[], overrides: Partial<PullRequestCodeFileTreeProps> = {}) {
  const props: PullRequestCodeFileTreeProps = {
    files: paths.map(file),
    activePath: null,
    viewedPaths: {},
    threadCounts: {},
    hasMoreFiles: false,
    onFilterActive: vi.fn(),
    onSelect: vi.fn(),
    ...overrides,
  };
  render(<PullRequestCodeFileTree {...props} />);
  await act(async () => {});
  return props;
}

const filterBox = () => screen.getByRole("textbox", { name: "Filter files" });
const resultPaths = () =>
  within(screen.getByRole("listbox", { name: "Matching files" }))
    .getAllByRole("option")
    .map((option) => option.getAttribute("data-tree-file"));

describe("PullRequestCodeFileTree search", () => {
  it("shows the tree until something is typed", async () => {
    await renderTree(["apps/web/store.ts", "docs/guide.md"]);

    expect(screen.getByRole("tree", { name: "Changed files tree" })).toBeVisible();
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });

  it("finds a file from letters that are not a substring of its path", async () => {
    await renderTree(["apps/web/src/store.ts", "packages/shared/auth/session-token.ts", "docs/guide.md"]);

    await userEvent.type(filterBox(), "sesstok");

    expect(resultPaths()).toEqual(["packages/shared/auth/session-token.ts"]);
  });

  it("ranks a file name match above a folder match, whatever order GitHub listed them in", async () => {
    await renderTree(["docs/review/notes.md", "apps/web/src/review.ts"]);

    await userEvent.type(filterBox(), "review");

    expect(resultPaths()).toEqual(["apps/web/src/review.ts", "docs/review/notes.md"]);
  });

  it("marks the matched letters in the name and the folder", async () => {
    await renderTree(["docs/review/notes.md"]);

    await userEvent.type(filterBox(), "revnotes");

    const marked = Array.from(screen.getByRole("option").querySelectorAll("mark"), (mark) => mark.textContent);
    expect(marked).toEqual(["notes", "rev"]);
  });

  it("moves the selection with the arrow keys and opens the selected file on Enter", async () => {
    const { onSelect } = await renderTree(["src/alpha.ts", "src/alpine.ts", "src/other.ts"]);

    await userEvent.type(filterBox(), "alp");
    expect(screen.getByRole("option", { name: "src/alpha.ts" })).toHaveAttribute("aria-selected", "true");

    await userEvent.keyboard("{ArrowDown}");
    expect(screen.getByRole("option", { name: "src/alpine.ts" })).toHaveAttribute("aria-selected", "true");
    expect(filterBox()).toHaveAttribute("aria-activedescendant", screen.getByRole("option", { name: "src/alpine.ts" }).id);

    await userEvent.keyboard("{Enter}");
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("src/alpine.ts");

    await userEvent.keyboard("{ArrowUp}");
    expect(screen.getByRole("option", { name: "src/alpha.ts" })).toHaveAttribute("aria-selected", "true");
  });

  it("names the selected result with a valid id when file paths contain spaces", async () => {
    await renderTree(["docs/release notes.md", "docs/release plan.md"]);

    await userEvent.type(filterBox(), "release");
    await userEvent.keyboard("{ArrowDown}");

    const activeId = filterBox().getAttribute("aria-activedescendant") ?? "";
    const optionIds = screen.getAllByRole("option").map((option) => option.id);
    expect(activeId).not.toMatch(/\s/);
    expect(optionIds.every((id) => id !== "" && !/\s/.test(id))).toBe(true);
    expect(new Set(optionIds).size).toBe(2);
    const selectedOption = screen.getAllByRole("option").find((option) => option.getAttribute("aria-selected") === "true");
    expect(selectedOption).toHaveAttribute("id", activeId);
  });

  it("opens a result on click", async () => {
    const { onSelect } = await renderTree(["src/alpha.ts", "src/alpine.ts"]);

    await userEvent.type(filterBox(), "alp");
    await userEvent.click(screen.getByRole("option", { name: "src/alpine.ts" }));

    expect(onSelect).toHaveBeenCalledExactlyOnceWith("src/alpine.ts");
  });

  it("clears the filter on Escape and brings the tree back", async () => {
    await renderTree(["src/alpha.ts", "docs/guide.md"]);

    await userEvent.type(filterBox(), "alp");
    await userEvent.keyboard("{Escape}");

    expect(filterBox()).toHaveValue("");
    expect(screen.getByRole("tree", { name: "Changed files tree" })).toBeVisible();
  });

  it("says when nothing matches", async () => {
    await renderTree(["src/alpha.ts"]);

    await userEvent.type(filterBox(), "zzz");

    expect(screen.getByText("No file matches")).toBeVisible();
  });

  it("asks for the remaining files as soon as a filter is typed", async () => {
    const { onFilterActive } = await renderTree(["src/alpha.ts"], { hasMoreFiles: true });

    await userEvent.type(filterBox(), "a");

    expect(onFilterActive).toHaveBeenCalled();
  });
});
