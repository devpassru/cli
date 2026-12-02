import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  getClaudeConfigDir,
  getClaudeStatePath,
  maskSecret,
  readJsonObject,
  writeJsonObject,
} from "./claude-settings.js";

export const MCP_CLIENT_IDS = ["claude", "cursor", "windsurf", "cline", "roo"] as const;
export type McpClientId = (typeof MCP_CLIENT_IDS)[number];
export type McpScope = "user" | "project";

export interface McpPathOptions {
  homeDir?: string;
  cwd?: string;
  claudeConfigDir?: string;
  platform?: NodeJS.Platform;
  appDataDir?: string;
}

export interface McpClientTarget {
  id: McpClientId;
  label: string;
  scope: McpScope;
  configPath: string;
  detectPaths: string[];
  supportsProjectScope: boolean;
}

export interface McpClientInspection extends McpClientTarget {
  detected: boolean;
  configured: boolean;
  maskedToken: string | null;
  error?: string;
}

export interface DevpassMcpServerEntry {
  command: "npx";
  args: ["-y", "@devpass/mcp"];
  env: {
    DEVPASS_TOKEN: string;
  };
}

export interface ApplyMcpClientResult {
  id: McpClientId;
  label: string;
  scope: McpScope;
  configPath: string;
  existed: boolean;
  updatedExisting: boolean;
  dryRun: boolean;
}

export interface RemoveMcpClientResult {
  id: McpClientId;
  label: string;
  scope: McpScope;
  configPath: string;
  removed: boolean;
  dryRun: boolean;
}

const CLIENT_ALIASES: Record<string, McpClientId> = {
  claude: "claude",
  "claude-code": "claude",
  claudecode: "claude",
  cursor: "cursor",
  windsurf: "windsurf",
  cline: "cline",
  roo: "roo",
  "roo-code": "roo",
  roocode: "roo",
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function getVsCodeGlobalStorageDir(options?: McpPathOptions): string {
  const home = options?.homeDir || homedir();
  const platform = options?.platform || process.platform;
  if (platform === "darwin") {
    return join(home, "Library", "Application Support", "Code", "User", "globalStorage");
  }
  if (platform === "win32") {
    const appData = options?.appDataDir || process.env.APPDATA || join(home, "AppData", "Roaming");
    return join(appData, "Code", "User", "globalStorage");
  }
  return join(home, ".config", "Code", "User", "globalStorage");
}

export function parseClientList(raw: string): McpClientId[] {
  const tokens = raw
    .split(/[,\s]+/)
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);

  if (tokens.length === 0) {
    throw new Error(`Укажите хотя бы один клиент: ${MCP_CLIENT_IDS.join(", ")}.`);
  }

  const parsed: McpClientId[] = [];
  for (const token of tokens) {
    const resolved = CLIENT_ALIASES[token];
    if (!resolved) {
      throw new Error(`Неизвестный клиент "${token}". Доступны: ${MCP_CLIENT_IDS.join(", ")}.`);
    }
    if (!parsed.includes(resolved)) {
      parsed.push(resolved);
    }
  }
  return parsed;
}

export function resolveMcpClientTarget(
  clientId: McpClientId,
  options?: McpPathOptions & { scope?: McpScope },
): McpClientTarget {
  const home = options?.homeDir || homedir();
  const cwd = resolve(options?.cwd || process.cwd());
  const requestedScope = options?.scope ?? "user";

  switch (clientId) {
    case "claude": {
      const supportsProjectScope = true;
      const scope: McpScope = requestedScope === "project" ? "project" : "user";
      const userConfigPath = getClaudeStatePath({
        homeDir: home,
        configDir: options?.claudeConfigDir,
      });
      const claudeDir = getClaudeConfigDir({
        homeDir: home,
        configDir: options?.claudeConfigDir,
      });
      const configPath = scope === "project" ? join(cwd, ".mcp.json") : userConfigPath;
      const detectPaths =
        scope === "project"
          ? [join(cwd, ".mcp.json"), claudeDir, userConfigPath]
          : [claudeDir, userConfigPath];
      return {
        id: "claude",
        label: "Claude Code",
        scope,
        configPath,
        detectPaths,
        supportsProjectScope,
      };
    }

    case "cursor": {
      const supportsProjectScope = true;
      const scope: McpScope = requestedScope === "project" ? "project" : "user";
      const userDir = join(home, ".cursor");
      const projectDir = join(cwd, ".cursor");
      const configPath =
        scope === "project" ? join(projectDir, "mcp.json") : join(userDir, "mcp.json");
      const detectPaths = scope === "project" ? [projectDir, userDir] : [userDir];
      return {
        id: "cursor",
        label: "Cursor",
        scope,
        configPath,
        detectPaths,
        supportsProjectScope,
      };
    }

    case "windsurf": {
      const windsurfDir = join(home, ".codeium", "windsurf");
      return {
        id: "windsurf",
        label: "Windsurf",
        scope: "user",
        configPath: join(windsurfDir, "mcp_config.json"),
        detectPaths: [windsurfDir],
        supportsProjectScope: false,
      };
    }

    case "cline": {
      const extDir = join(getVsCodeGlobalStorageDir(options), "saoudrizwan.claude-dev");
      return {
        id: "cline",
        label: "Cline (VS Code)",
        scope: "user",
        configPath: join(extDir, "settings", "cline_mcp_settings.json"),
        detectPaths: [extDir],
        supportsProjectScope: false,
      };
    }

    case "roo": {
      const extDir = join(getVsCodeGlobalStorageDir(options), "rooveterinaryinc.roo-cline");
      return {
        id: "roo",
        label: "Roo Code (VS Code)",
        scope: "user",
        configPath: join(extDir, "settings", "mcp_settings.json"),
        detectPaths: [extDir],
        supportsProjectScope: false,
      };
    }
  }
}

