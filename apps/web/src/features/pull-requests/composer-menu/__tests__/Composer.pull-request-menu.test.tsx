/**
 * The composer's `#` menu in the real Composer: the live Lexical editor, the `#` plugin, the menu hook and tray,
 * the chip, and Send are wired together, so each assertion reads what the user would see or what leaves the app.
 */
import type { PullRequestTarget } from "@mcode/contracts/github";
import type { ThreadPullRequest } from "@mcode/contracts/models/thread-pull-request";
import { createMockThread, createMockThreadPullRequest, createMockWorkspace } from "@mcode/contracts/testing";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { $getRoot, $getSelection, CONTROLLED_TEXT_INSERTION_COMMAND, getNearestEditorFromDOMNode, type LexicalEditor } from "lexical";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTransport } from "@/__tests__/mocks/transport";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Composer } from "@/features/conversation/composer/Composer";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useComposerDraftStore } from "@/stores/composerDraftStore";
import { resetThreadStoreForTests } from "@/stores/thread-store-test-utils";
import { useWorkspaceGithubRepositoryStore } from "../../tokens/workspaceGithubRepositoryStore";

vi.mock("@/transport", async () => ({
  ...(await vi.importActual("@/transport")),
  getTransport: () => mockTransport,
}));

vi.mock("@/components/chat/ModelSelector", () => ({ ModelSelector: () => <div /> }));
vi.mock("@/components/chat/SpellcheckContextMenu", () => ({ SpellcheckContextMenu: () => <div /> }));
vi.mock("@/components/chat/ComposerQueueList", () => ({ ComposerQueueList: () => <div /> }));

const originalResizeObserver = globalThis.ResizeObserver;
const originalScrollIntoView = Element.prototype.scrollIntoView;
const originalRangeRect = Range.prototype.getBoundingClientRect;

beforeAll(() => {
  if (typeof window.ResizeObserver === "undefined") {
    window.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  Element.prototype.scrollIntoView = () => {};
  // Lexical measures the caret range after each edit; jsdom has no layout for ranges.
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});

afterAll(() => {
  if (originalResizeObserver === undefined) Reflect.deleteProperty(globalThis, "ResizeObserver");
  else globalThis.ResizeObserver = originalResizeObserver;
  Element.prototype.scrollIntoView = originalScrollIntoView;
  Range.prototype.getBoundingClientRect = originalRangeRect;
});

const listPullRequestTargets = vi.mocked(mockTransport.listPullRequestTargets);
const getRemoteUrl = vi.mocked(mockTransport.getRemoteUrl);
const sendMessage = vi.mocked(mockTransport.sendMessage);
const linkThreadPullRequest = vi.mocked(mockTransport.linkThreadPullRequest);

function target(number: number, title: string, state: PullRequestTarget["state"]): PullRequestTarget {
  return { number, title, headRefName: `branch-${number}`, author: "octo", isCrossRepository: false, url: `https://github.com/acme/app/pull/${number}`, state };
}

const REPOSITORY_TARGETS: readonly PullRequestTarget[] = [
  target(417, "Faster thread search on large projects", "open"),
  target(418, "Fix sidebar fade at narrow widths", "open"),
  target(401, "Drop the legacy pr_number column", "closed"),
];
const MERGED_BY_NUMBER = target(41, "Retry a flaky git fetch on startup", "merged");

const LINKS: ThreadPullRequest[] = [
  createMockThreadPullRequest({ number: 412, repository: "acme/app", title: "Link pull requests to threads", state: "open" }),
  createMockThreadPullRequest({ number: 398, repository: "acme/app", title: "Move links into their own table", state: "merged" }),
];

/** Every cache outlives a test, so each test gets its own workspace. */
let sequence = 0;
let workspaceId = "";

function seedThread(links: ThreadPullRequest[] = LINKS) {
  const workspace = createMockWorkspace({ id: workspaceId, is_git_repo: true });
  const thread = createMockThread({ id: "thread-1", workspace_id: workspaceId, mode: "direct", provider: "claude", pull_requests: links });
  useWorkspaceStore.setState({
    workspaces: [workspace],
    activeWorkspaceId: workspaceId,
    threads: [thread],
    activeThreadId: thread.id,
    newThreadMode: "direct",
    newThreadBranch: "main",
    selectedWorktree: null,
  });
}

function answerSearches(): void {
  listPullRequestTargets.mockImplementation(async (params) => {
    const query = params.query ?? "";
    const items = /^\d+$/.test(query)
      ? [MERGED_BY_NUMBER, ...REPOSITORY_TARGETS].filter((item) => String(item.number) === query)
      : [...REPOSITORY_TARGETS].filter((item) => item.title.toLowerCase().includes(query.toLowerCase()));
    return { ok: true, items, total: items.length, nextCursor: null };
  });
}

function renderComposer() {
  return render(
    <TooltipProvider>
      <Composer threadId="thread-1" workspaceId={workspaceId} />
    </TooltipProvider>,
  );
}

async function openComposer() {
  renderComposer();
  const editorElement = await screen.findByRole("textbox", { name: "Message Mcode" });
  const editor = getNearestEditorFromDOMNode(editorElement);
  if (!editor) throw new Error("composer textbox is not a Lexical editor");
  const lexical: LexicalEditor = editor;
  const user = userEvent.setup();
  await user.click(editorElement);
  await act(async () => {
    lexical.update(() => {
      if (!$getSelection()) $getRoot().selectEnd();
    }, { discrete: true });
  });

  async function type(text: string) {
    for (const character of text) {
      await act(async () => {
        lexical.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, character);
      });
    }
  }

  return { editor: editorElement, user, type };
}

