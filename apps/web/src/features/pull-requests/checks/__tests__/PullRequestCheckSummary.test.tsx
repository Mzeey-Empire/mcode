import { createMockChecksStatus } from "@mcode/contracts/testing";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import {
  PullRequestCheckSummary,
  summaryFromChecks,
  summaryFromState,
} from "../PullRequestCheckSummary";

afterEach(cleanup);

function renderSummary(counts: Parameters<typeof createMockChecksStatus>[0], lifecycle?: string) {
  return render(
    <PullRequestCheckSummary summary={summaryFromChecks(createMockChecksStatus(counts))} lifecycle={lifecycle} />,
  );
}

describe("PullRequestCheckSummary", () => {
  it("shows a fail count and a running count with no fractions, and the full words in the accessible name", () => {
    renderSummary({ failing: 1, running: 3, passing: 9 });

    const summary = screen.getByRole("img", { name: "1 failing · 3 running · 9 passing" });
    expect(within(summary).getByText("1").closest("[data-check-group]")).toHaveAttribute("data-check-group", "failing");
    expect(within(summary).getByText("3").closest("[data-check-group]")).toHaveAttribute("data-check-group", "running");
    expect(summary.textContent).toBe("13");
    expect(summary.querySelector("[data-check-group='passing']")).toBeNull();
    expect(summary).not.toHaveTextContent(/failing|running|\//);
  });

  it("reads the same words in the tooltip", async () => {
    renderSummary({ failing: 1, running: 3, passing: 9 });

    await userEvent.setup().hover(screen.getByRole("img"));

    expect(await screen.findByText("1 failing · 3 running · 9 passing")).toBeVisible();
  });

  it("shows only a check icon when every run passed", () => {
    renderSummary({ passing: 4 });

    const summary = screen.getByRole("img", { name: "4 passing" });
    expect(summary.textContent).toBe("");
    expect(summary.querySelector("[data-check-group='passing']")).not.toBeNull();
    expect(summary.querySelector("[data-check-group='failing'], [data-check-group='running']")).toBeNull();
  });

  it("shows only the group that is present", () => {
    renderSummary({ running: 2, passing: 1 });

    const summary = screen.getByRole("img", { name: "2 running · 1 passing" });
    expect(summary.querySelector("[data-check-group='failing']")).toBeNull();
    expect(summary.textContent).toBe("2");
  });

  it.each(["merged", "closed"])("renders nothing for a %s pull request", (lifecycle) => {
    renderSummary({ failing: 2, passing: 3 }, lifecycle);

    expect(screen.queryByTestId("pull-request-check-summary")).toBeNull();
  });

  it("renders nothing when the PR has no checks", () => {
    renderSummary({});

    expect(screen.queryByTestId("pull-request-check-summary")).toBeNull();
  });

  it("draws icons without counts for a source that knows only the aggregate state", () => {
    render(<PullRequestCheckSummary summary={summaryFromState("failing")} />);

    const summary = screen.getByRole("img", { name: "Checks failing" });
    expect(summary.textContent).toBe("");
    expect(summary.querySelector("[data-check-group='failing']")).not.toBeNull();
  });

  it.each(["neutral", "unknown"] as const)("draws nothing for a %s aggregate state", (state) => {
    render(<PullRequestCheckSummary summary={summaryFromState(state)} />);

    expect(screen.queryByTestId("pull-request-check-summary")).toBeNull();
  });
});
