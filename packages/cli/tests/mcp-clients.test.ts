import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyMcpClientConfig,
  detectMcpClients,
  parseClientList,
  removeMcpClientConfig,
  resolveMcpClientTarget,
} from "../src/mcp-clients.js";

describe("mcp-clients", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "devpass-mcp-test-"));
    tempDirs.push(dir);
    return dir;
  }

  it("parses client lists and aliases while rejecting unknown clients", () => {
    expect(parseClientList("cursor, claude-code, roo-code, cursor")).toEqual([
      "cursor",
      "claude",
      "roo",
    ]);
    expect(() => parseClientList("unknown-ide")).toThrow("Неизвестный клиент");
    expect(() => parseClientList(" , ")).toThrow("Укажите хотя бы один клиент");
  });

  it("resolves paths across platforms, scopes, and CLAUDE_CONFIG_DIR", () => {
    const homeDir = "/tmp/home-u";
    const cwd = "/tmp/proj";

    expect(
      resolveMcpClientTarget("claude", {
        homeDir,
        cwd,
        claudeConfigDir: "/tmp/custom-claude",
        scope: "user",
      }).configPath,
    ).toBe("/tmp/custom-claude/.claude.json");

    expect(resolveMcpClientTarget("claude", { homeDir, cwd, scope: "project" }).configPath).toBe(
      "/tmp/proj/.mcp.json",
    );

    expect(resolveMcpClientTarget("cursor", { homeDir, cwd, scope: "user" }).configPath).toBe(
      "/tmp/home-u/.cursor/mcp.json",
    );

    expect(resolveMcpClientTarget("cursor", { homeDir, cwd, scope: "project" }).configPath).toBe(
      "/tmp/proj/.cursor/mcp.json",
    );

    expect(resolveMcpClientTarget("windsurf", { homeDir, cwd, scope: "project" })).toMatchObject({
      scope: "user",
      configPath: "/tmp/home-u/.codeium/windsurf/mcp_config.json",
      supportsProjectScope: false,
    });

    expect(resolveMcpClientTarget("cline", { homeDir, platform: "darwin" }).configPath).toBe(
      "/tmp/home-u/Library/Application Support/Code/User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json",
    );

    expect(resolveMcpClientTarget("roo", { homeDir, platform: "linux" }).configPath).toBe(
      "/tmp/home-u/.config/Code/User/globalStorage/rooveterinaryinc.roo-cline/settings/mcp_settings.json",
    );

    expect(
      resolveMcpClientTarget("cline", {
        homeDir,
        platform: "win32",
        appDataDir: "C:\\Users\\dev\\AppData\\Roaming",
      }).configPath,
    ).toContain("saoudrizwan.claude-dev");
  });

  it("preserves existing keys and other MCP servers on apply and remove", async () => {
    const root = await makeTempDir();
    const homeDir = join(root, "home");
    const cwd = join(root, "proj");
    const cursorConfigPath = join(homeDir, ".cursor", "mcp.json");
    await mkdir(join(homeDir, ".cursor"), { recursive: true });
    await writeFile(
      cursorConfigPath,
      JSON.stringify(
        {
          theme: "dark",
          mcpServers: {
            postgres: { command: "npx", args: ["-y", "pg-mcp"] },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const dry = await applyMcpClientConfig("cursor", {
      homeDir,
      cwd,
      token: "dp_live_dry_1234567890",
      dryRun: true,
    });
    expect(dry.dryRun).toBe(true);
    const beforeRealWrite = JSON.parse(await readFile(cursorConfigPath, "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(beforeRealWrite.mcpServers.devpass).toBeUndefined();

    const applied = await applyMcpClientConfig("cursor", {
      homeDir,
      cwd,
      token: "dp_live_real_1234567890",
    });
    expect(applied.existed).toBe(true);
    expect(applied.updatedExisting).toBe(false);

    const afterApply = JSON.parse(await readFile(cursorConfigPath, "utf8")) as {
      theme: string;
      mcpServers: Record<string, { command: string; args: string[]; env?: Record<string, string> }>;
    };
    expect(afterApply.theme).toBe("dark");
    expect(afterApply.mcpServers.postgres).toEqual({ command: "npx", args: ["-y", "pg-mcp"] });
    expect(afterApply.mcpServers.devpass).toEqual({
      command: "npx",
      args: ["-y", "@devpass/mcp"],
      env: { DEVPASS_TOKEN: "dp_live_real_1234567890" },
    });

    const updated = await applyMcpClientConfig("cursor", {
      homeDir,
      cwd,
      token: "dp_live_next_0987654321",
    });
    expect(updated.updatedExisting).toBe(true);

    const inspections = await detectMcpClients({ homeDir, cwd, clients: ["cursor", "windsurf"] });
    const cursorInfo = inspections.find((i) => i.id === "cursor");
    const windsurfInfo = inspections.find((i) => i.id === "windsurf");
    expect(cursorInfo?.detected).toBe(true);
    expect(cursorInfo?.configured).toBe(true);
    expect(cursorInfo?.maskedToken).toBe("dp_live_ne...4321");
    expect(windsurfInfo?.detected).toBe(false);
    expect(windsurfInfo?.configured).toBe(false);

    const removed = await removeMcpClientConfig("cursor", { homeDir, cwd });
    expect(removed.removed).toBe(true);
    const afterRemove = JSON.parse(await readFile(cursorConfigPath, "utf8")) as {
      theme: string;
      mcpServers: Record<string, unknown>;
    };
    expect(afterRemove.theme).toBe("dark");
    expect(afterRemove.mcpServers.postgres).toBeDefined();
    expect(afterRemove.mcpServers.devpass).toBeUndefined();

    const missingRemove = await removeMcpClientConfig("windsurf", { homeDir, cwd });
    expect(missingRemove.removed).toBe(false);
  });
});
