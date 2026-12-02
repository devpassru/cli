import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const DIST_BIN = resolve(import.meta.dir, "../dist/index.js");
const NODE_BIN = Bun.which("node") || "node";

interface MockState {
  subscriptionActive: boolean;
  expired: boolean;
  apiKey: string | null;
  regeneratedKey: string;
  balanceRub: number;
  createdGatewayNames: string[];
}

interface CliRunResult {
  status: number;
  stdout: string;
  stderr: string;
}

describe("@devpass/cli commands", () => {
  const tempDirs: string[] = [];
  let server: Server;
  let apiUrl = "";
  let state: MockState;

  beforeEach(async () => {
    state = {
      subscriptionActive: true,
      expired: false,
      apiKey: "sk-rg-cc-initial-key-123456",
      regeneratedKey: "sk-rg-cc-rotated-key-654321",
      balanceRub: 450,
      createdGatewayNames: [],
    };

    server = createServer(async (req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const auth = req.headers.authorization;
      if (auth !== "Bearer dp_live_test_token") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }

      if (url.pathname === "/api/me" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            user: { id: "usr_1", email: "dev@rungate.ru", role: "user" },
            entitlements: { tier: "pro" },
          }),
        );
        return;
      }

      if (url.pathname === "/api/claude-code/status" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            plans: [
              {
                id: "start",
                devpassPlanCode: "rungate_cc_start",
                name: "Pro",
                subtitle: "Базовый 1× лимит",
                priceMonthlyRub: 1990,
                window5hWeightedLimit: 500000,
                window7dWeightedLimit: 4000000,
                approxMonthlyRawTokens: "~80–120M",
                allowedFamilies: ["haiku", "sonnet", "opus"],
                checkoutUrl: "https://id.devpass.ru/?plan=rungate_cc_start",
              },
            ],
            subscription: state.subscriptionActive
              ? {
                  planId: "pro",
                  planName: "Max",
                  subtitle: "5× лимит",
                  priceMonthlyRub: 9990,
                  status: "active",
                  active: true,
                  expired: false,
                  startedAt: "2026-11-01T00:00:00.000Z",
                  expiresAt: "2026-12-01T00:00:00.000Z",
                  lastUsedAt: null,
                  allowedFamilies: ["haiku", "sonnet", "opus"],
                }
              : state.expired
                ? {
                    planId: "start",
                    planName: "Pro",
                    subtitle: "Базовый",
                    priceMonthlyRub: 1990,
                    status: "expired",
                    active: false,
                    expired: true,
                    startedAt: "2026-10-01T00:00:00.000Z",
                    expiresAt: "2026-11-01T00:00:00.000Z",
                    lastUsedAt: null,
                    allowedFamilies: ["haiku", "sonnet", "opus"],
                  }
                : null,
            windows: state.subscriptionActive
              ? {
                  window5h: {
                    active: true,
                    usedWeighted: 120000,
                    limitWeighted: 2500000,
                    remainingWeighted: 2380000,
                    rawTokens: 900000,
                    percent: 4.8,
                    exceeded: false,
                    startedAt: "2026-11-29T12:00:00.000Z",
                    resetAt: "2026-11-29T17:00:00.000Z",
                  },
                  window7d: {
                    active: true,
                    usedWeighted: 1500000,
                    limitWeighted: 20000000,
                    remainingWeighted: 18500000,
                    rawTokens: 12000000,
                    percent: 7.5,
                    exceeded: false,
                    startedAt: "2026-11-25T00:00:00.000Z",
                    resetAt: "2026-12-02T00:00:00.000Z",
                  },
                }
              : null,
            stats: {
              monthly: {
                requests: 42,
                rawTokens: 12000000,
                weightedTokens: 1500000,
                cacheReadTokens: 10000000,
                cacheHitRatioPercent: 83.3,
              },
            },
            apiKey: state.subscriptionActive ? state.apiKey : null,
            maskedKey: state.subscriptionActive ? "sk-rg-cc-i...3456" : null,
            proxyBaseUrl: "https://app.rungate.ru/api/claude-code/proxy",
          }),
        );
        return;
      }

      if (url.pathname === "/api/claude-code/key/regenerate" && req.method === "POST") {
        state.apiKey = state.regeneratedKey;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            apiKey: state.regeneratedKey,
            maskedKey: "sk-rg-cc-r...4321",
          }),
        );
        return;
      }

      if (url.pathname === "/api/gateway/keys" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            balanceRub: state.balanceRub,
            spentRub: 10,
            discountPercent: 10,
            devpassProActive: true,
            apiUrl: "https://api.rungate.ru/v1",
            keys: [],
          }),
        );
        return;
      }

      if (url.pathname === "/api/gateway/keys" && req.method === "POST") {
        let body = "";
        for await (const chunk of req) body += chunk;
        const parsed = JSON.parse(body || "{}") as { name?: string };
        state.createdGatewayNames.push(parsed.name || "");
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: 99,
            name: parsed.name || "Claude Code",
            secretKey: "sk-rg-live-gateway-secret-777",
            maskedKey: "sk-rg-live...777",
            status: "active",
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolveListen) =>
      server.listen(0, "127.0.0.1", () => resolveListen()),
    );
    const addr = server.address() as AddressInfo;
    apiUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    server.close();
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeEnv(withToken = true) {
    const homeDir = await mkdtemp(join(tmpdir(), "devpass-cli-e2e-"));
    const xdgDir = join(homeDir, ".config");
    tempDirs.push(homeDir);
    return {
      homeDir,
      env: {
        ...process.env,
        HOME: homeDir,
        XDG_CONFIG_HOME: xdgDir,
        CLAUDE_CONFIG_DIR: join(homeDir, ".claude"),
        CLAUDE_DESKTOP_3P_DIR: join(homeDir, "Claude-3p"),
        DEVPASS_NO_OPEN: "1",
        NO_COLOR: "1",
        ...(withToken ? { DEVPASS_TOKEN: "dp_live_test_token" } : { DEVPASS_TOKEN: "" }),
      },
    };
  }

  async function runCli(
    args: string[],
    env: Record<string, string | undefined>,
    cwd?: string,
  ): Promise<CliRunResult> {
    try {
      const { stdout, stderr } = await execFileAsync(NODE_BIN, [DIST_BIN, ...args], {
        env,
        cwd,
        encoding: "utf8",
      });
      return { status: 0, stdout, stderr };
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string };
      return {
        status: typeof e.code === "number" ? e.code : 1,
        stdout: e.stdout ?? "",
        stderr: e.stderr ?? "",
      };
    }
  }

  it("configures Claude Code with active subscription and writes settings + onboarding", async () => {
    const { homeDir, env } = await makeEnv();
    const res = await runCli(["claude", "--api-url", apiUrl], env);

    expect(res.status).toBe(0);
    expect(res.stdout).toContain("Claude Code настроен");
    expect(res.stdout).toContain("Max");

    const settings = JSON.parse(
      await readFile(join(homeDir, ".claude", "settings.json"), "utf8"),
    ) as { env: Record<string, string> };
    expect(settings.env.ANTHROPIC_BASE_URL).toBe("https://app.rungate.ru/api/claude-code/proxy");
    expect(settings.env.ANTHROPIC_AUTH_TOKEN).toBe("sk-rg-cc-initial-key-123456");
    expect(settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("claude-haiku-5-5");

    const stateJson = JSON.parse(
      await readFile(join(homeDir, ".claude", ".claude.json"), "utf8"),
    ) as { hasCompletedOnboarding: boolean };
    expect(stateJson.hasCompletedOnboarding).toBe(true);
  });

  it("outputs valid JSON with --json", async () => {
    const { env } = await makeEnv();
    const res = await runCli(["claude", "--api-url", apiUrl, "--json"], env);
    expect(res.status).toBe(0);

    const parsed = JSON.parse(res.stdout) as {
      ok: boolean;
      mode: string;
      plan: string;
      baseUrl: string;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.mode).toBe("subscription");
    expect(parsed.plan).toBe("Max");
    expect(parsed.baseUrl).toBe("https://app.rungate.ru/api/claude-code/proxy");
  });

  it("exits non-zero with helpful guidance when subscription is inactive", async () => {
    state.subscriptionActive = false;
    const { homeDir, env } = await makeEnv();
    const res = await runCli(["claude", "--api-url", apiUrl], env);

    expect(res.status).toBe(1);
    expect(res.stdout).toContain("https://app.rungate.ru/claude-code");
    expect(res.stdout).toContain("--gateway");

    await expect(readFile(join(homeDir, ".claude", "settings.json"), "utf8")).rejects.toThrow();
  });

  it("configures Claude Code via AI Gateway with --gateway", async () => {
    const { homeDir, env } = await makeEnv();
    const res = await runCli(["claude", "--gateway", "--api-url", apiUrl], env);

    expect(res.status).toBe(0);
    expect(res.stdout).toContain("RunGate AI Gateway");
    expect(res.stdout).toContain("450.00 ₽");
    expect(state.createdGatewayNames.length).toBe(1);
    expect(state.createdGatewayNames[0]?.length).toBeLessThanOrEqual(50);

    const settings = JSON.parse(
      await readFile(join(homeDir, ".claude", "settings.json"), "utf8"),
    ) as { env: Record<string, string> };
    expect(settings.env.ANTHROPIC_BASE_URL).toBe("https://api.rungate.ru");
    expect(settings.env.ANTHROPIC_AUTH_TOKEN).toBe("sk-rg-live-gateway-secret-777");
    expect(settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("claude-haiku-5-5");
  });

  it("supports status, regenerate, and reset subcommands", async () => {
    const { homeDir, env } = await makeEnv();

    expect((await runCli(["claude", "--api-url", apiUrl], env)).status).toBe(0);

    const statusRes = await runCli(["claude", "status", "--api-url", apiUrl], env);
    expect(statusRes.status).toBe(0);
    expect(statusRes.stdout).toContain("Подписка RunGate Claude Code");
    expect(statusRes.stdout).toContain("Подписка Max");

    const regenRes = await runCli(["claude", "regenerate", "--api-url", apiUrl], env);
    expect(regenRes.status).toBe(0);
    expect(regenRes.stdout).toContain("перевыпущен");

    const settingsAfterRegen = JSON.parse(
      await readFile(join(homeDir, ".claude", "settings.json"), "utf8"),
    ) as { env: Record<string, string> };
    expect(settingsAfterRegen.env.ANTHROPIC_AUTH_TOKEN).toBe("sk-rg-cc-rotated-key-654321");
    expect(settingsAfterRegen.env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("claude-haiku-5-5");

    const resetRes = await runCli(["claude", "reset"], env);
    expect(resetRes.status).toBe(0);
    expect(resetRes.stdout).toContain("Удалены переменные");

    const settingsAfterReset = JSON.parse(
      await readFile(join(homeDir, ".claude", "settings.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(settingsAfterReset.env).toBeUndefined();
  });

  it("configures Claude Code directly with --key without DEVPASS_TOKEN", async () => {
    const { homeDir, env } = await makeEnv(false);
    const res = await runCli(["claude", "--key", "sk-rg-cc-manual-999"], env);

    expect(res.status).toBe(0);
    const settings = JSON.parse(
      await readFile(join(homeDir, ".claude", "settings.json"), "utf8"),
    ) as { env: Record<string, string> };
    expect(settings.env.ANTHROPIC_BASE_URL).toBe("https://app.rungate.ru/api/claude-code/proxy");
    expect(settings.env.ANTHROPIC_AUTH_TOKEN).toBe("sk-rg-cc-manual-999");
    expect(settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("claude-haiku-5-5");
  });

  it("configures MCP clients for user scope, checks status, and removes config", async () => {
    const { homeDir, env } = await makeEnv();

    const setupRes = await runCli(
      ["mcp", "--client", "cursor,claude", "--scope", "user", "--json"],
      env,
      homeDir,
    );
    expect(setupRes.status).toBe(0);
    const setupJson = JSON.parse(setupRes.stdout) as {
      ok: boolean;
      scope: string;
      clients: Array<{ id: string; configPath: string }>;
    };
    expect(setupJson.ok).toBe(true);
    expect(setupJson.scope).toBe("user");
    expect(setupJson.clients.map((c) => c.id)).toEqual(["cursor", "claude"]);

    const cursorCfg = JSON.parse(await readFile(join(homeDir, ".cursor", "mcp.json"), "utf8")) as {
      mcpServers: { devpass: { command: string; args: string[]; env: { DEVPASS_TOKEN: string } } };
    };
    expect(cursorCfg.mcpServers.devpass).toEqual({
      command: "npx",
      args: ["-y", "@devpass/mcp"],
      env: { DEVPASS_TOKEN: "dp_live_test_token" },
    });

    const claudeCfg = JSON.parse(
      await readFile(join(homeDir, ".claude", ".claude.json"), "utf8"),
    ) as {
      mcpServers: { devpass: { env: { DEVPASS_TOKEN: string } } };
    };
    expect(claudeCfg.mcpServers.devpass.env.DEVPASS_TOKEN).toBe("dp_live_test_token");

    const statusRes = await runCli(["mcp", "status", "--json"], env, homeDir);
    expect(statusRes.status).toBe(0);
    const statusJson = JSON.parse(statusRes.stdout) as {
      authenticated: boolean;
      clients: Array<{ id: string; configured: boolean; maskedToken: string | null }>;
    };
    expect(statusJson.authenticated).toBe(true);
    expect(statusJson.clients.find((c) => c.id === "cursor")?.configured).toBe(true);
    expect(statusJson.clients.find((c) => c.id === "cursor")?.maskedToken).toBe(
      "dp_live_te...oken",
    );

    const removeRes = await runCli(
      ["mcp", "remove", "--client", "cursor", "--scope", "user", "--json"],
      env,
      homeDir,
    );
    expect(removeRes.status).toBe(0);
    const cursorAfterRemove = JSON.parse(
      await readFile(join(homeDir, ".cursor", "mcp.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(cursorAfterRemove.mcpServers).toBeUndefined();
  });

  it("supports project scope, dry-run, and `setup mcp` alias", async () => {
    const { homeDir, env } = await makeEnv();
    const projectDir = await mkdtemp(join(tmpdir(), "devpass-cli-proj-"));
    tempDirs.push(projectDir);

    const dryRes = await runCli(
      ["mcp", "--client", "windsurf", "--dry-run", "--json"],
      env,
      projectDir,
    );
    expect(dryRes.status).toBe(0);
    await expect(
      readFile(join(homeDir, ".codeium", "windsurf", "mcp_config.json"), "utf8"),
    ).rejects.toThrow();

    const projRes = await runCli(
      ["setup", "mcp", "--client", "cursor", "--scope", "project", "--json"],
      env,
      projectDir,
    );
    expect(projRes.status).toBe(0);

    const projectCursorCfg = JSON.parse(
      await readFile(join(projectDir, ".cursor", "mcp.json"), "utf8"),
    ) as {
      mcpServers: { devpass: { env: { DEVPASS_TOKEN: string } } };
    };
    expect(projectCursorCfg.mcpServers.devpass.env.DEVPASS_TOKEN).toBe("dp_live_test_token");
  });

  it("configures Claude Desktop 3P, switches 1P <-> 3P, toggles, checks status, and resets", async () => {
    const { homeDir, env } = await makeEnv();
    const dir3p = join(homeDir, "Claude-3p");

    // 1. Setup Claude Desktop (subscription)
    const setupRes = await runCli(["claude", "desktop", "--api-url", apiUrl, "--no-open"], env);
    expect(setupRes.status).toBe(0);
    expect(setupRes.stdout).toContain("Claude Desktop (3P) настроен");

    const desktopCfg = JSON.parse(
      await readFile(join(dir3p, "claude_desktop_config.json"), "utf8"),
    ) as { deploymentMode: string };
    expect(desktopCfg.deploymentMode).toBe("3p");

    const meta = JSON.parse(await readFile(join(dir3p, "configLibrary", "_meta.json"), "utf8")) as {
      appliedId: string;
      entries: Array<{ id: string; name: string }>;
    };
    expect(meta.entries.some((e) => e.name === "RunGate Claude Code")).toBe(true);

    const profileJson = JSON.parse(
      await readFile(join(dir3p, "configLibrary", `${meta.appliedId}.json`), "utf8"),
    ) as Record<string, unknown>;
    expect(profileJson.inferenceProvider).toBe("gateway");
    expect(profileJson.inferenceGatewayBaseUrl).toBe(
      "https://app.rungate.ru/api/claude-code/proxy",
    );
    expect(profileJson.inferenceGatewayApiKey).toBe("sk-rg-cc-initial-key-123456");

    // 2. Switch to 1P
    const to1pRes = await runCli(["claude", "desktop", "1p", "--no-open"], env);
    expect(to1pRes.status).toBe(0);
    expect(to1pRes.stdout).toContain("1P");

    const status1p = JSON.parse(
      (await runCli(["claude", "desktop", "status", "--api-url", apiUrl, "--json"], env)).stdout,
    ) as { desktop: { activeMode: string; rungateProfile: { name: string } | null } };
    expect(status1p.desktop.activeMode).toBe("1p");
    expect(status1p.desktop.rungateProfile?.name).toBe("RunGate Claude Code");

    // 3. Toggle back to 3P
    const toggleRes = await runCli(["claude", "desktop", "toggle", "--no-open"], env);
    expect(toggleRes.status).toBe(0);
    expect(toggleRes.stdout).toContain("3P");

    const status3p = JSON.parse(
      (await runCli(["claude", "desktop", "status", "--api-url", apiUrl, "--json"], env)).stdout,
    ) as { desktop: { activeMode: string } };
    expect(status3p.desktop.activeMode).toBe("3p");

    // 4. Reset Desktop 3P
    const resetRes = await runCli(["claude", "desktop", "reset"], env);
    expect(resetRes.status).toBe(0);
    expect(resetRes.stdout).toContain("RunGate");

    const statusAfterReset = JSON.parse(
      (await runCli(["claude", "desktop", "status", "--api-url", apiUrl, "--json"], env)).stdout,
    ) as { desktop: { activeMode: string; rungateProfile: unknown } };
    expect(statusAfterReset.desktop.activeMode).toBe("1p");
    expect(statusAfterReset.desktop.rungateProfile).toBeNull();
  });

  it("configures Claude Desktop via --gateway and --key, and syncs regenerate across CLI + Desktop", async () => {
    const { homeDir, env } = await makeEnv();
    const dir3p = join(homeDir, "Claude-3p");

    // 1. Setup both CLI and Desktop via subscription
    const bothRes = await runCli(["claude", "--cli", "--desktop", "--api-url", apiUrl], env);
    expect(bothRes.status).toBe(0);
    expect(bothRes.stdout).toContain("Claude Code CLI и Claude Desktop (3P)");

    // 2. Regenerate rotates key in both ~/.claude/settings.json and Claude-3p
    const regenRes = await runCli(["claude", "regenerate", "--api-url", apiUrl], env);
    expect(regenRes.status).toBe(0);
    expect(regenRes.stdout).toContain("Desktop 3P");

    const subProfile = JSON.parse(
      await readFile(
        join(dir3p, "configLibrary", "72756e67-6174-4cc0-8000-000000000001.json"),
        "utf8",
      ),
    ) as { inferenceGatewayApiKey: string };
    expect(subProfile.inferenceGatewayApiKey).toBe("sk-rg-cc-rotated-key-654321");

    // 3. Gateway setup on Desktop
    const gwRes = await runCli(
      ["claude", "desktop", "--gateway", "--api-url", apiUrl, "--no-open"],
      env,
    );
    expect(gwRes.status).toBe(0);
    const gwProfile = JSON.parse(
      await readFile(
        join(dir3p, "configLibrary", "72756e67-6174-4cc0-8000-000000000002.json"),
        "utf8",
      ),
    ) as { inferenceGatewayBaseUrl: string; inferenceGatewayApiKey: string };
    expect(gwProfile.inferenceGatewayBaseUrl).toBe("https://api.rungate.ru");
    expect(gwProfile.inferenceGatewayApiKey).toBe("sk-rg-live-gateway-secret-777");

    // 4. Direct --key setup on Desktop without token
    const noTokenEnv = await makeEnv(false);
    const keyRes = await runCli(
      ["claude", "desktop", "--key", "sk-rg-cc-manual-desktop-999", "--no-open"],
      noTokenEnv.env,
    );
    expect(keyRes.status).toBe(0);
    const manualProfile = JSON.parse(
      await readFile(
        join(
          noTokenEnv.homeDir,
          "Claude-3p",
          "configLibrary",
          "72756e67-6174-4cc0-8000-000000000003.json",
        ),
        "utf8",
      ),
    ) as { inferenceGatewayApiKey: string };
    expect(manualProfile.inferenceGatewayApiKey).toBe("sk-rg-cc-manual-desktop-999");
  });

  it("warns when claude CLI binary is not in PATH instead of blindly telling user to run `claude`", async () => {
    const { env } = await makeEnv();
    const isolatedEnv = {
      ...env,
      PATH: "/usr/bin:/bin",
    };

    const res = await runCli(["claude", "--cli", "--api-url", apiUrl], isolatedEnv);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("не найдена в PATH");
  });
});
