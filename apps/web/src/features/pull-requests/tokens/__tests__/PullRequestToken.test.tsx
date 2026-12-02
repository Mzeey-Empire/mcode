import { getDefaultSettings, type Settings } from "@mcode/contracts/models/settings";
import type { ThreadPullRequest } from "@mcode/contracts/models/thread-pull-request";
import { createMockThread, createMockThreadPullRequest, createMockWorkspace } from "@mcode/contracts/testing";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTransport } from "@/__tests__/mocks/transport";
import { MentionedText } from "@/components/chat/MentionedText";
import { MarkdownContent } from "@/components/chat/MarkdownContent";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useDiffStore } from "@/stores/diffStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useToastStore } from "@/stores/toastStore";
import { createPullRequestDetail, createResolveResult } from "../../__tests__/fixtures";
import { usePullRequestPanelStore } from "../../panel/pullRequestPanelStore";
import { PullRequestToken } from "../PullRequestToken";
import { usePullRequestMetadataStore } from "../pullRequestMetadataStore";
import { useWorkspaceGithubRepositoryStore } from "../workspaceGithubRepositoryStore";

vi.mock("@/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/transport")>()),
  getTransport: () => mockTransport,
}));

const openUrlInPreview = vi.hoisted(() => vi.fn());
vi.mock("@/features/preview/navigation/open-url-in-preview", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/preview/navigation/open-url-in-preview")>()),
  openUrlInPreview,
}));

vi.mock("@/components/chat/CodeBlock", () => ({ CodeBlock: ({ code }: { code: string }) => <pre>{code}</pre> }));
vi.mock("@/components/chat/MermaidBlock", () => ({ default: ({ code }: { code: string }) => <div>{code}</div> }));

const THREAD_ID = "t1";
const WORKSPACE_ID = "ws-1";
const OWN_URL = "https://github.com/Acme/App/pull/412";
const OTHER_URL = "https://github.com/acme/infra/pull/88";

const resolvePullRequest = vi.mocked(mockTransport.resolvePullRequest);
const getRemoteUrl = vi.mocked(mockTransport.getRemoteUrl);
const linkThreadPullRequest = vi.mocked(mockTransport.linkThreadPullRequest);

function seedThread(links: ThreadPullRequest[] = []): void {
  useWorkspaceStore.setState({
    workspaces: [createMockWorkspace({ id: WORKSPACE_ID })],
    threads: [createMockThread({ id: THREAD_ID, workspace_id: WORKSPACE_ID, pull_requests: links })],
    activeWorkspaceId: WORKSPACE_ID,
    activeThreadId: THREAD_ID,
  });
}

function chooseLinks(links: Partial<{ [K in keyof Settings["links"]]: Partial<Settings["links"][K]> }>): void {
  const defaults = getDefaultSettings();
  useSettingsStore.setState({
    settings: {
      ...defaults,
      links: {
        pullRequest: { ...defaults.links.pullRequest, ...links.pullRequest },
        web: { ...defaults.links.web, ...links.web },
      },
    },
  });
}

function renderMarkdown(content: string, variant: "assistant" | "user" = "assistant") {
  return render(
    <TooltipProvider>
      <MarkdownContent content={content} variant={variant} />
    </TooltipProvider>,
  );
}

function ownLink(overrides: Partial<ThreadPullRequest> = {}): ThreadPullRequest {
  return createMockThreadPullRequest({ number: 412, repository: "acme/app", ...overrides });
}

function tabOpen(): boolean {
  return useDiffStore.getState().getRightPanel(WORKSPACE_ID, THREAD_ID).activeTabId === "pull-request:acme/app#412";
}

beforeEach(() => {
  vi.clearAllMocks();
  openUrlInPreview.mockClear();
  window.desktopBridge = { openExternalUrl: vi.fn(), preview: {} } as unknown as typeof window.desktopBridge;
  getRemoteUrl.mockResolvedValue({ webUrl: "https://github.com/acme/app", label: "acme/app" });
  resolvePullRequest.mockResolvedValue(createResolveResult());
  usePullRequestMetadataStore.setState({ entries: {} });
  useWorkspaceGithubRepositoryStore.setState({ repositories: {}, pending: {} });
  usePullRequestPanelStore.setState({ resolutions: {}, lists: {} });
  useDiffStore.setState({ rightPanelByThread: {}, rightPanelFallbackByWorkspace: {} });
  useToastStore.setState({ toasts: [] });
  chooseLinks({});
  seedThread();
});

