import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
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

export const DEFAULT_HAIKU_MODEL = "claude-haiku-5-5";

export interface ApplyClaudeCodeConfigParams extends ClaudePathOptions {
  baseUrl: string;
  authToken: string;
  haikuModel?: string;
  skipOnboarding?: boolean;
  dryRun?: boolean;
}

export interface ApplyClaudeCodeConfigResult {
  settingsPath: string;
  statePath: string;
  updatedOnboarding: boolean;
  removedApiKey: boolean;
  baseUrl: string;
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

  if (!params.dryRun) {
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

  if (removedKeys.length === 0) {
    return { settingsPath, changed: false, removedKeys: [] };
  }

  const nextSettings: Record<string, unknown> = { ...data };
  if (Object.keys(nextEnv).length === 0) {
    delete nextSettings.env;
  } else {
    nextSettings.env = nextEnv;
  }

  if (!options?.dryRun) {
    await writeJsonObject(settingsPath, nextSettings);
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
