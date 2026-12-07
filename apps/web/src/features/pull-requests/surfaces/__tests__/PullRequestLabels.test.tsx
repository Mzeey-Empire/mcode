import type { PullRequestDetail, PullRequestLabel, PullRequestLabelCandidatesResult } from "@mcode/contracts/pull-requests";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTransport } from "@/__tests__/mocks/transport";
import { TooltipProvider } from "@/components/ui/tooltip";
import { getPullRequestDetailKey, usePullRequestDetailStore } from "@/features/pull-requests/state/pullRequestDetailStore";
import { usePullRequestMutationStore } from "@/features/pull-requests/state/pullRequestMutationStore";
import type { PullRequestMutationTransport } from "@/transport/pull-request-mutations";
import type { PullRequestTransport } from "@/transport/pull-requests";
import { createDetailGetResult, createPullRequestDetail } from "../../__tests__/fixtures";
import { PullRequestLabels } from "../PullRequestLabels";
import { buildPullRequestMutationExpected } from "../PullRequestMutationError";

vi.mock("@/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/transport")>()),
  getTransport: () => mockTransport,
}));

const labelCandidates = vi.mocked(mockTransport.getPullRequestLabelCandidates);

const ui: PullRequestLabel = { providerNodeId: "LA_ui", name: "ui" };
const bug: PullRequestLabel = { providerNodeId: "LA_bug", name: "bug" };
const docs: PullRequestLabel = { providerNodeId: "LA_docs", name: "documentation" };

function candidates(...labels: PullRequestLabel[]): PullRequestLabelCandidatesResult {
  return { ok: true, labels, fetchedAt: "2026-07-12T12:00:00.000Z" };
}

function readTransport(detail: PullRequestDetail): PullRequestTransport {
  return {
    getCapabilities: vi.fn().mockResolvedValue({ ok: false }),
    list: vi.fn().mockResolvedValue({ ok: false }),
    get: vi.fn().mockResolvedValue(createDetailGetResult(detail)),
    timeline: vi.fn().mockResolvedValue({ ok: false }),
    files: vi.fn().mockResolvedValue({ ok: false }),
    patch: vi.fn().mockResolvedValue({ ok: false }),
    cancel: vi.fn().mockResolvedValue({ ok: true, cancelled: false }),
  };
}

function mutations(overrides: Partial<PullRequestMutationTransport> = {}): PullRequestMutationTransport {
  const unavailable = vi.fn().mockResolvedValue({ ok: false, error: { code: "remote_unavailable", message: "offline" } });
  return {
    postComment: unavailable,
    submitReview: unavailable,
    setReadiness: unavailable,
    close: unavailable,
    reopen: unavailable,
    setThreadResolved: unavailable,
    replyToThread: unavailable,
    merge: unavailable,
    mergeStack: unavailable,
    enableAutoMerge: unavailable,
    disableAutoMerge: unavailable,
    requestReview: unavailable,
    removeReviewRequest: unavailable,
    addLabel: unavailable,
    removeLabel: unavailable,
    ...overrides,
  };
}

/** Reads the detail from the store like the Summary does, so an accepted write shows in the row. */
function ConnectedLabels({ detail, mutationTransport, readTransport: reads }: {
  detail: PullRequestDetail;
  mutationTransport: PullRequestMutationTransport;
  readTransport: PullRequestTransport;
}) {
  const shown = usePullRequestDetailStore((state) => state.entries[getPullRequestDetailKey(detail.identity)]?.detail) ?? detail;
  return (
    <PullRequestLabels
      detail={shown}
      expected={buildPullRequestMutationExpected(shown.providerNodeId, shown.state, shown.readiness, shown.base.oid, shown.head.oid)}
      mutationTransport={mutationTransport}
      readTransport={reads}
    />
  );
}

async function renderRow(detail: PullRequestDetail, mutationTransport = mutations()) {
  const reads = readTransport(detail);
  usePullRequestDetailStore.getState().open("screen", detail.identity, reads);
  await usePullRequestDetailStore.getState().loadDetail(getPullRequestDetailKey(detail.identity), reads);
  const view = render(
    <TooltipProvider delay={0}>
      <dl>
        <ConnectedLabels detail={detail} mutationTransport={mutationTransport} readTransport={reads} />
      </dl>
    </TooltipProvider>,
  );
  return { ...view, reads };
}

async function openMenu() {
  const actor = userEvent.setup();
  await actor.click(screen.getByRole("button", { name: "Add label" }));
  return actor;
}

async function openList() {
  const actor = await openMenu();
  return { actor, list: await screen.findByRole("listbox") };
}

const accepted = (effect: string, label: PullRequestLabel) =>
  vi.fn().mockImplementation(async (request: { idempotencyKey: string }) => ({
    ok: true, effect, idempotencyKey: request.idempotencyKey, label,
  }));