afterEach(() => {
  cleanup();
  delete (window as unknown as Record<string, unknown>).desktopBridge;
});

describe("how a pull request address is drawn", () => {
  it("shortens the workspace repository's pull request to its number and names another repository in full", async () => {
    renderMarkdown(`See ${OWN_URL} and ${OTHER_URL}.`);

    expect(await screen.findByRole("link", { name: "Pull request #412" })).toHaveTextContent("#412");
    expect(screen.getByRole("link", { name: "Pull request acme/infra#88" })).toHaveTextContent("acme/infra#88");
  });

  it("shows the title and state a thread's link holds, and none for a pull request it does not link", async () => {
    seedThread([ownLink({ state: "merged", title: "Move links into their own table" })]);
    renderMarkdown(`${OWN_URL} then https://github.com/acme/app/pull/99`);

    expect(await screen.findByRole("link", { name: "Pull request #412, merged, Move links into their own table" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Pull request #99" })).toHaveTextContent(/^#99$/);
  });

  it("renders a title as text, never as markup", async () => {
    const hostile = '<img src=x onerror="alert(1)"> <b>bold</b>';
    seedThread([ownLink({ title: hostile })]);
    const { container } = renderMarkdown(OWN_URL);
    await waitFor(() => expect(useWorkspaceGithubRepositoryStore.getState().repositories[WORKSPACE_ID]).toBe("acme/app"));

    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("b")).toBeNull();
    expect(screen.getByRole("link", { name: `Pull request #412, open, ${hostile}` })).toHaveTextContent(hostile);
  });

  it("parses a trailing path, query, and fragment, and leaves other addresses as ordinary links", async () => {
    renderMarkdown(`${OWN_URL}/files?w=1#diff-3 and https://github.com/acme/app/issues/5`);

    const token = await screen.findByRole("link", { name: "Pull request #412" });
    expect(token).toHaveAttribute("href", `${OWN_URL}/files?w=1#diff-3`);
    expect(screen.getByRole("link", { name: "https://github.com/acme/app/issues/5" })).not.toHaveAttribute("data-pull-request-token");
  });

  it("keeps a link's own text, and leaves code and a bare #123 alone", () => {
    const { container } = renderMarkdown(`[the fix](${OWN_URL}) and \`${OWN_URL}\` and #123`);

    expect(screen.getByText("the fix")).toBeInTheDocument();
    expect(container.querySelector("[data-pull-request-token]")).toBeNull();
    expect(container).toHaveTextContent("and #123");
  });

  it("draws a paragraph of three pull requests as three tokens in one sentence", async () => {
    const { container } = renderMarkdown(`Stack ${OWN_URL}, then ${OTHER_URL}, then https://github.com/acme/app/pull/415 today.`);

    await screen.findByRole("link", { name: "Pull request #415" });
    expect(container.querySelectorAll("[data-pull-request-token]")).toHaveLength(3);
    expect(container.querySelectorAll("p")).toHaveLength(1);
  });

  it("draws tokens in a user's bubble and in a user's message with mentions", async () => {
    renderMarkdown(OWN_URL, "user");
    expect(await screen.findByRole("link", { name: "Pull request #412" })).toBeInTheDocument();
    cleanup();

    render(
      <TooltipProvider>
        <p>
          <MentionedText
            text={`@a.ts look at ${OWN_URL}.`}
            mentions={[{ id: "file:a.ts", kind: "file", label: "a.ts", path: "a.ts", range: { start: 0, end: 5 } }]}
            pullRequestTokens
          />
        </p>
      </TooltipProvider>,
    );
    expect(await screen.findByRole("link", { name: "Pull request #412" })).toHaveAttribute("href", OWN_URL);
  });
});

describe("drawing makes no GitHub request", () => {
  it("reads nothing about forty pull requests, and the workspace's repository once", async () => {
    const content = Array.from({ length: 40 }, (_, index) => `https://github.com/acme/app/pull/${index + 1}`).join("\n\n");
    const { container } = renderMarkdown(content);

    await waitFor(() => expect(container.querySelectorAll("[data-pull-request-token]")).toHaveLength(40));
    await waitFor(() => expect(screen.getByRole("link", { name: "Pull request #40" })).toHaveTextContent("#40"));
    expect(resolvePullRequest).not.toHaveBeenCalled();
    expect(mockTransport.getPullRequestResource).not.toHaveBeenCalled();
    expect(getRemoteUrl).toHaveBeenCalledTimes(1);
  });
});

describe("clicking a token", () => {
  it("opens the pull request in the right panel on a click and in the in-app Browser on Ctrl+click", async () => {
    renderMarkdown(OWN_URL);
    const token = await screen.findByRole("link", { name: "Pull request #412" });

    fireEvent.click(token);
    expect(tabOpen()).toBe(true);
    expect(openUrlInPreview).not.toHaveBeenCalled();

    fireEvent.click(token, { ctrlKey: true });
    expect(openUrlInPreview).toHaveBeenCalledWith({ url: OWN_URL, threadId: THREAD_ID });
  });

  it("follows the Links settings when they change", async () => {
    chooseLinks({ pullRequest: { click: "system" } });
    renderMarkdown(OWN_URL);

    fireEvent.click(await screen.findByRole("link", { name: "Pull request #412" }));

    expect(window.desktopBridge?.openExternalUrl).toHaveBeenCalledWith(OWN_URL);
    expect(tabOpen()).toBe(false);
  });
});

describe("the hover card", () => {
  it("shows repository, state, title, author, age, and the click hints, from one read", async () => {
    seedThread([ownLink({ state: "open", title: "Link pull requests to threads" })]);
    resolvePullRequest.mockResolvedValue(createResolveResult(createPullRequestDetail({ title: "Link pull requests to threads", createdAt: new Date(Date.now() - 2 * 86_400_000).toISOString() })));
    renderMarkdown(OWN_URL);
    const user = userEvent.setup();

    await user.hover(await screen.findByRole("link", { name: /Pull request #412/ }));

    expect(await screen.findByText("octocat")).toBeInTheDocument();
    expect(screen.getByText("acme/app #412")).toBeInTheDocument();
    expect(screen.getByText("Open")).toBeInTheDocument();
    expect(screen.getByText(/opened 2d ago/)).toBeInTheDocument();
    expect(screen.getByText("Click: right panel")).toBeInTheDocument();
    expect(screen.getByText(/\+click: in-app Browser$/)).toBeInTheDocument();
    expect(screen.queryByText(/check/i)).not.toBeInTheDocument();
    expect(resolvePullRequest).toHaveBeenCalledTimes(1);
    expect(resolvePullRequest).toHaveBeenCalledWith(expect.objectContaining({ owner: "Acme", repository: "App", number: 412 }));
  });

  it("makes at most one read for a pull request however many times the card opens", async () => {
    renderMarkdown(OWN_URL);
    const user = userEvent.setup();
    const token = await screen.findByRole("link", { name: /Pull request #412/ });

    await user.hover(token);
    await screen.findByText("octocat");
    await user.unhover(token);
    await waitFor(() => expect(screen.queryByText("octocat")).not.toBeInTheDocument());
    await user.hover(token);
    await screen.findByText("octocat");

    expect(resolvePullRequest).toHaveBeenCalledTimes(1);
  });

  it("says it could not load the pull request when the read fails, and does not read again", async () => {
    resolvePullRequest.mockResolvedValue({ ok: false, error: { code: "not_found", message: "No access." } });
    renderMarkdown(OWN_URL);
    const user = userEvent.setup();
    const token = await screen.findByRole("link", { name: /Pull request #412/ });

    await user.hover(token);
    expect(await screen.findByText("Couldn’t load this pull request")).toBeInTheDocument();
    await user.unhover(token);
    await waitFor(() => expect(screen.queryByText("Couldn’t load this pull request")).not.toBeInTheDocument());
    await user.hover(token);
    await screen.findByText("Couldn’t load this pull request");

    expect(resolvePullRequest).toHaveBeenCalledTimes(1);
  });

  it("shows the repository, number and known state while the read runs", async () => {
    seedThread([ownLink({ state: "merged" })]);
    resolvePullRequest.mockReturnValue(new Promise(() => undefined));
    renderMarkdown(OWN_URL);

    await userEvent.setup().hover(await screen.findByRole("link", { name: /Pull request #412/ }));

    expect(await screen.findByText("acme/app #412")).toBeInTheDocument();
    expect(screen.getByText("Merged")).toBeInTheDocument();
    expect(screen.queryByText("octocat")).not.toBeInTheDocument();
    expect(screen.queryByText("Couldn’t load this pull request")).not.toBeInTheDocument();
  });

  it("names the destinations the Links settings choose", async () => {
    chooseLinks({ pullRequest: { click: "system", modifiedClick: "panel" } });
    renderMarkdown(OWN_URL);

    await userEvent.setup().hover(await screen.findByRole("link", { name: /Pull request #412/ }));

    expect(await screen.findByText("Click: system browser")).toBeInTheDocument();
    expect(screen.getByText(/\+click: right panel$/)).toBeInTheDocument();
  });

  it("says a new tab in the web app, where there is no in-app Browser", async () => {
    delete (window as unknown as Record<string, unknown>).desktopBridge;
    chooseLinks({ pullRequest: { click: "browser" } });
    renderMarkdown(OWN_URL);

    await userEvent.setup().hover(await screen.findByRole("link", { name: /Pull request #412/ }));

    expect(await screen.findByText("Click: new tab")).toBeInTheDocument();
  });
});

describe("a token's context menu", () => {
  async function openMenu(url = OWN_URL, name: RegExp | string = /Pull request #412/) {
    renderMarkdown(url);
    fireEvent.contextMenu(await screen.findByRole("link", { name }));
    return screen.findByRole("menuitem", { name: /Open in right panel/ });
  }

  it("lists every destination with its binding and Copy link", async () => {
    await openMenu();

    expect(screen.getByRole("menuitem", { name: /Open in right panel.*Click/ })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Open in in-app Browser.*Click/ })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Open in system browser/ })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Copy link/ })).toBeInTheDocument();
  });

  it("marks the destination a changed binding now opens", async () => {
    chooseLinks({ pullRequest: { click: "system", modifiedClick: "panel" } });
    await openMenu();

    expect(screen.getByRole("menuitem", { name: /Open in system browser.*Click/ })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Open in right panel.*Ctrl.*Click/ })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Open in in-app Browser$/ })).toBeInTheDocument();
  });

  it("offers Link to this thread for an unlinked pull request in the workspace repository, and links it manually", async () => {
    linkThreadPullRequest.mockResolvedValue({ outcome: "linked", link: ownLink({ source: "manual" }) });
    await openMenu();

    fireEvent.click(await screen.findByRole("menuitem", { name: /Link to this thread/ }));

    await waitFor(() => expect(linkThreadPullRequest).toHaveBeenCalledWith(THREAD_ID, "https://github.com/Acme/App/pull/412"));
    await waitFor(() => expect(useWorkspaceStore.getState().threads[0]!.pull_requests.map((link) => link.number)).toEqual([412]));

    fireEvent.contextMenu(screen.getByRole("link", { name: /Pull request #412/ }));
    await screen.findByRole("menuitem", { name: /Copy link/ });
    expect(screen.queryByRole("menuitem", { name: /Link to this thread/ })).not.toBeInTheDocument();
  });

  it("does not offer it for a pull request the thread already links", async () => {
    seedThread([ownLink()]);
    await openMenu();

    expect(screen.queryByRole("menuitem", { name: /Link to this thread/ })).not.toBeInTheDocument();
  });

  it("does not offer it for another repository's pull request", async () => {
    await openMenu(OTHER_URL, /Pull request acme\/infra#88/);
    await waitFor(() => expect(getRemoteUrl).toHaveBeenCalled());

    expect(screen.queryByRole("menuitem", { name: /Link to this thread/ })).not.toBeInTheDocument();
  });

  it("says why when the server refuses the link, and keeps the menu entry for the next try", async () => {
    linkThreadPullRequest.mockResolvedValue({ outcome: "unreadable", reason: "GitHub could not read this pull request." });
    await openMenu();

    fireEvent.click(await screen.findByRole("menuitem", { name: /Link to this thread/ }));

    await waitFor(() => expect(useToastStore.getState().toasts[0]?.title).toBe("Couldn’t link #412"));
    expect(useWorkspaceStore.getState().threads[0]!.pull_requests).toEqual([]);
  });
});

describe("a token in a wake note", () => {
  it("shows the icon and number with no title, and a pull request with no cached state names none", async () => {
    seedThread([ownLink({ title: "Move links into their own table", state: "open" })]);
    render(
      <TooltipProvider>
        <PullRequestToken url={OWN_URL} variant="note" />
        <PullRequestToken url="https://github.com/acme/app/pull/99" variant="note" />
      </TooltipProvider>,
    );

    const linked = await screen.findByRole("link", { name: "Pull request #412, open" });
    expect(linked).toHaveTextContent(/^#412$/);
    expect(within(linked).queryByText(/Move links/)).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Pull request #99" })).toHaveTextContent(/^#99$/);
  });
});
