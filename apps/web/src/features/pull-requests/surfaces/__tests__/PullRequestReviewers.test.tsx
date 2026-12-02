import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { createPullRequestDetail } from "../../__tests__/fixtures";
import { PullRequestReviewers } from "../PullRequestReviewers";

describe("PullRequestReviewers", () => {
  it("shows reviewer identities on hover with review state indicators", async () => {
    const reviewed = createPullRequestDetail({
      reviewers: [
        {
          target: {
            kind: "user",
            actor: {
              providerNodeId: "reviewer-node",
              login: "reviewer",
              avatarUrl: "https://avatars.githubusercontent.com/u/1",
              profileUrl: "https://github.com/reviewer",
            },
          },
          state: "approved",
          submittedAt: "2026-07-11T12:00:00.000Z",
        },
        {
          target: { kind: "team", providerNodeId: "team-node", organization: "Mzeey-Empire", slug: "reviewers" },
          state: "requested",
          submittedAt: null,
        },
      ],
    });

    const { container } = render(
      <TooltipProvider delay={0}>
        <PullRequestReviewers detail={reviewed} />
      </TooltipProvider>,
    );

    const reviewer = screen.getByLabelText("reviewer, Approved");
    expect(screen.getByLabelText("Mzeey-Empire/reviewers, Review requested")).toBeVisible();
    expect(container.querySelector('[data-review-state="approved"]')).toBeInTheDocument();
    expect(container.querySelector('[data-review-state="requested"]')).toBeInTheDocument();

    await userEvent.hover(reviewer);
    expect(await screen.findByText("· Approved")).toBeVisible();
  });

  it("draws nothing when nobody is asked to review", () => {
    const { container } = render(<PullRequestReviewers detail={createPullRequestDetail()} />);
    expect(container).toBeEmptyDOMElement();
  });
});
