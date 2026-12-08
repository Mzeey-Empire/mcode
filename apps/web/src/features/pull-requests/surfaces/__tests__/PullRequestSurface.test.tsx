import type { PullRequestSummary } from "@mcode/contracts/pull-requests";
import {
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { Ref } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  getPullRequestDetailKey,
  usePullRequestDetailStore,
} from "@/features/pull-requests/state/pullRequestDetailStore";
import { openPullRequestOnScreen } from "@/features/pull-requests/state/pull-request-screen";
import { usePullRequestStore } from "@/features/pull-requests/state/pullRequestStore";
import type { PullRequestTransport } from "@/transport/pull-requests";
import { createMockPullRequestChecks } from "@mcode/contracts/testing";

const layout = vi.hoisted(() => ({ width: 420 }));
const inboxMounts = vi.hoisted(() => ({ count: 0 }));

vi.mock("@/hooks/useElementWidth", () => ({
  useElementWidth: () => layout.width,
}));

vi.mock("../PullRequestInbox", async () => {
  const { useEffect } = await import("react");
  return {
    PullRequestInbox: ({
      onActivate,
      listboxRef,
      transport,
    }: {
      onActivate?: (key: string) => void;
      listboxRef?: { current: HTMLDivElement | null };
      transport?: PullRequestTransport;
    }) => {
      useEffect(() => {
        inboxMounts.count += 1;
        void transport?.list({} as never);
      }, [transport]);
      return (
        <div
          ref={listboxRef}
          role="listbox"
          tabIndex={0}
          aria-label="Pull requests"
        >
          <button type="button" onClick={() => onActivate?.("github:R_repo:1")}>
            Activate pull request
          </button>
        </div>
      );
    },
  };
});

vi.mock("../PullRequestDetailPane", () => ({
  PullRequestDetailPane: ({
    summaryFallback,
    onClose,
    backButtonRef,
  }: {
    summaryFallback?: PullRequestSummary | null;
    onClose: () => void;
    backButtonRef?: Ref<HTMLButtonElement>;
  }) => (
    <div aria-label="Selected pull request">
      <span>{summaryFallback?.title}</span>
      <button ref={backButtonRef} type="button" onClick={onClose}>
        Back to inbox
      </button>
    </div>
  ),
}));

import { PullRequestSurface } from "../PullRequestSurface";

function summary(): PullRequestSummary {
  return {
    identity: {
      provider: "github",
      repositoryNodeId: "R_repo",
      owner: "Mzeey-Empire",
      repository: "mcode",
      number: 1,
    },
    url: "https://github.com/Mzeey-Empire/mcode/pull/1",
    title: "Read pull request detail",
    author: null,
    state: "open",
    readiness: "ready",
    head: {
      owner: "Mzeey-Empire",
      repository: "mcode",
      name: "codex/read-detail",
      oid: "a".repeat(40),
    },
    base: {
      owner: "Mzeey-Empire",
      repository: "mcode",
      name: "main",
      oid: "b".repeat(40),
    },
    baseIsDefault: true,
    relationships: ["authored"],
    checks: createMockPullRequestChecks("pending"),
    commentCount: 0,
    additions: 12,
    deletions: 3,
    updatedAt: "2026-07-11T12:00:00.000Z",
  };
}

function fakeTransport(): PullRequestTransport {
  return {
    getCapabilities: vi.fn().mockResolvedValue({ ok: false }),
    list: vi.fn().mockResolvedValue({ ok: false }),
    get: vi.fn().mockResolvedValue({ ok: false }),
    timeline: vi.fn().mockResolvedValue({ ok: false }),
    files: vi.fn().mockResolvedValue({ ok: false }),
    patch: vi.fn().mockResolvedValue({ ok: false }),
    cancel: vi.fn().mockResolvedValue({ ok: true, cancelled: false }),
  };
}

function seedSelection(): void {
  const item = summary();
  const key = getPullRequestDetailKey(item.identity);
  usePullRequestStore.setState({
    entities: { [key]: item },
    orderedKeys: [key],
    selectedKey: key,
    status: "ready",
  });
}

function renderSurface(transport?: PullRequestTransport) {
  return render(
    <TooltipProvider>
      <PullRequestSurface transport={transport} />
    </TooltipProvider>,
  );
}

