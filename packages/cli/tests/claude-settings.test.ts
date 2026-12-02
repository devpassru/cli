import { afterEach, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyClaudeCodeConfig,
  getClaudeSettingsPath,
  getClaudeStatePath,
  getClaudeStatusLinePath,
  readClaudeCodeConfig,
  resetClaudeCodeConfig,
} from "../src/claude-settings.js";

describe("claude-settings", () => {
  const tempDirs: string[] = [];
  const prevClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;

  afterEach(async () => {
    if (prevClaudeConfigDir === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR;
    } else {
      process.env.CLAUDE_CONFIG_DIR = prevClaudeConfigDir;
    }
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempHome(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "devpass-claude-settings-"));
    tempDirs.push(dir);
    return dir;
  }

  it("creates ~/.claude/settings.json (0600) and ~/.claude.json on fresh home", async () => {
    const homeDir = await makeTempHome();
    const res = await applyClaudeCodeConfig({
      homeDir,
      baseUrl: "https://app.rungate.ru/api/claude-code/proxy/",
      authToken: "sk-rg-cc-secret123456",
    });

    expect(res.baseUrl).toBe("https://app.rungate.ru/api/claude-code/proxy");
    expect(res.updatedOnboarding).toBe(true);
    expect(res.removedApiKey).toBe(false);
    expect(res.settingsPath).toBe(join(homeDir, ".claude", "settings.json"));
    expect(res.statePath).toBe(join(homeDir, ".claude.json"));

    expect(res.updatedStatusLine).toBe(true);
    expect(res.statusLinePath).toBe(getClaudeStatusLinePath({ homeDir }));

    const settingsRaw = await readFile(res.settingsPath, "utf8");
    expect(JSON.parse(settingsRaw)).toEqual({
      env: {
        ANTHROPIC_BASE_URL: "https://app.rungate.ru/api/claude-code/proxy",
        ANTHROPIC_AUTH_TOKEN: "sk-rg-cc-secret123456",
        ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku-5-5",
      },
      statusLine: {
        type: "command",
        command: `node "${getClaudeStatusLinePath({ homeDir })}"`,
        refreshInterval: 30,
      },
    });

    const fileStat = await stat(res.settingsPath);
    expect(fileStat.mode & 0o777).toBe(0o600);

    const stateRaw = await readFile(res.statePath, "utf8");
    expect(JSON.parse(stateRaw)).toEqual({
      hasCompletedOnboarding: true,
    });
  });

  it("merges into existing settings.json and .claude.json without losing unrelated keys and removes ANTHROPIC_API_KEY", async () => {
    const homeDir = await makeTempHome();
    const claudeDir = join(homeDir, ".claude");
    await mkdir(claudeDir, { recursive: true });

    await writeFile(
      join(claudeDir, "settings.json"),
      JSON.stringify(
        {
          model: "opus",
          permissions: { allow: ["Bash(git status)"] },
          env: {
            ANTHROPIC_API_KEY: "sk-ant-old",
            CUSTOM_VAR: "keep-me",
          },
        },
        null,
        2,
      ),
    );
    await writeFile(
      join(homeDir, ".claude.json"),
      JSON.stringify({ numStartups: 5, theme: "dark" }, null, 2),
    );

    const res = await applyClaudeCodeConfig({
      homeDir,
      baseUrl: "https://api.rungate.ru",
      authToken: "sk-rg-live-newkey1234",
    });

    expect(res.removedApiKey).toBe(true);
    expect(res.updatedOnboarding).toBe(true);

    const settings = JSON.parse(await readFile(res.settingsPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(settings.model).toBe("opus");
    expect(settings.permissions).toEqual({ allow: ["Bash(git status)"] });
    expect(settings.env).toEqual({
      CUSTOM_VAR: "keep-me",
      ANTHROPIC_BASE_URL: "https://api.rungate.ru",
      ANTHROPIC_AUTH_TOKEN: "sk-rg-live-newkey1234",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku-5-5",
    });

    const state = JSON.parse(await readFile(res.statePath, "utf8")) as Record<string, unknown>;
    expect(state).toEqual({
      numStartups: 5,
      theme: "dark",
      hasCompletedOnboarding: true,
    });
  });

  it("respects skipOnboarding and dryRun flags", async () => {
    const homeDir = await makeTempHome();
    const res = await applyClaudeCodeConfig({
      homeDir,
      baseUrl: "https://app.rungate.ru/api/claude-code/proxy",
      authToken: "sk-rg-cc-dry",
      skipOnboarding: true,
      dryRun: true,
    });

    expect(res.updatedOnboarding).toBe(false);
    const local = await readClaudeCodeConfig({ homeDir });
    expect(local.exists).toBe(false);

    await expect(readFile(getClaudeStatePath({ homeDir }), "utf8")).rejects.toThrow();
  });

  it("throws on malformed JSON in settings.json without overwriting", async () => {
    const homeDir = await makeTempHome();
    const settingsPath = getClaudeSettingsPath({ homeDir });
    await mkdir(join(homeDir, ".claude"), { recursive: true });
    await writeFile(settingsPath, "{ invalid json", "utf8");

    await expect(
      applyClaudeCodeConfig({
        homeDir,
        baseUrl: "https://app.rungate.ru/api/claude-code/proxy",
        authToken: "sk-rg-cc-123",
      }),
    ).rejects.toThrow(/некорректный JSON/);

    expect(await readFile(settingsPath, "utf8")).toBe("{ invalid json");
  });

  it("resetClaudeCodeConfig removes RunGate env keys and cleans empty env object", async () => {
    const homeDir = await makeTempHome();
    await applyClaudeCodeConfig({
      homeDir,
      baseUrl: "https://app.rungate.ru/api/claude-code/proxy",
      authToken: "sk-rg-cc-1234567890",
    });

    const reset1 = await resetClaudeCodeConfig({ homeDir });
    expect(reset1.changed).toBe(true);
    expect(reset1.removedKeys).toEqual([
      "ANTHROPIC_BASE_URL",
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      "statusLine",
    ]);
    await expect(readFile(getClaudeStatusLinePath({ homeDir }), "utf8")).rejects.toThrow();

    const after1 = JSON.parse(await readFile(reset1.settingsPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(after1).toEqual({});

    // Preserves unrelated env vars when present
    await writeFile(
      reset1.settingsPath,
      JSON.stringify({
        model: "sonnet",
        env: {
          ANTHROPIC_BASE_URL: "https://api.rungate.ru",
          ANTHROPIC_AUTH_TOKEN: "sk-rg-live-123",
          FOO: "bar",
        },
      }),
    );

    const reset2 = await resetClaudeCodeConfig({ homeDir });
    expect(reset2.changed).toBe(true);
    const after2 = JSON.parse(await readFile(reset2.settingsPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(after2).toEqual({
      model: "sonnet",
      env: { FOO: "bar" },
    });
  });

  it("respects CLAUDE_CONFIG_DIR override", async () => {
    const customDir = await makeTempHome();
    process.env.CLAUDE_CONFIG_DIR = customDir;

    const res = await applyClaudeCodeConfig({
      baseUrl: "https://app.rungate.ru/api/claude-code/proxy",
      authToken: "sk-rg-cc-customdir",
    });

    expect(res.settingsPath).toBe(join(customDir, "settings.json"));
    expect(res.statePath).toBe(join(customDir, ".claude.json"));
    const local = await readClaudeCodeConfig();
    expect(local.baseUrl).toBe("https://app.rungate.ru/api/claude-code/proxy");
    expect(local.authToken).toBe("sk-rg-cc-customdir");
  });

  it("preserves custom user statusLine and skips installation when skipStatusLine is true", async () => {
    const homeDir = await makeTempHome();
    const claudeDir = join(homeDir, ".claude");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "settings.json"),
      JSON.stringify({
        statusLine: { type: "command", command: "echo custom" },
      }),
    );

    const res = await applyClaudeCodeConfig({
      homeDir,
      baseUrl: "https://app.rungate.ru/api/claude-code/proxy",
      authToken: "sk-rg-cc-keep-custom",
    });
    expect(res.updatedStatusLine).toBe(false);

    const settings = JSON.parse(await readFile(res.settingsPath, "utf8")) as {
      statusLine: { command: string };
    };
    expect(settings.statusLine.command).toBe("echo custom");

    const homeDir2 = await makeTempHome();
    const resSkip = await applyClaudeCodeConfig({
      homeDir: homeDir2,
      baseUrl: "https://app.rungate.ru/api/claude-code/proxy",
      authToken: "sk-rg-cc-skip",
      skipStatusLine: true,
    });
    expect(resSkip.updatedStatusLine).toBe(false);
    const settings2 = JSON.parse(await readFile(resSkip.settingsPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(settings2.statusLine).toBeUndefined();
  });

  it("executes generated rungate-statusline.mjs against /v1/usage and formats 5h/7d output", async () => {
    const homeDir = await makeTempHome();
    const reset5hIso = new Date(Date.now() + 90 * 60 * 1000).toISOString();
    const server = createServer((req, res) => {
      if (
        req.url === "/api/claude-code/proxy/v1/usage" &&
        req.headers.authorization === "Bearer sk-rg-cc-status-test"
      ) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            plan: { id: "pro", name: "Max" },
            billingMode: "window",
            exceeded: false,
            windows: {
              window5h: { percent: 42.3, resetAt: reset5hIso },
              window7d: { percent: 18.7, resetAt: reset5hIso },
            },
            bonusCredits: { remainingRub: 1000 },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    try {
      const port = (server.address() as AddressInfo).port;
      const proxyUrl = `http://127.0.0.1:${port}/api/claude-code/proxy`;
      const res = await applyClaudeCodeConfig({
        homeDir,
        baseUrl: proxyUrl,
        authToken: "sk-rg-cc-status-test",
      });
      expect(res.statusLinePath).toBeTruthy();

      const nodeBin = Bun.which("node") || "node";
      const stdout = await new Promise<string>((resolveOut, rejectOut) => {
        const child = spawn(nodeBin, [res.statusLinePath as string], {
          env: { ...process.env, HOME: homeDir },
        });
        let out = "";
        let err = "";
        child.stdout.on("data", (d) => {
          out += d.toString();
        });
        child.stderr.on("data", (d) => {
          err += d.toString();
        });
        child.on("close", (code) => {
          if (code === 0) resolveOut(out);
          else rejectOut(new Error(`exit ${code}: ${err}`));
        });
        child.stdin.write(
          JSON.stringify({
            model: { display_name: "Sonnet 5.5" },
            context_window: { used_percentage: 34 },
          }),
        );
        child.stdin.end();
      });

      const plain = Bun.stripANSI(stdout);
      expect(plain).toContain("Sonnet 5.5");
      expect(plain).toContain("ctx 34%");
      expect(plain).toContain("RunGate Max");
      expect(plain).toContain("5ч: 42%");
      expect(plain).toContain("7д: 19%");
    } finally {
      server.close();
    }
  });
});