export function buildDevpassMcpServerEntry(token: string): DevpassMcpServerEntry {
  return {
    command: "npx",
    args: ["-y", "@devpass/mcp"],
    env: {
      DEVPASS_TOKEN: token.trim(),
    },
  };
}

export async function inspectMcpClient(
  clientId: McpClientId,
  options?: McpPathOptions & { scope?: McpScope },
): Promise<McpClientInspection> {
  const target = resolveMcpClientTarget(clientId, options);
  const existsChecks = await Promise.all(target.detectPaths.map((p) => pathExists(p)));
  const configExists = await pathExists(target.configPath);
  const detected = configExists || existsChecks.some(Boolean);

  let configured = false;
  let maskedToken: string | null = null;
  let error: string | undefined;

  try {
    const { exists, data } = await readJsonObject(target.configPath);
    if (exists && isPlainObject(data.mcpServers) && isPlainObject(data.mcpServers.devpass)) {
      configured = true;
      const entry = data.mcpServers.devpass;
      const env = isPlainObject(entry.env) ? entry.env : null;
      const rawToken = env && typeof env.DEVPASS_TOKEN === "string" ? env.DEVPASS_TOKEN : null;
      maskedToken = rawToken ? maskSecret(rawToken) : null;
    }
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }

  return {
    ...target,
    detected,
    configured,
    maskedToken,
    ...(error ? { error } : {}),
  };
}

export async function detectMcpClients(
  options?: McpPathOptions & { scope?: McpScope; clients?: readonly McpClientId[] },
): Promise<McpClientInspection[]> {
  const ids = options?.clients ?? MCP_CLIENT_IDS;
  return Promise.all(ids.map((id) => inspectMcpClient(id, options)));
}

export async function applyMcpClientConfig(
  clientId: McpClientId,
  params: McpPathOptions & { token: string; scope?: McpScope; dryRun?: boolean },
): Promise<ApplyMcpClientResult> {
  const target = resolveMcpClientTarget(clientId, params);
  const { exists, data } = await readJsonObject(target.configPath);

  const existingServers = isPlainObject(data.mcpServers) ? { ...data.mcpServers } : {};
  const updatedExisting = "devpass" in existingServers;

  existingServers.devpass = buildDevpassMcpServerEntry(params.token);

  const nextData: Record<string, unknown> = {
    ...data,
    mcpServers: existingServers,
  };

  if (!params.dryRun) {
    await writeJsonObject(target.configPath, nextData);
  }

  return {
    id: target.id,
    label: target.label,
    scope: target.scope,
    configPath: target.configPath,
    existed: exists,
    updatedExisting,
    dryRun: Boolean(params.dryRun),
  };
}

export async function removeMcpClientConfig(
  clientId: McpClientId,
  params?: McpPathOptions & { scope?: McpScope; dryRun?: boolean },
): Promise<RemoveMcpClientResult> {
  const target = resolveMcpClientTarget(clientId, params);
  const { exists, data } = await readJsonObject(target.configPath);

  if (!exists || !isPlainObject(data.mcpServers) || !("devpass" in data.mcpServers)) {
    return {
      id: target.id,
      label: target.label,
      scope: target.scope,
      configPath: target.configPath,
      removed: false,
      dryRun: Boolean(params?.dryRun),
    };
  }

  const nextServers = { ...data.mcpServers };
  delete nextServers.devpass;

  const nextData: Record<string, unknown> = { ...data };
  if (Object.keys(nextServers).length === 0) {
    delete nextData.mcpServers;
  } else {
    nextData.mcpServers = nextServers;
  }

  if (!params?.dryRun) {
    await writeJsonObject(target.configPath, nextData);
  }

  return {
    id: target.id,
    label: target.label,
    scope: target.scope,
    configPath: target.configPath,
    removed: true,
    dryRun: Boolean(params?.dryRun),
  };
}
