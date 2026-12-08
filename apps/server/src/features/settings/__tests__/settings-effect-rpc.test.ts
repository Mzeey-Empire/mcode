import "reflect-metadata";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { ManagedRuntime } from "effect";
import { makeBoundaryRunner } from "@mcode/shared/effect";
import { getDefaultSettings } from "@mcode/contracts/models/settings";
import { routeMessage, type RouterDeps } from "../../../application/transport/ws-router.js";
import { broadcast } from "../../../application/transport/push.js";
import { SettingsEffects, SettingsLive } from "../settings-service.js";

vi.mock("../../../application/transport/push.js", () => ({ broadcast: vi.fn() }));

describe("settings Effect RPC boundary", () => {
  let directory: string;
  let runtime: ManagedRuntime.ManagedRuntime<SettingsEffects, never>;
  let deps: RouterDeps;

  beforeEach(async () => {
    directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-settings-effect-"));
    vi.stubEnv("MCODE_DATA_DIR", directory);
    vi.stubEnv("MCODE_AGENT_RUNTIME", "0");
    NodeFS.writeFileSync(NodePath.join(directory, "settings.json"), JSON.stringify(getDefaultSettings()));
    runtime = ManagedRuntime.make(SettingsLive);
    const effectRunner = makeBoundaryRunner(runtime);
    const settingsService = await effectRunner.run(SettingsEffects);
    deps = { settingsService, effectRunner } as RouterDeps;
  });

  afterEach(async () => {
    await runtime.dispose();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    NodeFS.rmSync(directory, { recursive: true, force: true });
  });

  function request(method: "settings.get" | "settings.update", params: unknown = {}) {
    return routeMessage(JSON.stringify({ id: "settings-request", method, params }), deps);
  }

  it("returns the existing settings result and shares RPC updates with synchronous consumers", async () => {
    const defaults = getDefaultSettings();
    expect(await request("settings.get")).toEqual({ id: "settings-request", result: defaults });
    const updated = { ...defaults, appearance: { ...defaults.appearance, theme: "dark" } };
    expect(await request("settings.update", { appearance: { theme: "dark" } })).toEqual({ id: "settings-request", result: updated });
    expect(deps.settingsService.get()).toEqual(updated);
    expect(JSON.parse(NodeFS.readFileSync(NodePath.join(directory, "settings.json"), "utf8"))).toEqual(updated);
  });

  it("keeps invalid params in the generic router's INVALID_PARAMS channel", async () => {
    const response = await request("settings.update", { appearance: { theme: "invalid-theme" } });
    expect(response.error?.code).toBe("INVALID_PARAMS");
    expect(deps.settingsService.get().appearance.theme).toBe(getDefaultSettings().appearance.theme);
  });

  it("maps a typed provider-disable failure to the existing internal error and message", async () => {
    const enabled = Object.fromEntries(Object.keys(getDefaultSettings().provider.enabled).map((provider) => [provider, false]));
    expect(await request("settings.update", { provider: { enabled } })).toEqual({
      id: "settings-request",
      error: { code: "INTERNAL_ERROR", message: "At least one provider must remain enabled" },
    });
    expect(deps.settingsService.get().provider.enabled).toEqual(getDefaultSettings().provider.enabled);
  });

  it("keeps the message from an unexpected transport failure", async () => {
    vi.mocked(broadcast).mockImplementationOnce(() => { throw new Error("broadcast unavailable"); });
    expect(await request("settings.update", {})).toEqual({
      id: "settings-request",
      error: { code: "INTERNAL_ERROR", message: "broadcast unavailable" },
    });
  });

  it.each(["production", "development"])("rejects invalid get and update results in %s", async (mode) => {
    vi.stubEnv("NODE_ENV", mode);
    Reflect.set(deps.settingsService.get().appearance, "theme", "invalid-theme");
    expect((await request("settings.get")).error?.code).toBe("INTERNAL_ERROR");
    vi.mocked(broadcast).mockImplementationOnce((_channel, value) => {
      if (value !== null && typeof value === "object" && "appearance" in value) {
        const appearance = value.appearance;
        if (appearance !== null && typeof appearance === "object") Reflect.set(appearance, "theme", "invalid-theme");
      }
    });
    expect((await request("settings.update", { appearance: { theme: "dark" } })).error?.code).toBe("INTERNAL_ERROR");
  });

  it("keeps the watcher until runtime disposal and stops external change events afterwards", async () => {
    const themes: string[] = [];
    deps.settingsService.on("change", (settings) => themes.push(settings.appearance.theme));
    deps.settingsService.dispose();
    const defaults = getDefaultSettings();
    const path = NodePath.join(directory, "settings.json");
    NodeFS.writeFileSync(path, JSON.stringify({ ...defaults, appearance: { ...defaults.appearance, theme: "dark" } }));
    await vi.waitFor(() => expect(themes).toEqual(["dark"]));
    await runtime.dispose();
    NodeFS.writeFileSync(path, JSON.stringify({ ...defaults, appearance: { ...defaults.appearance, theme: "light" } }));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(themes).toEqual(["dark"]);
    expect(deps.settingsService.get().appearance.theme).toBe("dark");
  });
});
