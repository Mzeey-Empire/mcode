import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { UpdateStatus } from "../state/update-status";
import {
  keepReleaseNotesForInstall,
  readInstalledReleaseNotes,
  registerWhatsNewHandlers,
  saveInstalledReleaseNotes,
} from "../whats-new";

let userData: string;

beforeEach(() => {
  userData = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-whats-new-"));
});

afterEach(() => {
  NodeFS.rmSync(userData, { recursive: true, force: true });
});

describe("installed release notes", () => {
  it("returns the saved notes only for the running version", () => {
    saveInstalledReleaseNotes(userData, "0.14.0", "- Archived threads live under Archived");
    expect(readInstalledReleaseNotes(userData, "0.14.0")).toBe("- Archived threads live under Archived");
    expect(readInstalledReleaseNotes(userData, "0.13.0")).toBeNull();
  });

  it("returns null when nothing was saved, as on a fresh install or after a manual install", () => {
    expect(readInstalledReleaseNotes(userData, "0.14.0")).toBeNull();
  });

  it("returns null for a record that is not valid", () => {
    NodeFS.writeFileSync(NodePath.join(userData, "installed-release-notes.json"), "{not json");
    expect(readInstalledReleaseNotes(userData, "0.14.0")).toBeNull();
    NodeFS.writeFileSync(NodePath.join(userData, "installed-release-notes.json"), JSON.stringify({ version: "0.14.0", notes: 3 }));
    expect(readInstalledReleaseNotes(userData, "0.14.0")).toBeNull();
  });

  it("keeps the newest download's notes", () => {
    saveInstalledReleaseNotes(userData, "0.14.0", "old");
    saveInstalledReleaseNotes(userData, "0.14.1", "new");
    expect(readInstalledReleaseNotes(userData, "0.14.0")).toBeNull();
    expect(readInstalledReleaseNotes(userData, "0.14.1")).toBe("new");
  });
});

describe("keepReleaseNotesForInstall", () => {
  function publisher() {
    const listeners = new Set<(status: UpdateStatus) => void>();
    return {
      updates: { subscribe: (listener: (status: UpdateStatus) => void) => { listeners.add(listener); return () => listeners.delete(listener); } },
      publish: (status: UpdateStatus) => listeners.forEach((listener) => listener(status)),
    };
  }

  it("saves the notes when a download with notes finishes", () => {
    const { updates, publish } = publisher();
    keepReleaseNotesForInstall(updates, userData);
    publish({ state: "available", version: "0.14.0", releaseNotes: "- Offered, not downloaded" });
    expect(readInstalledReleaseNotes(userData, "0.14.0")).toBeNull();
    publish({ state: "downloaded", version: "0.14.0", releaseNotes: "- Faster threads", installWhenIdle: false });
    expect(readInstalledReleaseNotes(userData, "0.14.0")).toBe("- Faster threads");
  });

  it("saves nothing for a download that has no notes", () => {
    const { updates, publish } = publisher();
    keepReleaseNotesForInstall(updates, userData);
    publish({ state: "downloaded", version: "0.14.0", installWhenIdle: false });
    expect(NodeFS.readdirSync(userData)).toEqual([]);
  });
});

describe("registerWhatsNewHandlers", () => {
  it("answers whether this launch is a fresh install, and with the notes", async () => {
    const handlers = new Map<string, () => unknown>();
    const ipc = { handle: vi.fn((channel: string, listener: () => unknown) => void handlers.set(channel, listener)) };
    registerWhatsNewHandlers(ipc, { isFreshInstall: false, readNotes: () => "- Faster threads" });
    expect(handlers.get("app:is-fresh-install")?.()).toBe(false);
    expect(handlers.get("app:get-installed-release-notes")?.()).toBe("- Faster threads");

    const fresh = new Map<string, () => unknown>();
    registerWhatsNewHandlers({ handle: (channel, listener) => void fresh.set(channel, listener) }, { isFreshInstall: true, readNotes: () => null });
    expect(fresh.get("app:is-fresh-install")?.()).toBe(true);
    expect(fresh.get("app:get-installed-release-notes")?.()).toBeNull();
  });
});
