import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MessageListOverlays } from "./MessageListOverlays";

function renderOverlays(showJumpToLatest: boolean, onJumpToLatest = vi.fn(), contentPaddingRight?: string, newReplyBelow = false) {
  render(
    <MessageListOverlays
      messages={[]}
      isLoadingMore={false}
      isLoadingNewer={false}
      onSelectedTextComment={undefined}
      onDeleteSelectedTextComment={undefined}
      onSelectedTextCommentEditorChange={undefined}
      selectedTextCommentEditor={undefined}
      selectedTextCommentEditorScope={undefined}
      onOpenSelectedTextCommentEditor={undefined}
      viewportRef={{ current: null }}
      renderedThreadId="thread-1"
      stickyPreview={null}
      contentPaddingRight={contentPaddingRight}
      isStickyVisible={false}
      onJumpToUserMessage={vi.fn()}
      chromeInsets={{ top: 0, bottom: 0 }}
      showJumpToLatest={showJumpToLatest}
      newReplyBelow={newReplyBelow}
      onJumpToLatest={onJumpToLatest}
    />,
  );
  return onJumpToLatest;
}

describe("Jump to latest pill", () => {
  it("is absent while the reader is at the tail", () => {
    renderOverlays(false);
    expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
  });

  it("returns the reader to the tail when clicked", () => {
    const onJumpToLatest = renderOverlays(true);
    fireEvent.click(screen.getByRole("button", { name: "Jump to latest" }));
    expect(onJumpToLatest).toHaveBeenCalledTimes(1);
  });

  it("says a new reply waits below when one landed while the reader was away, and still jumps", () => {
    const onJumpToLatest = renderOverlays(true, vi.fn(), undefined, true);
    expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "New reply" }));
    expect(onJumpToLatest).toHaveBeenCalledTimes(1);
  });

  it("clears the strip behind the pill so no text sits under it, and only while the pill shows", () => {
    const { unmount } = render(<div />);
    unmount();
    renderOverlays(false);
    expect(screen.queryByTestId("jump-to-latest-band")).toBeNull();
    cleanup();
    renderOverlays(true);
    const band = screen.getByTestId("jump-to-latest-band");
    // The strip only paints: the transcript under it still takes the wheel.
    expect(band).toHaveClass("pointer-events-none");
  });

  it("keeps the docked overview's reserve out of the pill's centring box", () => {
    renderOverlays(true, vi.fn(), "328px");
    const fade = screen.getByRole("button", { name: "Jump to latest" }).parentElement?.parentElement;
    expect(fade?.style.right).toBe("328px");
  });
});
