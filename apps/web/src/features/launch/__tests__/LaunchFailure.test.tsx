import type { LaunchFailure } from "@mcode/contracts/launch";
import type { StartupRefusal } from "@mcode/contracts/startup-failure";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LaunchCard } from "../LaunchCard";
import { BACKUP_PATH, createControls, refused, REFUSALS, SQLITE_MESSAGE } from "./launch-fixtures";

const UNEXPECTED: LaunchFailure = { kind: "unexpected", message: "The server exited with code 1" };

const COPY_BY_CAUSE: readonly (readonly [StartupRefusal["kind"] | "unexpected", string, string])[] = [
  ["migration-failed", "Mcode couldn’t update your data", "Your data is unchanged. Copy the details and report the problem."],
  ["database-newer", "Mcode cannot open this data", "A newer version of Mcode updated this data. Install it to open your data here."],
  ["database-busy", "Mcode couldn’t update your data", "Another Mcode is using your data. Quit it, then try again."],
  ["disk-full", "Mcode couldn’t update your data", "Your disk is full. Free some space, then try again."],
  ["database-unreadable", "Mcode cannot read your data", "Your data is unchanged. Copy the details and report the problem."],
  ["database-unknown-history", "Mcode cannot open this data", "Mcode cannot tell which version made this data, so it left it unchanged. Copy the details and report the problem."],
  ["migration-mismatch", "Mcode cannot open this data", "A different build of Mcode updated this data, so it was left unchanged. Copy the details and report the problem."],
  ["ledger-damaged", "Mcode couldn’t update your data", "The record of past updates is damaged, so your data was left unchanged. Copy the details and report the problem."],
  ["unexpected", "Mcode couldn’t start", "Something went wrong while starting. Try again, or copy the details and report the problem."],
];

/** Fake timers hold back user-event, so presses go through fireEvent, inside act so the copy answer is flushed. */
async function press(name: string): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
  });
}

async function elapse(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function drawFailure(failure: LaunchFailure, controls = createControls()) {
  render(<LaunchCard state={{ kind: "failed", failure }} controls={controls} />);
  return { controls };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("failure card", () => {
  it.each(COPY_BY_CAUSE)("says what went wrong and what to do for %s", (cause, title, sentence) => {
    drawFailure(cause === "unexpected" ? UNEXPECTED : refused(cause));

    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: title })).toBeInTheDocument();
    expect(screen.getByText(sentence)).toBeInTheDocument();
  });

  it("keeps the error and the backup out of reach until Details opens, and hides them again when it closes", async () => {
    drawFailure(refused("migration-failed"));
    const toggle = screen.getByRole("button", { name: "Details" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: "Open data folder" })).not.toBeInTheDocument();

    await press("Details");

    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "Open data folder" })).toBeInTheDocument();
    expect(screen.getByText(SQLITE_MESSAGE)).toBeInTheDocument();
    expect(screen.getByText("Backup")).toBeInTheDocument();
    expect(screen.getByText("Backup").parentElement).toHaveTextContent(`Backup${BACKUP_PATH}`);

    await press("Details");

    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: "Open data folder" })).not.toBeInTheDocument();
  });

  it("shows no backup when the failure has none, and the refusal's own explanation as the error", async () => {
    drawFailure(refused("database-busy"));

    await press("Details");

    expect(screen.queryByText("Backup")).not.toBeInTheDocument();
    expect(screen.getByText(/Another Mcode process is updating this database/)).toBeInTheDocument();
  });

  it("shows what ran out on a full disk as the error", async () => {
    drawFailure(refused("disk-full"));

    await press("Details");

    expect(screen.getByText("SQLITE_FULL: database or disk is full")).toBeInTheDocument();
  });

  it("shows the message of an unexpected failure as the error", async () => {
    drawFailure(UNEXPECTED);

    await press("Details");

    expect(screen.getByText("The server exited with code 1")).toBeInTheDocument();
  });

  it("copies the details once per press, says Copied for 2 seconds, then goes back", async () => {
    const { controls } = drawFailure(refused("migration-failed"));
    await press("Details");

    await press("Copy details");

    expect(controls.copyDetails).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();

    await elapse(1999);
    expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();

    await elapse(1);
    expect(screen.getByRole("button", { name: "Copy details" })).toBeInTheDocument();
  });

  it("counts the 2 seconds from the latest press", async () => {
    drawFailure(refused("migration-failed"));
    await press("Details");
    await press("Copy details");
    await elapse(1500);

    await press("Copied");
    await elapse(1500);

    expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
    await elapse(500);
    expect(screen.getByRole("button", { name: "Copy details" })).toBeInTheDocument();
  });

  it("says Copied only once the desktop has finished copying", async () => {
    const controls = createControls({ copyDetails: () => new Promise<void>(() => {}) });
    drawFailure(refused("migration-failed"), controls);
    await press("Details");

    await press("Copy details");

    expect(screen.queryByRole("button", { name: "Copied" })).not.toBeInTheDocument();
  });

  it("offers Quit as the primary button and Copy details only inside Details, so Quit is on the card once", async () => {
    drawFailure(refused("migration-failed"));

    expect(screen.getAllByRole("button", { name: "Quit" })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Quit" })).toHaveAttribute("data-variant", "ink");
    expect(screen.queryByRole("button", { name: "Copy details" })).not.toBeInTheDocument();

    await press("Details");

    expect(screen.getByRole("button", { name: "Copy details" })).toHaveAttribute("data-variant", "ghost");
    expect(screen.getByRole("button", { name: "Quit" })).toHaveAttribute("data-variant", "ink");
  });

  it("quits from Quit and opens the data folder from the Details panel", async () => {
    const { controls } = drawFailure(refused("migration-failed"));

    await press("Quit");
    expect(controls.quit).toHaveBeenCalledOnce();

    await press("Details");
    await press("Open data folder");
    expect(controls.openDataFolder).toHaveBeenCalledOnce();
  });
});

describe("Try again", () => {
  it("shows for a retryable failure as the primary button, and calls retry once per press", async () => {
    const { controls } = drawFailure(refused("database-busy"));

    expect(screen.queryByRole("button", { name: "Copy details" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toHaveAttribute("data-variant", "ink");
    expect(screen.getAllByRole("button", { name: "Quit" })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Quit" })).toHaveAttribute("data-variant", "ghost");

    await press("Try again");

    expect(controls.retry).toHaveBeenCalledOnce();
  });

  it.each([
    ["an unexpected failure", UNEXPECTED],
    ["a busy database", refused("database-busy")],
    ["a full disk", refused("disk-full")],
  ])("is offered for %s", (_cause, failure) => {
    drawFailure(failure);

    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it.each(
    (Object.keys(REFUSALS) as StartupRefusal["kind"][]).filter((kind) => kind !== "database-busy" && kind !== "disk-full"),
  )("is not offered for %s, which keeps Quit as the primary button", (kind) => {
    drawFailure(refused(kind));

    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Quit" })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Quit" })).toHaveAttribute("data-variant", "ink");
  });

  it("keeps Copy details and Open data folder in Details", async () => {
    const { controls } = drawFailure(refused("database-busy"));
    expect(screen.queryByRole("button", { name: "Copy details" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open data folder" })).not.toBeInTheDocument();

    await press("Details");
    await press("Copy details");

    expect(controls.copyDetails).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open data folder" })).toBeInTheDocument();

    await elapse(2000);
    expect(screen.getByRole("button", { name: "Copy details" })).toBeInTheDocument();
  });
});
