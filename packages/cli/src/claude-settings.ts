import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export interface ClaudePathOptions {
  homeDir?: string;
  configDir?: string;
}

export function getClaudeConfigDir(options?: ClaudePathOptions): string {
  if (options?.configDir?.trim()) {
    return resolve(options.configDir.trim());
  }
  if (process.env.CLAUDE_CONFIG_DIR?.trim()) {
    return resolve(process.env.CLAUDE_CONFIG_DIR.trim());
  }
  return join(options?.homeDir || homedir(), ".claude");
}

export function getClaudeSettingsPath(options?: ClaudePathOptions): string {
  return join(getClaudeConfigDir(options), "settings.json");
}

export function getClaudeStatePath(options?: ClaudePathOptions): string {
  const explicitConfigDir = options?.configDir?.trim() || process.env.CLAUDE_CONFIG_DIR?.trim();
  if (explicitConfigDir) {
    return join(resolve(explicitConfigDir), ".claude.json");
  }
  return join(options?.homeDir || homedir(), ".claude.json");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function readJsonObject(
  filePath: string,
): Promise<{ exists: boolean; data: Record<string, unknown> }> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      return { exists: false, data: {} };
    }
    throw err;
  }

  if (!raw.trim()) {
    return { exists: true, data: {} };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Файл ${filePath} содержит некорректный JSON: ${msg}`);
  }

  if (!isPlainObject(parsed)) {
    throw new Error(`Файл ${filePath} должен содержать JSON-объект.`);
  }

  return { exists: true, data: parsed };
}

export async function writeJsonObject(
  filePath: string,
  data: Record<string, unknown>,
): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const content = `${JSON.stringify(data, null, 2)}\n`;
  await writeFile(filePath, content, { encoding: "utf8", mode: 0o600 });
  await chmod(filePath, 0o600).catch(() => undefined);
}

export const RUNGATE_STATUSLINE_FILENAME = "rungate-statusline.mjs";
export const RUNGATE_USAGE_CACHE_FILENAME = ".rungate-usage-cache.json";

export function getClaudeStatusLinePath(options?: ClaudePathOptions): string {
  return join(getClaudeConfigDir(options), RUNGATE_STATUSLINE_FILENAME);
}

export function buildRunGateStatusLineScript(): string {
  return `#!/usr/bin/env node
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CACHE_TTL_MS = 25_000;
const FETCH_TIMEOUT_MS = 1_500;
const DIR = dirname(fileURLToPath(import.meta.url));
const SETTINGS_PATH = join(DIR, "settings.json");
const CACHE_PATH = join(DIR, "${RUNGATE_USAGE_CACHE_FILENAME}");

const RESET = "\\x1b[0m";
const DIM = "\\x1b[2m";
const GREEN = "\\x1b[32m";
const YELLOW = "\\x1b[33m";
const RED = "\\x1b[31m";
const CYAN = "\\x1b[36m";

function colorForPercent(pct) {
  if (pct >= 95) return RED;
  if (pct >= 75) return YELLOW;
  return GREEN;
}

function formatReset(resetAt) {
  if (!resetAt) return "";
  const diffMs = Date.parse(resetAt) - Date.now();
  if (!Number.isFinite(diffMs) || diffMs <= 0) return "";
  const mins = Math.floor(diffMs / 60_000);
  const days = Math.floor(mins / (60 * 24));
  const hours = Math.floor((mins % (60 * 24)) / 60);
  const remMins = mins % 60;
  if (days >= 1) return \`\${days}д \${hours}ч\`;
  if (hours >= 1) return \`\${hours}ч \${remMins}м\`;
  return \`\${Math.max(1, remMins)}м\`;
}

async function readStdinJson() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function resolveConnection() {
  let baseUrl = (process.env.ANTHROPIC_BASE_URL || "").trim();
  let token = (process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY || "").trim();
  if (!baseUrl || !token) {
    try {
      const settings = JSON.parse(await readFile(SETTINGS_PATH, "utf8"));
      const env = settings && typeof settings.env === "object" ? settings.env : {};
      if (!baseUrl && typeof env.ANTHROPIC_BASE_URL === "string") baseUrl = env.ANTHROPIC_BASE_URL.trim();
      if (!token && typeof env.ANTHROPIC_AUTH_TOKEN === "string") token = env.ANTHROPIC_AUTH_TOKEN.trim();
    } catch {
      // ignore missing settings
    }
  }
  return { baseUrl: baseUrl.replace(/\\/+$/, ""), token };
}

async function fetchUsageCached(baseUrl, token) {
  if (!baseUrl || !token) return null;
  if (!baseUrl.includes("/api/claude-code/proxy") && !baseUrl.endsWith("/claude")) return null;

  const keyHash = createHash("sha256").update(\`\${baseUrl}:\${token}\`).digest("hex").slice(0, 16);
  let stale = null;
  try {
    const cached = JSON.parse(await readFile(CACHE_PATH, "utf8"));
    if (cached && cached.keyHash === keyHash && cached.data) {
      stale = cached.data;
      if (Date.now() - Number(cached.fetchedAt || 0) < CACHE_TTL_MS) {
        return cached.data;
      }
    }
  } catch {
    // no cache yet
  }

  try {
    const res = await fetch(\`\${baseUrl}/v1/usage\`, {
      headers: { Authorization: \`Bearer \${token}\` },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return stale;
    const data = await res.json();
    if (!data || !data.windows) return stale;
    await writeFile(CACHE_PATH, JSON.stringify({ keyHash, fetchedAt: Date.now(), data }), "utf8").catch(() => {});
    return data;
  } catch {
    return stale;
  }
}

const input = await readStdinJson();
const parts = [];

const modelName = input?.model?.display_name || input?.model?.id;
if (modelName) parts.push(\`\${CYAN}\${modelName}\${RESET}\`);

const ctxPct = input?.context_window?.used_percentage;
if (typeof ctxPct === "number" && Number.isFinite(ctxPct)) {
  const rounded = Math.round(ctxPct);
  parts.push(\`\${DIM}ctx \${RESET}\${colorForPercent(rounded)}\${rounded}%\${RESET}\`);
}

const { baseUrl, token } = await resolveConnection();
const usage = await fetchUsageCached(baseUrl, token);
if (usage?.windows) {
  const planName = usage.plan?.name ? \`RunGate \${usage.plan.name}\` : "RunGate";
  const w5 = usage.windows.window5h;
  const w7 = usage.windows.window7d;
  const p5 = Math.round(Number(w5?.percent || 0));
  const p7 = Math.round(Number(w7?.percent || 0));
  const r5 = formatReset(w5?.resetAt);
  const seg5 = \`5ч: \${colorForPercent(p5)}\${p5}%\${RESET}\${r5 ? \` \${DIM}(\${r5})\${RESET}\` : ""}\`;
  const seg7 = \`7д: \${colorForPercent(p7)}\${p7}%\${RESET}\`;
  const bonus =
    (usage.billingMode === "bonus_credits" || usage.exceeded || p5 >= 100 || p7 >= 100) &&
    Number(usage.bonusCredits?.remainingRub || 0) > 0
      ? \` · \${YELLOW}бонус \${Number(usage.bonusCredits.remainingRub).toFixed(0)}₽\${RESET}\`
      : "";
  parts.push(\`\${DIM}\${planName} · \${RESET}\${seg5}\${DIM} · \${RESET}\${seg7}\${bonus}\`);
}

process.stdout.write(parts.join(\` \${DIM}│\${RESET} \`));
`;
}

export const DEFAULT_HAIKU_MODEL = "claude-haiku-5-5";

export interface ApplyClaudeCodeConfigParams extends ClaudePathOptions {
  baseUrl: string;
  authToken: string;
  haikuModel?: string;
  skipOnboarding?: boolean;
  skipStatusLine?: boolean;
  dryRun?: boolean;
}

export interface ApplyClaudeCodeConfigResult {
  settingsPath: string;
  statePath: string;
  updatedOnboarding: boolean;
  updatedStatusLine: boolean;
  statusLinePath: string | null;
  removedApiKey: boolean;
  baseUrl: string;
}

function isRunGateSubscriptionUrl(baseUrl: string): boolean {
  return baseUrl.includes("/api/claude-code/proxy") || baseUrl.endsWith("/claude");
}

function isRunGateStatusLineEntry(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  return typeof value.command === "string" && value.command.includes(RUNGATE_STATUSLINE_FILENAME);
}

export async function applyClaudeCodeConfig(
  params: ApplyClaudeCodeConfigParams,
): Promise<ApplyClaudeCodeConfigResult> {
  const settingsPath = getClaudeSettingsPath(params);
  const statePath = getClaudeStatePath(params);
  const baseUrl = params.baseUrl.trim().replace(/\/+$/, "");
  const authToken = params.authToken.trim();

  const { data: settingsData } = await readJsonObject(settingsPath);
  const existingEnv = isPlainObject(settingsData.env) ? { ...settingsData.env } : {};

  let removedApiKey = false;
  if ("ANTHROPIC_API_KEY" in existingEnv) {
    delete existingEnv.ANTHROPIC_API_KEY;
    removedApiKey = true;
  }

  existingEnv.ANTHROPIC_BASE_URL = baseUrl;
  existingEnv.ANTHROPIC_AUTH_TOKEN = authToken;
  existingEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL = (params.haikuModel || DEFAULT_HAIKU_MODEL).trim();

  const nextSettings: Record<string, unknown> = {
    ...settingsData,
    env: existingEnv,
  };

  let updatedStatusLine = false;
  let statusLinePath: string | null = null;
  if (!params.skipStatusLine && isRunGateSubscriptionUrl(baseUrl)) {
    const existingStatusLine = settingsData.statusLine;
    if (existingStatusLine === undefined || isRunGateStatusLineEntry(existingStatusLine)) {
      statusLinePath = getClaudeStatusLinePath(params);
      nextSettings.statusLine = {
        type: "command",
        command: `node "${statusLinePath}"`,
        refreshInterval: 30,
      };
      updatedStatusLine = true;
    }
  }

  if (!params.dryRun) {
    if (updatedStatusLine && statusLinePath) {
      await mkdir(dirname(statusLinePath), { recursive: true, mode: 0o700 });
      await writeFile(statusLinePath, buildRunGateStatusLineScript(), {
        encoding: "utf8",
        mode: 0o700,
      });
      await chmod(statusLinePath, 0o700).catch(() => undefined);
    }
    await writeJsonObject(settingsPath, nextSettings);
  }

  let updatedOnboarding = false;
  if (!params.skipOnboarding) {
    const { data: stateData } = await readJsonObject(statePath);
    if (stateData.hasCompletedOnboarding !== true) {
      updatedOnboarding = true;
      if (!params.dryRun) {
        await writeJsonObject(statePath, {
          ...stateData,
          hasCompletedOnboarding: true,
        });
      }
    }
  }

  return {
    settingsPath,
    statePath,
    updatedOnboarding,
    updatedStatusLine,
    statusLinePath,
    removedApiKey,
    baseUrl,
  };
}

export interface ClaudeCodeLocalConfig {
  settingsPath: string;
  exists: boolean;
  baseUrl: string | null;
  authToken: string | null;
  hasApiKey: boolean;
}

export async function readClaudeCodeConfig(
  options?: ClaudePathOptions,
): Promise<ClaudeCodeLocalConfig> {
  const settingsPath = getClaudeSettingsPath(options);
  const { exists, data } = await readJsonObject(settingsPath);
  if (!exists) {
    return {
      settingsPath,
      exists: false,
      baseUrl: null,
      authToken: null,
      hasApiKey: false,
    };
  }

  const env = isPlainObject(data.env) ? data.env : {};
  const baseUrl =
    typeof env.ANTHROPIC_BASE_URL === "string" && env.ANTHROPIC_BASE_URL.trim()
      ? env.ANTHROPIC_BASE_URL.trim()
      : null;
  const authToken =
    typeof env.ANTHROPIC_AUTH_TOKEN === "string" && env.ANTHROPIC_AUTH_TOKEN.trim()
      ? env.ANTHROPIC_AUTH_TOKEN.trim()
      : null;
  const hasApiKey = typeof env.ANTHROPIC_API_KEY === "string" && env.ANTHROPIC_API_KEY.length > 0;

  return {
    settingsPath,
    exists: true,
    baseUrl,
    authToken,
    hasApiKey,
  };
}

export interface ResetClaudeCodeConfigResult {
  settingsPath: string;
  changed: boolean;
  removedKeys: string[];
}

export async function resetClaudeCodeConfig(
  options?: ClaudePathOptions & { dryRun?: boolean },
): Promise<ResetClaudeCodeConfigResult> {
  const settingsPath = getClaudeSettingsPath(options);
  const { exists, data } = await readJsonObject(settingsPath);
  if (!exists || !isPlainObject(data.env)) {
    return { settingsPath, changed: false, removedKeys: [] };
  }

  const nextEnv = { ...data.env };
  const removedKeys: string[] = [];

  for (const key of [
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  ]) {
    if (key in nextEnv) {
      delete nextEnv[key];
      removedKeys.push(key);
    }
  }

  const removedStatusLine = isRunGateStatusLineEntry(data.statusLine);
  if (removedKeys.length === 0 && !removedStatusLine) {
    return { settingsPath, changed: false, removedKeys: [] };
  }

  const nextSettings: Record<string, unknown> = { ...data };
  if (Object.keys(nextEnv).length === 0) {
    delete nextSettings.env;
  } else {
    nextSettings.env = nextEnv;
  }
  if (removedStatusLine) {
    delete nextSettings.statusLine;
    removedKeys.push("statusLine");
  }

  if (!options?.dryRun) {
    await writeJsonObject(settingsPath, nextSettings);
    if (removedStatusLine) {
      await rm(getClaudeStatusLinePath(options), { force: true }).catch(() => undefined);
      await rm(join(getClaudeConfigDir(options), RUNGATE_USAGE_CACHE_FILENAME), {
        force: true,
      }).catch(() => undefined);
    }
  }

  return { settingsPath, changed: true, removedKeys };
}

export function maskSecret(secret: string): string {
  const trimmed = secret.trim();
  if (trimmed.length <= 16) {
    return "***";
  }
  return `${trimmed.slice(0, 10)}...${trimmed.slice(-4)}`;
}
