import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TerminalPlatform, TerminalProfileReference } from "@mcode/contracts/models/terminal";
import type { TerminalProfileRecovery } from "@mcode/contracts/models/terminal-settings";
import type { SettingsService } from "../../../settings/settings-service.js";
import type { WorkspaceTerminalPreferencesService } from "../../preferences/workspace-terminal-preferences-service.js";
import {
  TerminalProfileInUseError,
  TerminalProfileNotFoundError,
  TerminalProfileService,
  TerminalProfileUnavailableError,
  createTerminalProfileServiceOptions,
} from "../terminal-profile-service.js";

it("resolves built-in Windows PowerShell without searching PATH", async () => {
  const systemRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-terminal-root-"));
  const systemShell = NodePath.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  NodeFS.mkdirSync(NodePath.dirname(systemShell), { recursive: true });
  NodeFS.writeFileSync(systemShell, "");
  vi.stubEnv("SystemRoot", systemRoot);
  try {
    const options = createTerminalProfileServiceOptions("win32");
    await expect(options.resolveExecutable("powershell.exe")).resolves.toBe(systemShell);
  } finally {
    vi.unstubAllEnvs();
    NodeFS.rmSync(systemRoot, { recursive: true, force: true });
  }
});

it("waits for the executable file check before resolving a profile", async () => {
  const root = await NodeFS.promises.mkdtemp(NodePath.resolve("../../.dev/terminal-profile-"));
  const executable = NodePath.join(root, "shell.exe");
  await NodeFS.promises.writeFile(executable, "");
  const stat = NodeFS.promises.stat;
  const release = Promise.withResolvers<void>();
  const probe = vi.spyOn(NodeFS.promises, "stat").mockImplementation(async (...args) => {
    await release.promise;
    return stat(...args);
  });
  try {
    let settled = false;
    const resolution = createTerminalProfileServiceOptions(process.platform).resolveExecutable(executable);
    const result = resolution.then((value) => {
      settled = true;
      return value;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    release.resolve();
    await expect(result).resolves.toBe(executable);
  } finally {
    release.resolve();
    probe.mockRestore();
    await NodeFS.promises.rm(root, { recursive: true, force: true });
  }
});

it("keeps certified order, system PowerShell precedence, and missing results with real files", async () => {
  const root = await NodeFS.promises.mkdtemp(NodePath.resolve("../../.dev/terminal-profile-"));
  const systemShell = NodePath.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const pathDirectory = NodePath.join(root, "path");
  const pathShell = NodePath.join(pathDirectory, "powershell.exe");
  const pwsh = NodePath.join(pathDirectory, "pwsh.exe");
  await NodeFS.promises.mkdir(NodePath.dirname(systemShell), { recursive: true });
  await NodeFS.promises.mkdir(pathDirectory);
  await NodeFS.promises.mkdir(NodePath.join(pathDirectory, "cmd.exe"));
  for (const executable of [systemShell, pathShell, pwsh]) {
    await NodeFS.promises.writeFile(executable, "", { mode: 0o755 });
  }
  vi.stubEnv("SystemRoot", root);
  vi.stubEnv("PATH", pathDirectory);
  vi.stubEnv("PATHEXT", ".EXE");
  const options = createTerminalProfileServiceOptions("win32");
  const service = new TerminalProfileService(
    settingsStub() as unknown as SettingsService,
    workspacePreferencesStub() as unknown as WorkspaceTerminalPreferencesService,
    options,
  );
  try {
    expect((await service.list()).certified.map(({ id, executable }) => ({ id, executable }))).toEqual([
      { id: "certified:windows-powershell-5.1", executable: systemShell },
      { id: "certified:windows-powershell-7", executable: pwsh },
    ]);
    await expect(service.resolve({})).resolves.toMatchObject({
      id: "certified:windows-powershell-5.1", executable: systemShell,
    });
    await NodeFS.promises.unlink(systemShell);
    await expect(options.resolveExecutable("powershell.exe")).resolves.toBe(pathShell);
    await expect(options.resolveExecutable(root)).resolves.toBeNull();
    await expect(options.resolveExecutable(NodePath.join(root, "missing.exe"))).resolves.toBeNull();
    await expect(options.resolveExecutable(NodePath.join(pwsh, "child"))).resolves.toBeNull();
    await NodeFS.promises.unlink(pwsh);
    await expect(service.resolve({ requestedProfileId: "certified:windows-powershell-7" }))
      .rejects.toMatchObject({ code: "PROFILE_UNAVAILABLE" });
    await NodeFS.promises.unlink(pathShell);
    expect((await service.list()).certified).toEqual([]);
    await expect(service.resolve({})).rejects.toMatchObject({ code: "PROFILE_UNAVAILABLE" });
  } finally {
    vi.unstubAllEnvs();
    await NodeFS.promises.rm(root, { recursive: true, force: true });
  }
});

describe("TerminalProfileService", () => {
  let settings: ReturnType<typeof settingsStub>;
  let workspacePreferences: ReturnType<typeof workspacePreferencesStub>;
  let available: Set<string>;
  let service: TerminalProfileService;

  beforeEach(() => {
    settings = settingsStub();
    workspacePreferences = workspacePreferencesStub();
    available = new Set(["powershell.exe", "pwsh.exe", "tool"]);
    service = new TerminalProfileService(
      settings as unknown as SettingsService,
      workspacePreferences as unknown as WorkspaceTerminalPreferencesService,
      {
        platform: "windows",
        resolveExecutable: vi.fn(async (executable) =>
          available.has(executable) ? `C:/resolved/${executable}` : null),
        createId: () => "11111111-1111-4111-8111-111111111111",
      },
    );
  });

  it("discovers certified shells and resolves the explicit selection order", async () => {
    const profiles = await service.list();
    expect(profiles.certified.map((profile) => profile.id)).toEqual([
      "certified:windows-powershell-5.1",
      "certified:windows-powershell-7",
    ]);

    workspacePreferences.get.mockReturnValue({
      workspaceId: "22222222-2222-4222-8222-222222222222",
      defaultProfileId: "certified:windows-powershell-7",
      updatedAt: "2026-08-11T00:00:00.000Z",
    });
    expect((await service.resolve({
      workspaceId: "22222222-2222-4222-8222-222222222222",
    })).id).toBe("certified:windows-powershell-7");
    expect((await service.resolve({
      workspaceId: "22222222-2222-4222-8222-222222222222",
      requestedProfileId: "certified:windows-powershell-5.1",
    })).id).toBe("certified:windows-powershell-5.1");
  });

  it("includes migration recovery details in profile listings", async () => {
    const recovery = {
      status: "blocked" as const,
      reason: "missing-profile-reference" as const,
      blockedProfiles: [],
      unavailableProfileId: "custom:33333333-3333-4333-8333-333333333333" as const,
    };
    settings.getTerminalRecoveryState.mockReturnValue(recovery);

    expect((await service.list()).recovery).toEqual(recovery);
  });

  it.each([
    ["macos", ["/bin/zsh", "/bin/bash"], ["certified:macos-zsh", "certified:macos-bash"]],
    ["linux", ["/bin/bash", "/bin/zsh"], ["certified:linux-bash", "certified:linux-zsh"]],
  ] as const)("discovers certified %s shells in Automatic order", async (platform, executables, expected) => {
    const installed = new Set<string>(executables);
    const platformService = new TerminalProfileService(
      settings as unknown as SettingsService,
      workspacePreferences as unknown as WorkspaceTerminalPreferencesService,
      {
        platform,
        resolveExecutable: vi.fn(async (executable) =>
          installed.has(executable) ? executable : null),
        createId: () => "11111111-1111-4111-8111-111111111111",
      },
    );

    expect((await platformService.list()).certified.map((profile) => profile.id)).toEqual(expected);
  });

  it("creates server IDs and returns immutable resolved snapshots", async () => {
    const created = await service.create({ name: " Tool ", executable: "tool", arguments: ["--one"] });
    const resolved = await service.resolve({ requestedProfileId: created.id });

    await service.update({
      profileId: created.id,
      name: "Tool 2",
      executable: "tool",
      arguments: ["--two"],
    });

    expect(created).toEqual({
      id: "custom:11111111-1111-4111-8111-111111111111",
      name: "Tool",
      executable: "tool",
      arguments: ["--one"],
    });
    expect(resolved.arguments).toEqual(["--one"]);
    expect(Object.isFrozen(resolved)).toBe(true);
    expect(Object.isFrozen(resolved.arguments)).toBe(true);
  });

  it("captures the requested profile separately from the resolved snapshot", async () => {
    const automatic = await service.resolveLaunchProfile({});
    const selected = await service.resolveLaunchProfile({
      requestedProfileId: "certified:windows-powershell-5.1",
    });

    expect(automatic.requestedProfileId).toBe("automatic");
    expect(automatic.resolvedProfile.id).toBe("certified:windows-powershell-5.1");
    expect(selected.requestedProfileId).toBe("certified:windows-powershell-5.1");
    expect(Object.isFrozen(selected)).toBe(true);
  });

  it("shares one priority probe across concurrent Automatic terminal launches", async () => {
    let releaseProbes!: () => void;
    const probesReleased = new Promise<void>((resolve) => { releaseProbes = resolve; });
    const resolveExecutable = vi.fn(async (executable: string) => {
      await probesReleased;
      return available.has(executable) ? `C:/resolved/${executable}` : null;
    });
    service = new TerminalProfileService(
      settings as unknown as SettingsService,
      workspacePreferences as unknown as WorkspaceTerminalPreferencesService,
      { platform: "windows", resolveExecutable, createId: () => "11111111-1111-4111-8111-111111111111" },
    );

    const launches = Array.from({ length: 7 }, () => service.resolveLaunchProfile({}));
    await Promise.resolve();

    expect(resolveExecutable).toHaveBeenCalledTimes(1);
    releaseProbes();
    expect((await Promise.all(launches)).map((launch) => launch.resolvedProfile.id)).toEqual(
      Array.from({ length: 7 }, () => "certified:windows-powershell-5.1"),
    );
  });

  it("stops Automatic discovery after the first available certified profile", async () => {
    const resolveExecutable = vi.fn(async (executable: string) =>
      executable === "powershell.exe" ? "C:/resolved/powershell.exe" : null);
    service = new TerminalProfileService(
      settings as unknown as SettingsService,
      workspacePreferences as unknown as WorkspaceTerminalPreferencesService,
      { platform: "windows", resolveExecutable, createId: () => "11111111-1111-4111-8111-111111111111" },
    );

    await expect(service.resolveLaunchProfile({})).resolves.toMatchObject({
      resolvedProfile: { id: "certified:windows-powershell-5.1" },
    });
    expect(resolveExecutable).toHaveBeenCalledWith("powershell.exe");
    expect(resolveExecutable).toHaveBeenCalledOnce();
  });

  it("falls back to the next certified profile when the first is unavailable", async () => {
    const resolveExecutable = vi.fn(async (executable: string) =>
      available.has(executable) ? `C:/resolved/${executable}` : null);
    service = new TerminalProfileService(
      settings as unknown as SettingsService,
      workspacePreferences as unknown as WorkspaceTerminalPreferencesService,
      { platform: "windows", resolveExecutable, createId: () => "11111111-1111-4111-8111-111111111111" },
    );
    available.delete("powershell.exe");

    await expect(service.resolveLaunchProfile({})).resolves.toMatchObject({
      resolvedProfile: { id: "certified:windows-powershell-7" },
    });
    expect(resolveExecutable).toHaveBeenNthCalledWith(1, "powershell.exe");
    expect(resolveExecutable).toHaveBeenNthCalledWith(2, "pwsh.exe");
    expect(resolveExecutable).toHaveBeenCalledTimes(2);
  });

  it("rechecks a missing certified executable after the shared discovery settles", async () => {
    const resolveExecutable = vi.fn(async (executable: string) =>
      available.has(executable) ? `C:/resolved/${executable}` : null);
    service = new TerminalProfileService(
      settings as unknown as SettingsService,
      workspacePreferences as unknown as WorkspaceTerminalPreferencesService,
      { platform: "windows", resolveExecutable, createId: () => "11111111-1111-4111-8111-111111111111" },
    );
    available.delete("pwsh.exe");

    expect((await service.list()).certified.map((profile) => profile.id)).toEqual([
      "certified:windows-powershell-5.1",
    ]);

    available.add("pwsh.exe");
    expect((await service.list()).certified.map((profile) => profile.id)).toEqual([
      "certified:windows-powershell-5.1",
      "certified:windows-powershell-7",
    ]);
    expect(resolveExecutable).toHaveBeenCalledTimes(10);
  });

  it("clears a failed Automatic discovery so a later launch retries it", async () => {
    let failProbe = true;
    const resolveExecutable = vi.fn(async (executable: string) => {
      if (failProbe) throw new Error("probe failed");
      return available.has(executable) ? `C:/resolved/${executable}` : null;
    });
    service = new TerminalProfileService(
      settings as unknown as SettingsService,
      workspacePreferences as unknown as WorkspaceTerminalPreferencesService,
      { platform: "windows", resolveExecutable, createId: () => "11111111-1111-4111-8111-111111111111" },
    );

    await expect(Promise.all(Array.from({ length: 7 }, () => service.resolveLaunchProfile({})))).rejects.toThrow("probe failed");
    expect(resolveExecutable).toHaveBeenCalledTimes(1);

    failProbe = false;
    await expect(service.resolveLaunchProfile({})).resolves.toMatchObject({
      resolvedProfile: { id: "certified:windows-powershell-5.1" },
    });
    expect(resolveExecutable).toHaveBeenCalledTimes(2);
  });

  it("never substitutes an unavailable or missing explicit profile", async () => {
    available.delete("pwsh.exe");
    await expect(service.resolve({
      requestedProfileId: "certified:windows-powershell-7",
    })).rejects.toBeInstanceOf(TerminalProfileUnavailableError);
    await expect(service.resolve({
      requestedProfileId: "custom:33333333-3333-4333-8333-333333333333",
    })).rejects.toBeInstanceOf(TerminalProfileNotFoundError);
  });

  it("validates workspace overrides before persistence and resets to inheritance", async () => {
    await service.setWorkspaceDefault(
      "22222222-2222-4222-8222-222222222222",
      "certified:windows-powershell-7",
    );
    expect(workspacePreferences.update).toHaveBeenCalledWith(
      "22222222-2222-4222-8222-222222222222",
      "certified:windows-powershell-7",
    );

    available.delete("pwsh.exe");
    await expect(service.setWorkspaceDefault(
      "22222222-2222-4222-8222-222222222222",
      "certified:windows-powershell-7",
    )).rejects.toBeInstanceOf(TerminalProfileUnavailableError);
    expect(workspacePreferences.update).toHaveBeenCalledTimes(1);

    service.resetWorkspaceDefault("22222222-2222-4222-8222-222222222222");
    expect(workspacePreferences.reset).toHaveBeenCalledOnce();
  });

  it("blocks deletion and reports every global and workspace reference", async () => {
    const created = await service.create({ name: "Tool", executable: "tool", arguments: [] });
    settings.value.terminal.defaultProfileId = created.id;
    workspacePreferences.listReferences.mockReturnValue([
      "22222222-2222-4222-8222-222222222222",
      "33333333-3333-4333-8333-333333333333",
    ]);

    await expect(service.delete(created.id)).rejects.toMatchObject({
      references: {
        globalDefault: true,
        workspaceIds: [
          "22222222-2222-4222-8222-222222222222",
          "33333333-3333-4333-8333-333333333333",
        ],
      },
    } satisfies Partial<TerminalProfileInUseError>);
  });
});

function settingsStub() {
  const value = {
    terminal: {
      defaultProfileId: "automatic" as TerminalProfileReference,
      profiles: [] as Array<{ id: `custom:${string}`; name: string; executable: string; arguments: string[] }>,
    },
  };
  return {
    value,
    get: vi.fn(() => value),
    updateTerminalSettings: vi.fn(async (change: (current: typeof value.terminal) => typeof value.terminal) => {
      value.terminal = change(value.terminal);
      return value.terminal;
    }),
    getTerminalRecoveryState: vi.fn<() => TerminalProfileRecovery | null>(() => null),
  };
}

function workspacePreferencesStub() {
  return {
    get: vi.fn((): {
      workspaceId: string;
      defaultProfileId: TerminalProfileReference;
      updatedAt: string;
    } | null => null),
    update: vi.fn(),
    reset: vi.fn(() => true),
    listReferences: vi.fn((): string[] => []),
  };
}

void ("windows" satisfies TerminalPlatform);