describe("PullRequestSurface", () => {
  beforeEach(() => {
    layout.width = 420;
    inboxMounts.count = 0;
    usePullRequestStore.getState().reset();
    usePullRequestDetailStore.setState({ entries: {}, surfaces: {} });
  });

  it("starts at 420px in the mounted inbox and loads detail only after activation", async () => {
    const transport = fakeTransport();
    seedSelection();
    renderSurface(transport);

    expect(
      screen.getByRole("listbox", { name: "Pull requests" }),
    ).toBeVisible();
    expect(screen.queryByLabelText("Selected pull request")).toBeNull();
    expect(usePullRequestDetailStore.getState().surfaces.screen).toBeUndefined();

    fireEvent.click(
      screen.getByRole("button", { name: "Activate pull request" }),
    );
    await waitFor(() =>
      expect(screen.getByLabelText("Selected pull request")).toBeVisible(),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Back to inbox" }),
      ).toHaveFocus(),
    );
    expect(screen.getByTestId("pull-request-inbox-pane")).not.toBeVisible();
  });

  it("keeps the wide inbox focused until the user explicitly activates a pull request", async () => {
    const transport = fakeTransport();
    seedSelection();
    layout.width = 1_000;
    const view = renderSurface(transport);

    expect(screen.queryByLabelText("Selected pull request")).toBeNull();
    expect(screen.queryByTestId("pull-request-detail-panel")).toBeNull();
    expect(
      screen.queryByRole("separator", { name: "Resize pull request detail" }),
    ).toBeNull();
    expect(
      screen.getByRole("listbox", { name: "Pull requests" }).closest("section"),
    ).toHaveAttribute("data-layout", "master-detail");

    fireEvent.click(
      screen.getByRole("button", { name: "Activate pull request" }),
    );
    await waitFor(() =>
      expect(screen.getByLabelText("Selected pull request")).toBeVisible(),
    );
    expect(
      screen.getByRole("separator", { name: "Resize pull request detail" }),
    ).toBeVisible();

    const detailPanel = screen.getByTestId("pull-request-detail-panel");
    const initialWidth = Number.parseFloat(detailPanel.style.width);
    fireEvent.mouseDown(
      screen.getByRole("separator", { name: "Resize pull request detail" }),
      { clientX: 540 },
    );
    fireEvent.mouseMove(document, { clientX: 500 });
    fireEvent.mouseUp(document);
    expect(Number.parseFloat(detailPanel.style.width)).toBe(initialWidth + 40);

    view.unmount();
  });

  it("keeps the narrow inbox mounted and restores focus without another inbox read", async () => {
    const transport = fakeTransport();
    seedSelection();
    renderSurface(transport);
    await waitFor(() => expect(transport.list).toHaveBeenCalledTimes(1));
    expect(inboxMounts.count).toBe(1);

    fireEvent.click(
      screen.getByRole("button", { name: "Activate pull request" }),
    );
    await waitFor(() =>
      expect(screen.getByLabelText("Selected pull request")).toBeVisible(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Back to inbox" }));

    await waitFor(() =>
      expect(
        screen.getByRole("listbox", { name: "Pull requests" }),
      ).toHaveFocus(),
    );
    expect(transport.list).toHaveBeenCalledTimes(1);
    expect(inboxMounts.count).toBe(1);
  });

  describe("beside a thread panel", () => {
    const PANEL = "thread:thread-1";
    const panelIdentity = { ...summary().identity, number: 2 };
    const panelKey = getPullRequestDetailKey(panelIdentity);

    it("closes only the screen's own pull request when the screen unmounts", () => {
      const transport = fakeTransport();
      seedSelection();
      const store = usePullRequestDetailStore.getState();
      store.open(PANEL, panelIdentity, transport);
      store.open("screen", summary().identity, transport);

      renderSurface(transport).unmount();

      expect(usePullRequestDetailStore.getState().surfaces).toEqual({
        [PANEL]: panelKey,
      });
    });

    it("leaves the panel's pull request open when the screen mounts and when its detail closes", async () => {
      const transport = fakeTransport();
      seedSelection();
      usePullRequestDetailStore.getState().open(PANEL, panelIdentity, transport);
      layout.width = 1_000;

      renderSurface(transport);
      expect(usePullRequestDetailStore.getState().surfaces[PANEL]).toBe(panelKey);

      fireEvent.click(
        screen.getByRole("button", { name: "Activate pull request" }),
      );
      await waitFor(() =>
        expect(screen.getByLabelText("Selected pull request")).toBeVisible(),
      );
      fireEvent.click(screen.getByRole("button", { name: "Back to inbox" }));

      await waitFor(() =>
        expect(screen.queryByLabelText("Selected pull request")).toBeNull(),
      );
      expect(usePullRequestDetailStore.getState().surfaces).toEqual({
        [PANEL]: panelKey,
      });
    });
  });

  it("shows a pull request opened before the screen mounted, even outside every inbox section", async () => {
    const transport = fakeTransport();
    seedSelection();
    const outside = { ...summary().identity, number: 99 };
    layout.width = 1_000;
    openPullRequestOnScreen(outside);

    renderSurface(transport);

    await waitFor(() =>
      expect(screen.getByLabelText("Selected pull request")).toBeVisible(),
    );
    expect(usePullRequestStore.getState().selectedKey).toBeNull();
    expect(usePullRequestDetailStore.getState().surfaces.screen).toBe(
      getPullRequestDetailKey(outside),
    );
  });
});
