import { createMockMessage } from "@mcode/contracts/testing";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { Suspense } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MessageBubble } from "../MessageBubble";
import { DeltaBlock } from "../../narrative/DeltaBlock";
import { AwaitMarkdownContent, preloadMarkdownContent } from "@/components/chat/LazyMarkdownContent";
import { createEmptyThreadRecord } from "@/stores/thread-record";
import { resetThreadStoreForTests } from "@/stores/thread-store-test-utils";

// The real renderer, unmocked: the point is whether the first frame goes through the plain-text fallback.
const MARKDOWN = "Done with **bold** words.";

beforeEach(() => {
  resetThreadStoreForTests({ records: new Map([["thread-1", createEmptyThreadRecord()]]) });
});

afterEach(cleanup);

// Ordered: the first test needs the module not yet loaded, and the module stays loaded for the rest of the file.
describe("the first streamed answer", () => {
  it("is held back until the markdown renderer is loaded, then shown", async () => {
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(
        <Suspense fallback={<span>loading</span>}>
          <AwaitMarkdownContent />
          <p>chat</p>
        </Suspense>,
      );
    });
    expect(view.queryByText("chat")).toBeNull();
    expect(view.container.textContent).toBe("loading");

    await act(async () => { await preloadMarkdownContent(); });

    await waitFor(() => expect(view.queryByText("chat")).not.toBeNull());
  });

  it("renders formatted on its first frame once the renderer is loaded", () => {
    const { container } = render(
      <MessageBubble message={createMockMessage({ thread_id: "thread-1", role: "assistant", content: MARKDOWN })} />,
    );
    const body = container.querySelector("[data-testid='assistant-response-text']");
    expect(body?.querySelector("strong")?.textContent).toBe("bold");
    expect(body?.textContent).not.toContain("**");
  });

  it("renders a streamed block formatted on its first frame, without swapping from plain text", () => {
    const { container } = render(<DeltaBlock text={`${MARKDOWN}\n\n`} isStreaming={false} revealThreadId="thread-1" />);
    expect(container.querySelector("strong")?.textContent).toBe("bold");
    expect(container.textContent).not.toContain("**");
  });
});