function menu() {
  return screen.queryByRole("listbox", { name: "Pull requests" });
}

async function findMenu() {
  return waitFor(() => {
    const listbox = menu();
    if (!listbox) throw new Error("the # menu is not open");
    return listbox;
  });
}

function optionLabels(listbox: HTMLElement): string[] {
  return within(listbox).getAllByRole("option").map((option) => option.textContent ?? "");
}

describe("the composer's # menu", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sequence += 1;
    workspaceId = `ws-hash-${sequence}`;
    resetThreadStoreForTests({ runningThreadIds: new Set() });
    useComposerDraftStore.setState({ drafts: {}, pendingPrefill: null });
    useWorkspaceGithubRepositoryStore.setState({ repositories: {}, pending: {} });
    getRemoteUrl.mockResolvedValue({ webUrl: "https://github.com/acme/app", label: "app" });
    sendMessage.mockResolvedValue(undefined);
    answerSearches();
    seedThread();
  });

  afterEach(() => cleanup());

  it("lists this thread's links first, then the repository's pull requests, each with its state for screen readers", async () => {
    const { type } = await openComposer();

    await type("Stack this on #");

    const listbox = await findMenu();
    await waitFor(() => expect(within(listbox).getAllByRole("group").map((group) => group.getAttribute("aria-label"))).toEqual(["This thread", "Repository"]));
    expect(optionLabels(listbox)).toEqual([
      "#412Link pull requests to threads, Open",
      "#398Move links into their own table, Merged",
      "#417Faster thread search on large projects, Open",
      "#418Fix sidebar fade at narrow widths, Open",
      "#401Drop the legacy pr_number column, Closed",
    ]);
  });

  it("finds a merged pull request by its exact number", async () => {
    const { type } = await openComposer();

    await type("#41");

    const listbox = await findMenu();
    // The linked #412 starts with 41, so it stays under This thread; the exact number comes from the search.
    await waitFor(() => expect(optionLabels(listbox)).toEqual([
      "#412Link pull requests to threads, Open",
      "#41Retry a flaky git fetch on startup, Merged",
    ]));
    const repositoryGroup = within(listbox).getByRole("group", { name: "Repository" });
    expect(within(repositoryGroup).getByRole("option")).toHaveTextContent("#41Retry a flaky git fetch on startup");
  });

  it("narrows by a title word and keeps a linked match above the repository's", async () => {
    const { type } = await openComposer();

    await type("#thread");

    const listbox = await findMenu();
    await waitFor(() => expect(optionLabels(listbox)).toEqual([
      "#412Link pull requests to threads, Open",
      "#417Faster thread search on large projects, Open",
    ]));
  });

  it("finds a link by several words of its title, typed with spaces", async () => {
    const { type } = await openComposer();

    await type("#link threads");

    const listbox = await findMenu();
    await waitFor(() => expect(optionLabels(listbox)).toEqual(["#412Link pull requests to threads, Open"]));
  });

  it("closes on a space after a word that no link and no repository pull request matches, and stays closed", async () => {
    const { type } = await openComposer();
    await type("#zzz");
    expect(await screen.findByText(/No pull requests in/)).toBeInTheDocument();

    await type(" ");
    await waitFor(() => expect(screen.queryByText(/No pull requests in|Searching/)).toBeNull());

    await type("yy");
    expect(screen.queryByText(/No pull requests in|Searching/)).toBeNull();
  });

  describe("Enter after a query with a space", () => {
    it("closes the menu and leaves Enter to the composer until an arrow key moved the highlight", async () => {
      const { editor, user, type } = await openComposer();
      await type("#link threads");
      await waitFor(() => expect(optionLabels(menu()!)).toHaveLength(1));

      await user.keyboard("{Enter}");

      await waitFor(() => expect(sendMessage).toHaveBeenCalled());
      expect(sendMessage.mock.calls.at(-1)?.[0]?.content).toBe("#link threads");
      expect(menu()).toBeNull();
      expect(editor.querySelector("[data-pull-request-token=composer]")).toBeNull();
    });

    it("picks the highlighted row once an arrow key moved it", async () => {
      const { editor, user, type } = await openComposer();
      await type("#link threads");
      await waitFor(() => expect(optionLabels(menu()!)).toHaveLength(1));

      await user.keyboard("{ArrowDown}{Enter}");

      await waitFor(() => expect(editor.querySelector("[data-pull-request-token=composer]")).toHaveTextContent("#412"));
      expect(editor.textContent).not.toContain("link threads");
      expect(sendMessage).not.toHaveBeenCalled();
    });
  });

  it("bolds the title letters a fuzzy match used, such as a word's initials", async () => {
    const { type } = await openComposer();

    await type("#lprt");

    const listbox = await findMenu();
    const option = await waitFor(() => within(listbox).getByRole("option", { name: /#412/ }));
    expect([...option.querySelectorAll("b")].map((bold) => bold.textContent)).toEqual(["L", "p", "r", "t"]);
  });

  it("shows the linked pull requests and one searching row while the search runs", async () => {
    let finish: (value: Awaited<ReturnType<typeof mockTransport.listPullRequestTargets>>) => void = () => {};
    listPullRequestTargets.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const { type } = await openComposer();

    await type("#");

    const listbox = await findMenu();
    expect(optionLabels(listbox)).toHaveLength(2);
    expect(await screen.findByText(/Searching/)).toHaveTextContent("Searching acme/app");

    await act(async () => finish({ ok: true, items: [REPOSITORY_TARGETS[0]!], total: 1, nextCursor: null }));
    await waitFor(() => expect(optionLabels(menu()!)).toHaveLength(3));
    expect(screen.queryByText(/Searching/)).toBeNull();
  });

  it("says nothing matches when neither the links nor the repository do", async () => {
    const { type } = await openComposer();

    await type("#zzz");

    expect(await screen.findByText(/No pull requests in/)).toHaveTextContent("No pull requests in acme/app match “zzz”");
    expect(menu()).toBeNull();
  });

  it("keeps the linked pull requests pickable when the search fails, and Retry loads the repository's", async () => {
    listPullRequestTargets.mockResolvedValueOnce({ ok: false, error: { code: "rate_limited", message: "GitHub rate limit reached." } });
    const { type, user } = await openComposer();

    await type("#");

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Couldn't search acme/app");
    expect(optionLabels(await findMenu())).toEqual([
      "#412Link pull requests to threads, Open",
      "#398Move links into their own table, Merged",
    ]);

    await user.click(within(alert).getByRole("button", { name: "Retry" }));

    await waitFor(() => expect(optionLabels(menu()!)).toHaveLength(5));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says so when the folder has no GitHub repository", async () => {
    getRemoteUrl.mockResolvedValue({ webUrl: null, label: "app" });
    const { type } = await openComposer();

    await type("See #");

    expect(await screen.findByText("No GitHub repository in this folder")).toBeInTheDocument();
    expect(menu()).toBeNull();
    expect(listPullRequestTargets).not.toHaveBeenCalled();
  });

  it("opens only at the start of a word and closes when a space ends it", async () => {
    const { type } = await openComposer();

    await type("issue#12");
    expect(menu()).toBeNull();

    await type(" #");
    await findMenu();

    await type(" ");
    await waitFor(() => expect(menu()).toBeNull());
  });

  it("moves the highlight with the arrow keys and points the editor at it", async () => {
    const { editor, user, type } = await openComposer();
    await type("#");
    const listbox = await findMenu();
    const options = within(listbox).getAllByRole("option");
    expect(editor).toHaveAttribute("aria-controls", listbox.id);
    expect(options[0]).toHaveAttribute("aria-selected", "true");

    await user.keyboard("{ArrowDown}");

    await waitFor(() => expect(options[1]).toHaveAttribute("aria-selected", "true"));
    expect(editor).toHaveAttribute("aria-activedescendant", options[1]!.id);
    expect(options[0]).toHaveAttribute("aria-selected", "false");
  });

  it("keeps the typed # and query and appends a space when Escape dismisses it", async () => {
    const { editor, user, type } = await openComposer();
    await type("Stack this on #41");
    await findMenu();

    await user.keyboard("{Escape}");

    await waitFor(() => expect(menu()).toBeNull());
    expect(editor.textContent).toBe("Stack this on #41 ");
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it.each(["{Enter}", "{Tab}"])("turns the pick into a chip with its icon and number only on %s, and Send carries the address", async (key) => {
    const { editor, user, type } = await openComposer();
    await type("Stack this on #");
    await findMenu();

    await user.keyboard(key);

    const chip = await waitFor(() => {
      const found = editor.querySelector<HTMLElement>("[data-pull-request-token=composer]");
      if (!found) throw new Error("no chip yet");
      return found;
    });
    expect(chip).toHaveTextContent("#412");
    expect(chip).toHaveAccessibleName("Pull request #412, open, Link pull requests to threads");
    expect(chip.textContent).not.toContain("Link pull requests");
    expect(menu()).toBeNull();

    await user.click(screen.getByLabelText("Send message"));

    await waitFor(() => expect(sendMessage).toHaveBeenCalled());
    const command = sendMessage.mock.calls.at(-1)?.[0];
    expect(command?.content).toBe("Stack this on https://github.com/acme/app/pull/412");
    expect(command?.mentions ?? []).toEqual([]);
    expect(linkThreadPullRequest).not.toHaveBeenCalled();
  });

  it("picks a repository pull request and sends its address without linking it", async () => {
    const { editor, user, type } = await openComposer();
    await type("#fade");
    await waitFor(() => expect(optionLabels(menu()!)).toEqual(["#418Fix sidebar fade at narrow widths, Open"]));

    await user.click(within(menu()!).getByRole("option", { name: /#418/ }));
    await waitFor(() => expect(editor.querySelector("[data-pull-request-token=composer]")).toHaveTextContent("#418"));
    await user.click(screen.getByLabelText("Send message"));

    await waitFor(() => expect(sendMessage).toHaveBeenCalled());
    expect(sendMessage.mock.calls.at(-1)?.[0]?.content).toBe("https://github.com/acme/app/pull/418");
    expect(linkThreadPullRequest).not.toHaveBeenCalled();
  });

  it("brings the title back on hover without click hints", async () => {
    const { editor, user, type } = await openComposer();
    await type("#");
    await findMenu();
    await user.keyboard("{Enter}");
    const chip = await waitFor(() => {
      const found = editor.querySelector<HTMLElement>("[data-pull-request-token=composer]");
      if (!found) throw new Error("no chip yet");
      return found;
    });

    await user.hover(chip);

    expect(await screen.findByText("Link pull requests to threads", { selector: "div" })).toBeInTheDocument();
    expect(screen.queryByText(/^Click:/)).toBeNull();
  });

  it("shows the address, not the chip, when an unsent draft comes back, and sends the same reference", async () => {
    const first = await openComposer();
    await first.type("Stack this on #");
    await findMenu();
    await first.user.keyboard("{Enter}");
    await waitFor(() => expect(first.editor.querySelector("[data-pull-request-token=composer]")).not.toBeNull());
    cleanup();

    const restored = await openComposer();

    await waitFor(() => expect(restored.editor.textContent).toContain("https://github.com/acme/app/pull/412"));
    expect(restored.editor.querySelector("[data-pull-request-token]")).toBeNull();
    await restored.user.click(screen.getByLabelText("Send message"));
    await waitFor(() => expect(sendMessage).toHaveBeenCalled());
    expect(sendMessage.mock.calls.at(-1)?.[0]?.content).toBe("Stack this on https://github.com/acme/app/pull/412");
  });
});