describe("PullRequestLabels", () => {
  beforeEach(() => {
    usePullRequestMutationStore.setState({ lanes: {}, commentDrafts: {} });
    labelCandidates.mockReset();
  });

  afterEach(() => {
    cleanup();
    usePullRequestDetailStore.getState().reset();
  });

  it("lists the labels on the pull request, and says None when it has none", async () => {
    const { unmount } = await renderRow(createPullRequestDetail({ labels: [ui, bug] }));

    expect(screen.getByText("ui")).toBeVisible();
    expect(screen.getByText("bug")).toBeVisible();
    unmount();

    await renderRow(createPullRequestDetail({ labels: [] }));
    expect(screen.getByText("None")).toBeVisible();
  });

  it("shows no Labels row for a detail from a server that does not report labels", async () => {
    await renderRow(createPullRequestDetail());

    expect(screen.queryByText("Labels")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add label" })).not.toBeInTheDocument();
  });

  it("checks the labels already on the pull request and filters the menu as the user types", async () => {
    labelCandidates.mockResolvedValue(candidates(ui, bug, docs));
    const detail = createPullRequestDetail({ labels: [ui] });
    await renderRow(detail);
    const { actor, list } = await openList();

    expect(within(list).getAllByRole("option")).toHaveLength(3);
    expect(within(list).getByRole("option", { name: /^ui/ })).toHaveAttribute("aria-selected", "true");
    expect(within(list).getByRole("option", { name: /bug/ })).toHaveAttribute("aria-selected", "false");
    expect(list).toHaveAttribute("aria-multiselectable", "true");
    expect(labelCandidates).toHaveBeenCalledWith({ identity: detail.identity });

    await actor.type(screen.getByRole("combobox"), "doc");

    const options = within(await screen.findByRole("listbox")).getAllByRole("option");
    expect(options).toHaveLength(1);
    expect(options[0]).toHaveTextContent("documentation");
  });

  it("adds a label that was off and shows it in the row", async () => {
    const addLabel = accepted("addLabel", bug);
    labelCandidates.mockResolvedValue(candidates(ui, bug));
    const detail = createPullRequestDetail({ labels: [ui] });
    const { reads } = await renderRow(detail, mutations({ addLabel }));
    vi.mocked(reads.get).mockResolvedValue(createDetailGetResult({ ...detail, labels: [ui, bug] }));
    const { actor, list } = await openList();

    await actor.click(within(list).getByRole("option", { name: /bug/ }));

    expect(addLabel).toHaveBeenCalledWith(expect.objectContaining({
      identity: detail.identity,
      label: bug,
      expected: expect.objectContaining({ providerNodeId: detail.providerNodeId }),
    }));
    expect(await screen.findByRole("option", { name: /bug/ })).toHaveAttribute("aria-selected", "true");
    // The open menu hides the page behind it from the accessibility tree, so look the row up with hidden: true.
    expect(within(screen.getByRole("definition", { hidden: true })).getByText("bug")).toBeInTheDocument();
  });

  it("removes a label that was on and drops it from the row", async () => {
    const removeLabel = accepted("removeLabel", ui);
    labelCandidates.mockResolvedValue(candidates(ui, bug));
    const detail = createPullRequestDetail({ labels: [ui, bug] });
    const { reads } = await renderRow(detail, mutations({ removeLabel }));
    vi.mocked(reads.get).mockResolvedValue(createDetailGetResult({ ...detail, labels: [bug] }));
    const { actor, list } = await openList();

    await actor.click(within(list).getByRole("option", { name: /^ui/ }));

    expect(removeLabel).toHaveBeenCalledWith(expect.objectContaining({ identity: detail.identity, label: ui }));
    expect(await within(await screen.findByRole("listbox")).findByRole("option", { name: /^ui/ })).toHaveAttribute("aria-selected", "false");
  });

  it("shows a rejected change as a failure and leaves the saved labels alone", async () => {
    const addLabel = vi.fn().mockResolvedValue({
      ok: false, error: { code: "forbidden", message: "GitHub refused the label change." },
    });
    labelCandidates.mockResolvedValue(candidates(ui, bug));
    const detail = createPullRequestDetail({ labels: [ui] });
    await renderRow(detail, mutations({ addLabel }));
    const { actor, list } = await openList();

    await actor.click(within(list).getByRole("option", { name: /bug/ }));

    expect(await screen.findByRole("alert")).toHaveTextContent("GitHub refused the label change.");
    expect(within(screen.getByRole("listbox")).getByRole("option", { name: /bug/ })).toHaveAttribute("aria-selected", "false");
    expect(within(screen.getByRole("listbox")).getByRole("option", { name: /^ui/ })).toHaveAttribute("aria-selected", "true");
    expect(usePullRequestDetailStore.getState().entries[getPullRequestDetailKey(detail.identity)]?.detail?.labels).toEqual([ui]);
  });

  it("shows a failed candidate read with a retry that reads again", async () => {
    labelCandidates.mockResolvedValueOnce({ ok: false, error: { code: "rate_limited", message: "Slow down." } });
    labelCandidates.mockResolvedValueOnce(candidates(bug));
    await renderRow(createPullRequestDetail({ labels: [] }));
    const actor = await openMenu();

    expect(await screen.findByText("Could not load labels")).toBeVisible();
    expect(screen.getByText("Slow down.")).toBeVisible();
    await actor.click(screen.getByRole("button", { name: "Retry" }));

    expect(await screen.findByRole("option", { name: /bug/ })).toBeVisible();
    expect(labelCandidates).toHaveBeenCalledTimes(2);
  });
});
