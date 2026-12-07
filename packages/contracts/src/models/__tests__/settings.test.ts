import { describe, it, expect } from "vitest";
import { getDefaultSettings, PartialSettingsSchema, SettingsSchema } from "../settings.js";

describe("settings.diagnostics.crashDumps", () => {
  it("defaults older settings to off and preserves an explicit opt-in", () => {
    const legacy = SettingsSchema().parse({ diagnostics: { recording: false } });
    expect(legacy.diagnostics).toEqual({ recording: false, crashDumps: false });

    const patch = PartialSettingsSchema().parse({ diagnostics: { crashDumps: true } });
    const enabled = SettingsSchema().parse(patch);
    expect(enabled.diagnostics).toEqual({ recording: true, crashDumps: true });
  });
});

describe("settings.links", () => {
  it("defaults a pull request click to the right panel and Ctrl or Cmd+click to the in-app Browser", () => {
    expect(getDefaultSettings().links).toEqual({
      pullRequest: { click: "panel", modifiedClick: "browser" },
      web: { click: "system", modifiedClick: "browser" },
    });
  });

  it("keeps the other three choices when one is changed", () => {
    const patch = PartialSettingsSchema().parse({ links: { pullRequest: { click: "system" } } });
    expect(SettingsSchema().parse(patch).links).toEqual({
      pullRequest: { click: "system", modifiedClick: "browser" },
      web: { click: "system", modifiedClick: "browser" },
    });
  });

  it("offers no right panel for other web links, which have no tab there", () => {
    const input = { links: { web: { click: "panel" } } };
    expect(SettingsSchema().safeParse(input).success).toBe(false);
    expect(PartialSettingsSchema().safeParse(input).success).toBe(false);
  });
});

describe("settings.provider.enabled", () => {
  it("defaults claude/codex/copilot to true and others to false", () => {
    const s = getDefaultSettings();
    expect(s.provider.enabled).toEqual({
      claude: true, codex: true, copilot: true,
      gemini: false, cursor: false, opencode: false, devin: false,
    });
  });

  it("accepts partial updates that flip individual providers", () => {
    const parsed = PartialSettingsSchema().parse({
      provider: { enabled: { codex: false } },
    });
    expect(parsed.provider?.enabled?.codex).toBe(false);
  });
});

describe("conversation memory settings", () => {
  it("does not expose the retired thread-cache memory control", () => {
    expect(getDefaultSettings()).not.toHaveProperty("performance");
    expect(SettingsSchema().parse({ performance: { threadCacheSize: 50 } }))
      .not.toHaveProperty("performance");
    expect(PartialSettingsSchema().parse({ performance: { threadCacheSize: 12 } }))
      .not.toHaveProperty("performance");
  });
});

describe("thread.completion.retentionDays", () => {
  it("defaults to 3 days", () => {
    expect(getDefaultSettings().thread.completion.retentionDays).toBe(3);
  });

  it.each([null, 1, 365])("accepts %s", (retentionDays) => {
    expect(
      SettingsSchema().parse({ thread: { completion: { retentionDays } } })
        .thread.completion.retentionDays,
    ).toBe(retentionDays);
    expect(
      PartialSettingsSchema().parse({ thread: { completion: { retentionDays } } })
        .thread?.completion?.retentionDays,
    ).toBe(retentionDays);
  });

  it.each([0, -1, 366, 1.5, "3", "never", {}, []])(
    "rejects malformed value %j at full and partial settings boundaries",
    (retentionDays) => {
      const input = { thread: { completion: { retentionDays } } };
      expect(SettingsSchema().safeParse(input).success).toBe(false);
      expect(PartialSettingsSchema().safeParse(input).success).toBe(false);
    },
  );
});

describe("thread.completion", () => {
  it.each([null, 7, 14, 30])("round-trips merge completion and Older threshold %s", (olderAfterDays) => {
    const patch = PartialSettingsSchema().parse({
      thread: { completion: { completeOnPrMerge: false }, olderAfterDays },
    });
    const settings = SettingsSchema().parse(patch);
    expect(settings.thread.completion.completeOnPrMerge).toBe(false);
    expect(settings.thread.olderAfterDays).toBe(olderAfterDays);
  });

  it.each([0, 8, "14", 14.5])("rejects unsupported Older threshold %j", (olderAfterDays) => {
    const input = { thread: { olderAfterDays } };
    expect(PartialSettingsSchema().safeParse(input).success).toBe(false);
    expect(SettingsSchema().safeParse(input).success).toBe(false);
  });
  it("does not expose the retired unsafe-worktree policy", () => {
    const legacy = { thread: { completion: { unsafeWorktreePolicy: "delete" } } };

    expect(getDefaultSettings().thread.completion).not.toHaveProperty("unsafeWorktreePolicy");
    expect(SettingsSchema().parse(legacy).thread.completion)
      .not.toHaveProperty("unsafeWorktreePolicy");
    expect(PartialSettingsSchema().parse(legacy).thread?.completion)
      .not.toHaveProperty("unsafeWorktreePolicy");
  });
});

