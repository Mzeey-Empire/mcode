import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { createPullRequestDetail } from "../../__tests__/fixtures";
import { PullRequestDescription, type PullRequestDescriptionProps } from "../PullRequestDescription";

const SIGNED_IMAGE = "https://private-user-images.githubusercontent.com/1/2-abc.png?jwt=eyJ0";
const ATTACHMENT_VIDEO = "https://github.com/user-attachments/assets/1234-abcd";
const ATTACHMENT_AUDIO = "https://github.com/user-attachments/assets/5678-efgh";

function renderDescription(overrides: Partial<PullRequestDescriptionProps["detail"]> = {}) {
  const detail = createPullRequestDetail({ body: "Source **markdown**", ...overrides });
  return render(
    <TooltipProvider delay={0}>
      <PullRequestDescription detail={detail} boundedData={null} />
    </TooltipProvider>,
  );
}

describe("PullRequestDescription", () => {
  it("shows GitHub's rendering of the description, not its Markdown source", () => {
    renderDescription({ bodyHtml: "<h2>Why</h2><ul><li>First reason</li></ul>" });

    expect(screen.getByRole("heading", { name: "Why" })).toBeVisible();
    expect(screen.getByRole("listitem")).toHaveTextContent("First reason");
    expect(screen.queryByText("Source **markdown**")).not.toBeInTheDocument();
  });

  it("falls back to the Markdown source when GitHub's rendering is missing", async () => {
    renderDescription({ bodyHtml: null });

    // The Markdown renderer loads lazily, and its first load in a cold test run can take seconds.
    expect(await screen.findByText("markdown", {}, { timeout: 12_000 })).toBeVisible();
  });

  it("says so when the pull request has no description", () => {
    renderDescription({ body: "", bodyHtml: null });

    expect(screen.getByText("No description")).toBeVisible();
  });

  it("links Edit on GitHub to the pull request on GitHub", () => {
    renderDescription({ url: "https://github.com/Mzeey-Empire/mcode/pull/42" });

    const edit = screen.getByRole("link", { name: "Edit on GitHub" });
    expect(edit).toHaveAttribute("href", "https://github.com/Mzeey-Empire/mcode/pull/42");
    expect(edit).toHaveAttribute("target", "_blank");
    expect(edit).toHaveAttribute("rel", expect.stringContaining("noopener"));
  });

  it("offers no Edit on GitHub link for an address that is not http or https", () => {
    renderDescription({ url: "javascript:alert(1)" });

    expect(screen.queryByRole("link", { name: "Edit on GitHub" })).not.toBeInTheDocument();
  });

  it("strips scripts, handlers, frames and sender-host images from the rendering", () => {
    const { container } = renderDescription({
      bodyHtml:
        `<p onclick="window.hacked = 1">Hello</p>` +
        `<script>window.hacked = 2</script>` +
        `<iframe src="https://evil.example.com/frame"></iframe>` +
        `<img src="https://tracker.example.com/pixel.png" alt="pixel" onerror="window.hacked = 3">`,
    });

    expect(screen.getByText("Hello")).toBeVisible();
    expect(container.querySelector("script, iframe")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("[onclick], [onerror]")).toBeNull();
    expect(container.innerHTML).not.toContain("tracker.example.com");
    expect(container.innerHTML).not.toContain("evil.example.com");
  });

  it("shows a fenced diff block as a code block with its language and a copy button", async () => {
    const user = userEvent.setup();
    const { container } = renderDescription({
      bodyHtml:
        `<div class="highlight highlight-source-diff notranslate position-relative overflow-auto" dir="auto">`
        + `<pre class="notranslate"><span class="pl-md">-old line</span>\n<span class="pl-mi1">+new line</span>\n</pre></div>`,
    });

    const block = container.querySelector("[data-remote-code-block]");
    expect(block).not.toBeNull();
    expect(within(block as HTMLElement).getByText("diff")).toBeVisible();
    await user.click(within(block as HTMLElement).getByRole("button", { name: "Copy code" }));
    expect(await navigator.clipboard.readText()).toBe("-old line\n+new line");
  });

  it("shows a fenced block with no language through the same code block", () => {
    const { container } = renderDescription({
      bodyHtml: `<div class="snippet-clipboard-content"><pre class="notranslate"><code>plain text\n</code></pre></div>`,
    });

    const block = container.querySelector("[data-remote-code-block]") as HTMLElement;
    expect(within(block).getByText("text")).toBeVisible();
    expect(within(block).getByRole("button", { name: "Copy code" })).toBeVisible();
  });

  it("opens a GitHub-hosted image in a lightbox that Escape closes", async () => {
    const user = userEvent.setup();
    renderDescription({ bodyHtml: `<p>Before</p><img src="${SIGNED_IMAGE}" alt="shot">` });

    await user.click(screen.getByRole("button", { name: "Open image: shot" }));
    expect(await screen.findByRole("dialog")).toBeVisible();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("draws an image and a video at the size the comment gives them", () => {
    const { container } = renderDescription({
      bodyHtml:
        `<img alt="Prove it works" src="${SIGNED_IMAGE}" width="129" height="28">` +
        `<video src="${ATTACHMENT_VIDEO}" width="640" height="360" controls></video>`,
    });

    const image = screen.getByRole("img", { name: "Prove it works" });
    expect(image).toHaveAttribute("width", "129");
    expect(image).toHaveAttribute("height", "28");
    const video = container.querySelector("video");
    expect(video).toHaveAttribute("width", "640");
    expect(video).toHaveAttribute("height", "360");
  });

  // jsdom does no layout, so this reads the inline style that beats the `h-auto` class; whether the browser then
  // draws the picture at the right pixel size needs a real render.
  it("sizes an image from a height alone, and from a width alone, without squashing it", () => {
    renderDescription({
      bodyHtml:
        `<img alt="tall only" src="${SIGNED_IMAGE}?a" height="28">` +
        `<img alt="wide only" src="${SIGNED_IMAGE}?b" width="129">` +
        `<img alt="both" src="${SIGNED_IMAGE}?c" width="129" height="28">`,
    });

    const heightOnly = screen.getByRole("img", { name: "tall only" });
    expect(heightOnly.style.height).toBe("28px");
    expect(heightOnly.style.width).toBe("auto");
    const widthOnly = screen.getByRole("img", { name: "wide only" });
    expect(widthOnly).toHaveAttribute("width", "129");
    expect(widthOnly.style.height).toBe("");
    expect(screen.getByRole("img", { name: "both" }).getAttribute("style")).toBeNull();
  });

  it("leaves an image the comment does not size to its natural size", () => {
    renderDescription({ bodyHtml: `<img alt="shot" src="${SIGNED_IMAGE}">` });

    const image = screen.getByRole("img", { name: "shot" });
    expect(image).not.toHaveAttribute("width");
    expect(image).not.toHaveAttribute("height");
  });

  it("steps through every picture and video in the comment from whichever image was opened", async () => {
    const user = userEvent.setup();
    renderDescription({
      bodyHtml:
        `<img src="${SIGNED_IMAGE}" alt="first">` +
        `<img src="${SIGNED_IMAGE}?second" alt="second">` +
        `<video src="${ATTACHMENT_VIDEO}" controls></video>`,
    });

    await user.click(screen.getByRole("button", { name: "Open image: second" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("2 / 3")).toBeVisible();
    expect(within(dialog).getByRole("img", { name: "second" })).toBeVisible();

    await user.click(within(dialog).getByRole("button", { name: "Next slide" }));
    expect(within(dialog).getByText("3 / 3")).toBeVisible();
    expect(dialog.querySelector(`video source[src="${ATTACHMENT_VIDEO}"]`)).not.toBeNull();
    expect(within(dialog).queryByRole("img")).toBeNull();

    await user.click(within(dialog).getByRole("button", { name: "Previous slide" }));
    await user.click(within(dialog).getByRole("button", { name: "Previous slide" }));
    expect(within(dialog).getByText("1 / 3")).toBeVisible();
    expect(within(dialog).getByRole("img", { name: "first" })).toBeVisible();
    expect(dialog.querySelector("video")).toBeNull();
  });

  it("steps to a video written with a child source, and labels the steps for both kinds", async () => {
    const user = userEvent.setup();
    renderDescription({
      bodyHtml:
        `<img src="${SIGNED_IMAGE}" alt="shot">` +
        `<video controls><source src="${ATTACHMENT_VIDEO}" type="video/mp4"></video>`,
    });

    await user.click(screen.getByRole("button", { name: "Open image: shot" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("1 / 2")).toBeVisible();

    await user.click(within(dialog).getByRole("button", { name: "Next slide" }));
    expect(within(dialog).getByText("2 / 2")).toBeVisible();
    expect(dialog.querySelector(`video source[src="${ATTACHMENT_VIDEO}"]`)).not.toBeNull();
    expect(within(dialog).queryByRole("button", { name: /image/i })).toBeNull();
  });

  it("carries every format of a video into the viewer, in order, so the viewer can play what the inline player can", async () => {
    const user = userEvent.setup();
    renderDescription({
      bodyHtml:
        `<img src="${SIGNED_IMAGE}" alt="shot">` +
        `<video controls><source src="${ATTACHMENT_VIDEO}" type="video/quicktime">` +
        `<source src="${ATTACHMENT_VIDEO}-web" type="video/mp4"></video>`,
    });

    await user.click(screen.getByRole("button", { name: "Open image: shot" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Next slide" }));

    const sources = Array.from(dialog.querySelectorAll("video source"));
    expect(sources.map((source) => [source.getAttribute("src"), source.getAttribute("type")])).toEqual([
      [ATTACHMENT_VIDEO, "video/quicktime"],
      [`${ATTACHMENT_VIDEO}-web`, "video/mp4"],
    ]);
  });

  it("opens the viewer on the clicked image, ignoring an image inside a link, and shows no carousel for a lone image", async () => {
    const user = userEvent.setup();
    renderDescription({
      bodyHtml:
        `<a href="https://github.com/acme/app/pull/1"><img src="${SIGNED_IMAGE}?linked" alt="linked"></a>` +
        `<img src="${SIGNED_IMAGE}" alt="shot">`,
    });

    await user.click(screen.getByRole("button", { name: "Open image: shot" }));
    const dialog = await screen.findByRole("dialog");

    expect(within(dialog).getByRole("img", { name: "shot" })).toBeVisible();
    expect(within(dialog).queryByRole("button", { name: "Next slide" })).toBeNull();
    expect(within(dialog).queryByText(/\d+ \/ \d+/)).toBeNull();
  });

  it("plays a GitHub attachment's video and audio in place", () => {
    const { container } = renderDescription({
      bodyHtml:
        `<video src="${ATTACHMENT_VIDEO}" controls></video>` +
        `<audio controls><source src="${ATTACHMENT_AUDIO}" type="audio/mpeg"></audio>`,
    });

    expect(container.querySelector(`video[src="${ATTACHMENT_VIDEO}"]`)).not.toBeNull();
    expect(container.querySelector(`audio source[src="${ATTACHMENT_AUDIO}"]`)).not.toBeNull();
  });

  it("drops video from a host that is not GitHub's", () => {
    const { container } = renderDescription({
      bodyHtml: `<p>Clip</p><video src="https://evil.example.com/a.mp4" controls></video>`,
    });

    expect(screen.getByText("Clip")).toBeVisible();
    expect(container.querySelector("video")).toBeNull();
  });

  it("folds and unfolds under its heading while staying open to start with", async () => {
    const user = userEvent.setup();
    renderDescription({ bodyHtml: "<p>Body text</p>" });

    const heading = screen.getByRole("button", { name: "Description" });
    expect(within(screen.getByRole("region", { name: "Description" })).getByText("Body text")).toBeVisible();

    await user.click(heading);
    expect(screen.queryByText("Body text")).not.toBeInTheDocument();
  });
});
