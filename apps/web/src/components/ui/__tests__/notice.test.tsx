import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Notice } from "../notice";

describe("Notice", () => {
  it("runs its one action and its dismiss", async () => {
    const user = userEvent.setup();
    const onOpenSettings = vi.fn();
    const onDismiss = vi.fn();
    render(
      <Notice
        tone="warning"
        title="Provider unavailable"
        detail="Claude CLI was not found."
        action={{ label: "Open Settings", onClick: onOpenSettings }}
        onDismiss={onDismiss}
        dismissLabel="Dismiss error"
      />,
    );

    await user.click(screen.getByRole("button", { name: "Open Settings" }));
    await user.click(screen.getByRole("button", { name: "Dismiss error" }));

    expect(onOpenSettings).toHaveBeenCalledOnce();
    expect(onDismiss).toHaveBeenCalledOnce();
    expect(screen.getAllByRole("button")).toHaveLength(2);
  });

  it("keeps a collapsible detail hidden until the user opens it", async () => {
    const user = userEvent.setup();
    render(<Notice tone="warning" collapsible title="Post-checkout hook encountered an error" detail="exited with code 1" />);

    expect(screen.queryByText("exited with code 1")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Show details" }));

    expect(screen.getByText("exited with code 1")).toBeVisible();
    expect(screen.getByRole("button", { name: "Hide details" })).toHaveAttribute("aria-expanded", "true");
  });

  it("keeps the detail on screen and hides the extra text until the user opens it", async () => {
    const user = userEvent.setup();
    render(<Notice tone="error" title="Couldn't move the thread" detail="Try again in a moment." more="SQLITE_BUSY: database is locked" />);

    expect(screen.getByText("Try again in a moment.")).toBeVisible();
    expect(screen.queryByText("SQLITE_BUSY: database is locked")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Show details" }));

    expect(screen.getByText("SQLITE_BUSY: database is locked")).toBeVisible();
    expect(screen.getByText("Try again in a moment.")).toBeVisible();
  });

  describe("inline appearance", () => {
    it("keeps the raw text behind a Details button that reports whether it is open", async () => {
      const user = userEvent.setup();
      render(<Notice appearance="inline" tone="error" title="Couldn't move the thread" detail="Try again in a moment." more="SQLITE_BUSY: database is locked" />);

      const details = screen.getByRole("button", { name: "Details" });
      expect(details).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByRole("button", { name: "Show details" })).toBeNull();
      expect(screen.getByText("Try again in a moment.")).toBeVisible();
      expect(screen.queryByText("SQLITE_BUSY: database is locked")).toBeNull();

      await user.click(details);

      expect(details).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByText("SQLITE_BUSY: database is locked")).toBeVisible();

      await user.click(details);

      expect(screen.queryByText("SQLITE_BUSY: database is locked")).toBeNull();
    });

    it("announces an error as an alert and offers no Details without raw text", () => {
      render(<Notice appearance="inline" tone="error" title="Couldn't move the thread" />);

      expect(screen.getByRole("alert")).toHaveTextContent("Couldn't move the thread");
      expect(screen.queryByRole("button")).toBeNull();
    });

    it("lets a control name the notice it is about through the title id", () => {
      render(
        <>
          <input aria-label="Location" aria-describedby="location-notice" />
          <Notice appearance="inline" tone="error" title="Permission denied" titleId="location-notice" detail="Choose a location you can write to." />
        </>,
      );

      expect(screen.getByRole("textbox", { name: "Location" })).toHaveAccessibleDescription("Permission denied");
    });

    it("still runs its one action", async () => {
      const user = userEvent.setup();
      const onRetry = vi.fn();
      render(<Notice appearance="inline" tone="error" title="Couldn't check" action={{ label: "Retry", onClick: onRetry }} />);

      await user.click(screen.getByRole("button", { name: "Retry" }));

      expect(onRetry).toHaveBeenCalledOnce();
    });

    it("ignores presses on an action that is still running", async () => {
      const user = userEvent.setup();
      const onRetry = vi.fn();
      render(<Notice appearance="inline" tone="error" title="Couldn't start" action={{ label: "Retry", onClick: onRetry, emphasis: "outline", loading: true }} />);

      const retry = screen.getByRole("button", { name: "Retry" });
      await user.click(retry);

      expect(retry).toHaveAttribute("aria-busy", "true");
      expect(onRetry).not.toHaveBeenCalled();
    });
  });

  it.each([
    ["error", "alert"],
    ["warning", "status"],
    ["info", "status"],
    ["success", "status"],
  ] as const)("announces a %s notice as %s", (tone, role) => {
    render(<Notice tone={tone} title="Command failed" />);

    expect(screen.getByRole(role)).toHaveTextContent("Command failed");
  });
});
