import type { PullRequestResolveResult } from "@mcode/contracts/pull-requests";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createResolveResult } from "../../__tests__/fixtures";
import type { PullRequestResolveTransport } from "@/transport/pull-request-resolve";
import { PULL_REQUEST_METADATA_TTL_MS, usePullRequestMetadataStore } from "../pullRequestMetadataStore";

const TARGET = { repository: "Acme/App", number: 412 };

function transportAnswering(...answers: (PullRequestResolveResult | Error)[]) {
  const resolve = vi.fn<PullRequestResolveTransport["resolve"]>(async () => {
    const answer = answers.shift() ?? answers.at(-1);
    if (answer instanceof Error) throw answer;
    return answer!;
  });
  return { resolve };
}

describe("the hover card's metadata cache", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    usePullRequestMetadataStore.setState({ entries: {} });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads a pull request once per cache lifetime and again after it", async () => {
    const transport = transportAnswering(createResolveResult());
    const { request } = usePullRequestMetadataStore.getState();

    await request(TARGET, transport);
    await request(TARGET, transport);
    vi.advanceTimersByTime(PULL_REQUEST_METADATA_TTL_MS - 1);
    await request(TARGET, transport);
    expect(transport.resolve).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    await request(TARGET, transport);
    expect(transport.resolve).toHaveBeenCalledTimes(2);
  });

  it("keeps a failed read for the same lifetime, whether GitHub refused or the call threw", async () => {
    const refused = transportAnswering({ ok: false, error: { code: "not_found", message: "No access." } });
    const thrown = transportAnswering(new Error("offline"));
    const { request } = usePullRequestMetadataStore.getState();

    await request(TARGET, refused);
    await request(TARGET, refused);
    await request({ repository: "acme/other", number: 1 }, thrown);
    await request({ repository: "acme/other", number: 1 }, thrown);

    expect(refused.resolve).toHaveBeenCalledTimes(1);
    expect(thrown.resolve).toHaveBeenCalledTimes(1);
    expect(usePullRequestMetadataStore.getState().entries["acme/app#412"]?.status).toBe("failed");
    expect(usePullRequestMetadataStore.getState().entries["acme/other#1"]?.status).toBe("failed");
  });

  it("starts one read for concurrent requests and shares one entry across spellings of the repository", async () => {
    const transport = transportAnswering(createResolveResult());
    const { request } = usePullRequestMetadataStore.getState();

    await Promise.all([request(TARGET, transport), request({ repository: "acme/app", number: 412 }, transport)]);

    expect(transport.resolve).toHaveBeenCalledTimes(1);
  });

  it("reads an open draft as a draft", async () => {
    const draft = { ...createResolveResult(), readiness: "draft" } as PullRequestResolveResult;
    await usePullRequestMetadataStore.getState().request(TARGET, transportAnswering(draft));

    const entry = usePullRequestMetadataStore.getState().entries["acme/app#412"];
    expect(entry?.status === "ready" && entry.metadata.state).toBe("draft");
  });
});
