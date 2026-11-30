import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocationInput, overflowsInline } from "../LocationInput";

describe("overflowsInline", () => {
  it("is true only when the text is wider than its box", () => {
    expect(overflowsInline({ scrollWidth: 301, clientWidth: 300 })).toBe(true);
    expect(overflowsInline({ scrollWidth: 300, clientWidth: 300 })).toBe(false);
    expect(overflowsInline({ scrollWidth: 120, clientWidth: 300 })).toBe(false);
  });
});

describe("LocationInput", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  /** jsdom does no layout, so the width the browser would measure is stated here. */
  function measure(widths: { readonly text: number; readonly box: number }): void {
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(widths.text);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(widths.box);
  }

  const fadeFrame = () => screen.getByTestId("location-fade").parentElement;

  it("fades the start of a path it cannot show whole, until the user focuses it, and again after", async () => {
    measure({ text: 640, box: 300 });
    const user = userEvent.setup();
    render(<LocationInput aria-label="Location" value="/very/long/path/to/the/project-folder" readOnly />);

    expect(fadeFrame()).toHaveAttribute("data-clipped");

    await user.click(screen.getByRole("textbox", { name: "Location" }));
    expect(fadeFrame()).not.toHaveAttribute("data-clipped");

    await user.tab();
    expect(fadeFrame()).toHaveAttribute("data-clipped");
  });

  it("shows no fade for a path that fits", () => {
    measure({ text: 120, box: 300 });
    render(<LocationInput aria-label="Location" value="~/src" readOnly />);

    expect(fadeFrame()).not.toHaveAttribute("data-clipped");
  });
});
