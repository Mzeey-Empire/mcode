import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { ImageAttachmentLightbox, type ImageLightboxSlide } from "./ImageAttachmentLightbox";

const createItems = (source: string, count = 3) =>
  Array.from({ length: count }, (_, index) => ({
    kind: "image" as const,
    src: `https://example.test/${source}-${String(index + 1)}.png`,
    title: `Image ${String(index + 1)}`,
  }));

describe("ImageAttachmentLightbox", () => {
  it("keeps the selected slide when attachment URLs refresh", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <ImageAttachmentLightbox open onOpenChange={vi.fn()} items={createItems("fallback")} />,
    );

    await user.click(screen.getByRole("button", { name: "Next slide" }));
    await user.click(screen.getByRole("button", { name: "Next slide" }));
    expect(screen.getByRole("img", { name: "Image 3" })).toHaveAttribute(
      "src",
      "https://example.test/fallback-3.png",
    );

    rerender(
      <ImageAttachmentLightbox open onOpenChange={vi.fn()} items={createItems("transport")} />,
    );

    expect(screen.getByRole("img", { name: "Image 3" })).toHaveAttribute(
      "src",
      "https://example.test/transport-3.png",
    );
  });

  it("keeps the focused slide dot when attachment URLs refresh", () => {
    const { rerender } = render(
      <ImageAttachmentLightbox open onOpenChange={vi.fn()} items={createItems("fallback")} />,
    );
    const secondDot = screen.getByRole("button", { name: "Go to slide 2 of 3" });
    secondDot.focus();
    expect(secondDot).toHaveFocus();

    rerender(
      <ImageAttachmentLightbox open onOpenChange={vi.fn()} items={createItems("transport")} />,
    );

    expect(screen.getByRole("button", { name: "Go to slide 2 of 3" })).toHaveFocus();
  });

  it("clamps the selected slide when the tray shrinks", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <ImageAttachmentLightbox open onOpenChange={vi.fn()} items={createItems("original")} />,
    );

    await user.click(screen.getByRole("button", { name: "Next slide" }));
    await user.click(screen.getByRole("button", { name: "Next slide" }));
    rerender(
      <ImageAttachmentLightbox open onOpenChange={vi.fn()} items={createItems("shrunk", 2)} />,
    );
    expect(screen.getByRole("img", { name: "Image 2" })).toHaveAttribute(
      "src",
      "https://example.test/shrunk-2.png",
    );

    rerender(
      <ImageAttachmentLightbox open onOpenChange={vi.fn()} items={createItems("restored")} />,
    );
    expect(screen.getByRole("img", { name: "Image 2" })).toHaveAttribute(
      "src",
      "https://example.test/restored-2.png",
    );
  });

  it("uses the requested initial index each time the dialog opens", async () => {
    const user = userEvent.setup();
    const items = createItems("attachment");
    const { rerender } = render(
      <ImageAttachmentLightbox open onOpenChange={vi.fn()} items={items} initialIndex={0} />,
    );

    await user.click(screen.getByRole("button", { name: "Next slide" }));
    await user.click(screen.getByRole("button", { name: "Next slide" }));
    rerender(
      <ImageAttachmentLightbox open={false} onOpenChange={vi.fn()} items={items} initialIndex={1} />,
    );
    rerender(
      <ImageAttachmentLightbox open onOpenChange={vi.fn()} items={items} initialIndex={1} />,
    );

    expect(screen.getByRole("img", { name: "Image 2" })).toHaveAttribute(
      "src",
      "https://example.test/attachment-2.png",
    );
  });

  it("clears the failed-image state when the current source changes", () => {
    const { rerender } = render(
      <ImageAttachmentLightbox open onOpenChange={vi.fn()} items={createItems("fallback", 1)} />,
    );

    fireEvent.error(screen.getByRole("img", { name: "Image 1" }));
    expect(screen.getByText("Could not load this image. Close the preview or press Escape.")).toBeVisible();

    rerender(
      <ImageAttachmentLightbox open onOpenChange={vi.fn()} items={createItems("transport", 1)} />,
    );

    expect(screen.getByRole("img", { name: "Image 1" })).toHaveAttribute(
      "src",
      "https://example.test/transport-1.png",
    );
  });

  it("plays a video slide with controls, and reads its failure as a video", () => {
    const items: ImageLightboxSlide[] = [
      { kind: "image", src: "https://example.test/still.png", title: "Still" },
      { kind: "video", sources: [{ src: "https://example.test/clip.mp4" }], title: "Clip" },
    ];
    render(<ImageAttachmentLightbox open onOpenChange={vi.fn()} items={items} initialIndex={1} />);

    const dialog = screen.getByRole("dialog");
    const video = dialog.querySelector("video");
    expect(video?.querySelector("source")).toHaveAttribute("src", "https://example.test/clip.mp4");
    expect(video).toHaveAttribute("controls");
    expect(screen.queryByRole("img", { name: "Clip" })).toBeNull();

    fireEvent.error(video as HTMLVideoElement);
    expect(screen.getByText("Could not load this video. Close the preview or press Escape.")).toBeVisible();
  });

  it("offers a video's formats in the sender's order, and fails the slide only when the last one fails to load", () => {
    const items: ImageLightboxSlide[] = [
      {
        kind: "video",
        sources: [
          { src: "https://example.test/clip.mov", type: "video/quicktime" },
          { src: "https://example.test/clip.mp4", type: "video/mp4" },
        ],
        title: "Clip",
      },
    ];
    render(<ImageAttachmentLightbox open onOpenChange={vi.fn()} items={items} />);

    const video = screen.getByRole("dialog").querySelector("video") as HTMLVideoElement;
    const sources = Array.from(video.querySelectorAll("source"));
    expect(video).not.toHaveAttribute("src");
    expect(sources.map((source) => [source.getAttribute("src"), source.getAttribute("type")])).toEqual([
      ["https://example.test/clip.mov", "video/quicktime"],
      ["https://example.test/clip.mp4", "video/mp4"],
    ]);

    fireEvent.error(sources[0] as HTMLSourceElement);
    expect(screen.queryByText(/Could not load this video/)).toBeNull();
    expect(screen.getByRole("dialog").querySelector("video")).not.toBeNull();

    fireEvent.error(sources[1] as HTMLSourceElement);
    expect(screen.getByText("Could not load this video. Close the preview or press Escape.")).toBeVisible();
  });

  it("leaves the video behind when the viewer steps to another slide", async () => {
    const user = userEvent.setup();
    const items: ImageLightboxSlide[] = [
      { kind: "video", sources: [{ src: "https://example.test/clip.mp4" }], title: "Clip" },
      { kind: "image", src: "https://example.test/still.png", title: "Still" },
    ];
    render(<ImageAttachmentLightbox open onOpenChange={vi.fn()} items={items} />);
    expect(screen.getByRole("dialog").querySelector("video")).not.toBeNull();

    await user.click(screen.getByRole("button", { name: "Next slide" }));

    expect(screen.getByTestId("image-attachment-lightbox").querySelector("video")).toBeNull();
    expect(screen.getByRole("img", { name: "Still" })).toBeVisible();
  });
});