describe("preview.memorySaver", () => {
  it("applies ADR 0002 defaults", () => {
    const s = SettingsSchema().parse({});
    expect(s.preview.memorySaver.maxWarm).toBe(3);
    expect(s.preview.memorySaver.bgIdleMs).toBe(300_000);
    expect(s.preview.memorySaver.hiddenIdleMs).toBe(60_000);
  });

  it("accepts a partial override without backfilling siblings", () => {
    const p = PartialSettingsSchema().parse({
      preview: { memorySaver: { maxWarm: 5 } },
    });
    expect(p.preview?.memorySaver?.maxWarm).toBe(5);
    expect(p.preview?.memorySaver?.bgIdleMs).toBeUndefined();
  });

  it("rejects out-of-range maxWarm", () => {
    expect(SettingsSchema().safeParse({ preview: { memorySaver: { maxWarm: 0 } } }).success).toBe(false);
  });
});

describe("preview settings", () => {
  it("does not expose a rendering-engine choice", () => {
    expect(getDefaultSettings().preview).not.toHaveProperty("rendering");
    expect(
      SettingsSchema().parse({
        preview: { rendering: { engine: "webContentsView" } },
      }).preview,
    ).not.toHaveProperty("rendering");
    expect(
      PartialSettingsSchema().parse({
        preview: { rendering: { engine: "webview" } },
      }).preview,
    ).not.toHaveProperty("rendering");
  });
});

describe("settings.provider.cursor", () => {
  it("fills Cursor ACP tuning defaults", () => {
    const s = getDefaultSettings();
    expect(s.provider.cursor).toEqual({
      alwaysSendFullInstructions: false,
      fullPreambleEveryNTurns: 12,
      idleSessionTtlMinutes: 20,
      retryTransientFailuresOnce: true,
      rateLimitRetryBackoffMs: 3000,
      verboseFailureLogs: true,
      autoAnswerAskQuestions: true,
      echoAskQuestionsToTimeline: false,
    });
  });

  it("accepts PartialSettings overrides for Cursor ACP knobs", () => {
    const parsed = PartialSettingsSchema().parse({
      provider: {
        cursor: {
          alwaysSendFullInstructions: true,
          fullPreambleEveryNTurns: 0,
          idleSessionTtlMinutes: 60,
        },
      },
    });
    expect(parsed.provider?.cursor?.alwaysSendFullInstructions).toBe(true);
    expect(parsed.provider?.cursor?.fullPreambleEveryNTurns).toBe(0);
    expect(parsed.provider?.cursor?.idleSessionTtlMinutes).toBe(60);
  });

  it("no longer exposes a manual usage email setting", () => {
    expect(getDefaultSettings().provider.cursor).not.toHaveProperty("usageEmail");
    expect(
      SettingsSchema().parse({ provider: { cursor: { usageEmail: "dev@example.com" } } })
        .provider.cursor,
    ).not.toHaveProperty("usageEmail");
    expect(
      PartialSettingsSchema().parse({ provider: { cursor: { usageEmail: "dev@example.com" } } })
        .provider?.cursor,
    ).not.toHaveProperty("usageEmail");
  });
});

describe("settings.externalApps.defaultEditor", () => {
  it("defaults to an empty string (unset)", () => {
    const s = getDefaultSettings();
    expect(s.externalApps.defaultEditor).toBe("");
  });

  it("parses a valid app id", () => {
    const s = SettingsSchema().parse({ externalApps: { defaultEditor: "code" } });
    expect(s.externalApps.defaultEditor).toBe("code");
  });

  it("rejects a non-string default editor", () => {
    expect(
      SettingsSchema().safeParse({ externalApps: { defaultEditor: 42 } }).success,
    ).toBe(false);
  });

  it("accepts a PartialSettings override without backfilling siblings", () => {
    const p = PartialSettingsSchema().parse({
      externalApps: { defaultEditor: "cursor" },
    });
    expect(p.externalApps?.defaultEditor).toBe("cursor");
  });
});

describe("provider.opencode.serveUrl", () => {
  const parseServeUrl = (serveUrl: string) =>
    SettingsSchema().parse({ provider: { opencode: { serveUrl } } }).provider.opencode.serveUrl;

  it("defaults to empty so the adapter spawns a pooled local server", () => {
    expect(getDefaultSettings().provider.opencode.serveUrl).toBe("");
  });

  it.each([
    ["", ""],
    ["  ", ""],
    ["http://127.0.0.1:4096", "http://127.0.0.1:4096"],
    ["http://127.0.0.1:4096/", "http://127.0.0.1:4096"],
    ["https://OpenCode.example.com/serve/", "https://opencode.example.com/serve"],
  ])("accepts %j as %j", (input, expected) => {
    expect(parseServeUrl(input)).toBe(expected);
  });

  it.each([
    "file:///tmp/opencode.sock",
    "javascript:alert(1)",
    "ws://127.0.0.1:4096",
    "not a url",
    "127.0.0.1:4096",
    "http://user:secret@127.0.0.1:4096",
    "http://127.0.0.1:4096/?directory=/etc",
  ])("rejects %j", (serveUrl) => {
    expect(SettingsSchema().safeParse({ provider: { opencode: { serveUrl } } }).success).toBe(false);
    expect(PartialSettingsSchema().safeParse({ provider: { opencode: { serveUrl } } }).success).toBe(false);
  });

  it("normalizes a partial update the same way", () => {
    expect(
      PartialSettingsSchema().parse({ provider: { opencode: { serveUrl: "http://localhost:4096/" } } })
        .provider?.opencode?.serveUrl,
    ).toBe("http://localhost:4096");
  });
});
