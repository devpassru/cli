import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyClaudeDesktopConfig,
  getClaudeDesktop1pDir,
  getClaudeDesktop3pConfigPath,
  getClaudeDesktop3pDir,
  getClaudeDesktopMetaPath,
  getClaudeDesktopProfilePath,
  installMacOsLaunchers,
  RUNGATE_DESKTOP_PROFILES,
  readClaudeDesktopState,
  removeMacOsLaunchers,
  resetClaudeDesktopConfig,
  setClaudeDesktopMode,
} from "../src/claude-desktop.js";

describe("claude-desktop", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "devpass-claude-desktop-"));
    tempDirs.push(dir);
    return dir;
  }

  it("resolves 1P and 3P paths across darwin, win32, linux, and CLAUDE_DESKTOP_3P_DIR", () => {
    expect(getClaudeDesktop1pDir({ homeDir: "/Users/test", platform: "darwin", env: {} })).toBe(
      "/Users/test/Library/Application Support/Claude",
    );
    expect(getClaudeDesktop3pDir({ homeDir: "/Users/test", platform: "darwin", env: {} })).toBe(
      "/Users/test/Library/Application Support/Claude-3p",
    );

    expect(
      getClaudeDesktop1pDir({
        homeDir: "C:\\Users\\test",
        platform: "win32",
        env: { APPDATA: "C:\\Users\\test\\AppData\\Roaming" },
      }),
    ).toBe(join("C:\\Users\\test\\AppData\\Roaming", "Claude"));
    expect(
      getClaudeDesktop3pDir({
        homeDir: "C:\\Users\\test",
        platform: "win32",
        env: { LOCALAPPDATA: "C:\\Users\\test\\AppData\\Local" },
      }),
    ).toBe(join("C:\\Users\\test\\AppData\\Local", "Claude-3p"));

    expect(
      getClaudeDesktop3pDir({
        homeDir: "/home/test",
        platform: "linux",
        env: { XDG_CONFIG_HOME: "/home/test/.cfg" },
      }),
    ).toBe("/home/test/.cfg/Claude-3p");

    expect(
      getClaudeDesktop3pDir({
        homeDir: "/Users/test",
        platform: "darwin",
        env: { CLAUDE_DESKTOP_3P_DIR: "/tmp/custom-3p" },
      }),
    ).toBe("/tmp/custom-3p");
  });

  it("creates Default + RunGate profile with 36-char UUID, 0600 mode, and preserves existing keys", async () => {
    const homeDir = await makeTempDir();
    const desktop3pDir = join(homeDir, "Claude-3p");
    await mkdir(desktop3pDir, { recursive: true });
    await writeFile(
      join(desktop3pDir, "claude_desktop_config.json"),
      JSON.stringify({
        mcpServers: { devpass: { command: "npx", args: ["-y", "@devpass/mcp"] } },
      }),
      "utf8",
    );

    const applied = await applyClaudeDesktopConfig({
      homeDir,
      desktop3pDir,
      baseUrl: "https://app.rungate.ru/api/claude-code/proxy/",
      apiKey: "sk-rg-cc-secret-123456",
      mode: "subscription",
    });

    expect(applied.baseUrl).toBe("https://app.rungate.ru/api/claude-code/proxy");
    expect(applied.profileId).toMatch(/^[a-f0-9-]{36}$/);
    expect(applied.deploymentMode).toBe("3p");

    const desktopConfig = JSON.parse(
      await readFile(getClaudeDesktop3pConfigPath({ desktop3pDir }), "utf8"),
    ) as Record<string, unknown>;
    expect(desktopConfig.deploymentMode).toBe("3p");
    expect(desktopConfig.mcpServers).toEqual({
      devpass: { command: "npx", args: ["-y", "@devpass/mcp"] },
    });

    const meta = JSON.parse(await readFile(getClaudeDesktopMetaPath({ desktop3pDir }), "utf8")) as {
      appliedId: string;
      entries: Array<{ id: string; name: string }>;
    };
    expect(meta.appliedId).toBe(RUNGATE_DESKTOP_PROFILES.subscription.id);
    expect(meta.entries).toHaveLength(2);
    expect(meta.entries[0]?.name).toBe("Default");
    expect(meta.entries[0]?.id).toMatch(/^[a-f0-9-]{36}$/);
    expect(meta.entries[1]).toEqual({
      id: RUNGATE_DESKTOP_PROFILES.subscription.id,
      name: "RunGate Claude Code",
    });

    const profileJson = JSON.parse(await readFile(applied.profilePath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(profileJson).toEqual({
      inferenceProvider: "gateway",
      inferenceCredentialKind: "static",
      inferenceGatewayBaseUrl: "https://app.rungate.ru/api/claude-code/proxy",
      inferenceGatewayAuthScheme: "bearer",
      inferenceGatewayApiKey: "sk-rg-cc-secret-123456",
    });

    const profileStat = await stat(applied.profilePath);
    expect(profileStat.mode & 0o777).toBe(0o600);
  });

  it("switches 3P -> 1P -> 3P losslessly and reports not_configured when empty", async () => {
    const homeDir = await makeTempDir();
    const desktop3pDir = join(homeDir, "Claude-3p");

    const emptySwitch = await setClaudeDesktopMode("3p", { homeDir, desktop3pDir });
    expect(emptySwitch.ok).toBe(false);
    expect(emptySwitch.reason).toBe("not_configured");

    await applyClaudeDesktopConfig({
      homeDir,
      desktop3pDir,
      baseUrl: "https://app.rungate.ru/api/claude-code/proxy",
      apiKey: "sk-rg-cc-secret-123456",
      mode: "subscription",
    });

    const state3p = await readClaudeDesktopState({ homeDir, desktop3pDir, platform: "darwin" });
    expect(state3p.activeMode).toBe("3p");
    expect(state3p.rungateProfile?.name).toBe("RunGate Claude Code");
    expect(state3p.rungateProfile?.isApplied).toBe(true);

    const to1p = await setClaudeDesktopMode("1p", { homeDir, desktop3pDir });
    expect(to1p.ok).toBe(true);
    expect(to1p.changed).toBe(true);

    const state1p = await readClaudeDesktopState({ homeDir, desktop3pDir, platform: "darwin" });
    expect(state1p.activeMode).toBe("1p");
    expect(state1p.deploymentMode).toBe("1p");
    expect(state1p.rungateProfile?.baseUrl).toBe("https://app.rungate.ru/api/claude-code/proxy");

    const to3p = await setClaudeDesktopMode("3p", { homeDir, desktop3pDir });
    expect(to3p.ok).toBe(true);
    expect(to3p.profileName).toBe("RunGate Claude Code");

    const stateBack = await readClaudeDesktopState({ homeDir, desktop3pDir, platform: "darwin" });
    expect(stateBack.activeMode).toBe("3p");
  });

  it("resets RunGate Desktop profiles while respecting dryRun and preserving unrelated entries", async () => {
    const homeDir = await makeTempDir();
    const desktop3pDir = join(homeDir, "Claude-3p");

    await applyClaudeDesktopConfig({
      homeDir,
      desktop3pDir,
      baseUrl: "https://api.rungate.ru",
      apiKey: "sk-rg-live-abc",
      mode: "gateway",
    });

    const dryRes = await resetClaudeDesktopConfig({ homeDir, desktop3pDir, dryRun: true });
    expect(dryRes.changed).toBe(true);
    expect(dryRes.removedProfiles).toContain("RunGate AI Gateway");
    const stillThere = await readClaudeDesktopState({ homeDir, desktop3pDir, platform: "darwin" });
    expect(stillThere.activeMode).toBe("3p");

    const realRes = await resetClaudeDesktopConfig({ homeDir, desktop3pDir });
    expect(realRes.changed).toBe(true);
    expect(realRes.removedProfiles).toEqual(["RunGate AI Gateway"]);

    await expect(
      readFile(
        getClaudeDesktopProfilePath(RUNGATE_DESKTOP_PROFILES.gateway.id, { desktop3pDir }),
        "utf8",
      ),
    ).rejects.toThrow();

    const afterReset = await readClaudeDesktopState({ homeDir, desktop3pDir, platform: "darwin" });
    expect(afterReset.activeMode).toBe("1p");
    expect(afterReset.rungateProfile).toBeNull();
  });

  it("installs and removes macOS .app launchers in a target Applications folder", async () => {
    const homeDir = await makeTempDir();
    const appsDir = join(homeDir, "Applications");

    const installed = await installMacOsLaunchers({
      homeDir,
      platform: "darwin",
      applicationsDir: appsDir,
      iconSourcePath: join(homeDir, "nonexistent.icns"),
    });

    expect(installed.launcher1pPath).toBe(join(appsDir, "Claude (1P).app"));
    expect(installed.launcher3pPath).toBe(join(appsDir, "Claude (RunGate 3P).app"));

    const plist3p = await readFile(
      join(installed.launcher3pPath, "Contents", "Info.plist"),
      "utf8",
    );
    expect(plist3p).toContain("com.devpass.claude-launcher-3p");
    expect(plist3p).toContain("<key>LSUIElement</key>");

    const script3p = await readFile(
      join(installed.launcher3pPath, "Contents", "MacOS", "launcher"),
      "utf8",
    );
    expect(script3p).toContain("/usr/bin/osascript -l JavaScript");
    expect(script3p).toContain('open -a "Claude"');

    const scriptStat = await stat(join(installed.launcher3pPath, "Contents", "MacOS", "launcher"));
    expect(scriptStat.mode & 0o111).toBeGreaterThan(0);

    const removed = await removeMacOsLaunchers({
      homeDir,
      platform: "darwin",
      applicationsDir: appsDir,
    });
    expect(removed.removed).toHaveLength(2);
  });
});
