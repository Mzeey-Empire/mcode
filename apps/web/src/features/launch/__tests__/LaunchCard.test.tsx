import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { LaunchCard } from "../LaunchCard";
import { createControls } from "./launch-fixtures";

describe("LaunchCard", () => {
  it("shows the stage, the count, and a progress bar with matching values while updating", () => {
    render(<LaunchCard state={{ kind: "updating", stage: "applying", done: 12, total: 20 }} controls={createControls()} />);

    expect(screen.getByRole("heading", { name: "Mcode is updating your data" })).toBeInTheDocument();
    expect(screen.getByText("Applying changes")).toBeInTheDocument();
    expect(screen.getByText("12 of 20")).toBeInTheDocument();
    const bar = screen.getByRole("progressbar", { name: "Changes applied" });
    expect(bar).toHaveAttribute("aria-valuemin", "0");
    expect(bar).toHaveAttribute("aria-valuemax", "20");
    expect(bar).toHaveAttribute("aria-valuenow", "12");
  });

  it("names the saving stage before any change is applied", () => {
    render(<LaunchCard state={{ kind: "updating", stage: "saving", done: 0, total: 20 }} controls={createControls()} />);

    expect(screen.getByText("Saving a copy of your data")).toBeInTheDocument();
    expect(screen.getByText("0 of 20")).toBeInTheDocument();
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "0");
  });

  it("names the PR link repair stage with its count", () => {
    render(<LaunchCard state={{ kind: "updating", stage: "repairing", done: 3, total: 20 }} controls={createControls()} />);

    expect(screen.getByText("Repairing PR links")).toBeInTheDocument();
    expect(screen.getByText("3 of 20")).toBeInTheDocument();
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "3");
  });

  it.each([
    [{ repaired: 20, removed: 0 }, "Repaired 20 PR links"],
    [{ repaired: 1, removed: 0 }, "Repaired 1 PR link"],
    [{ repaired: 18, removed: 2 }, "Repaired 18 PR links, removed 2 with no GitHub remote"],
    [{ repaired: 1, removed: 1 }, "Repaired 1 PR link, removed 1 with no GitHub remote"],
    [{ repaired: 0, removed: 2 }, "Removed 2 PR links with no GitHub remote"],
    [{ repaired: 0, removed: 1 }, "Removed 1 PR link with no GitHub remote"],
  ])("sums up the repair of %j as %s with a full bar and no count", (pullRequestLinks, sentence) => {
    render(<LaunchCard state={{ kind: "updated", pullRequestLinks }} controls={createControls()} />);

    expect(screen.getByText(sentence)).toBeInTheDocument();
    expect(screen.queryByText(/ of /)).not.toBeInTheDocument();
    const bar = screen.getByRole("progressbar");
    expect(bar).toHaveAttribute("aria-valuenow", bar.getAttribute("aria-valuemax"));
  });

  it("gives the progress bar no value before the first report, so it reads as indeterminate", () => {
    render(<LaunchCard state={{ kind: "starting" }} controls={createControls()} />);

    expect(screen.getByText("Starting")).toBeInTheDocument();
    const bar = screen.getByRole("progressbar");
    expect(bar).not.toHaveAttribute("aria-valuenow");
    expect(bar).not.toHaveAttribute("aria-valuemax");
  });
});
