import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, chmod, constants, copyFile, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { promisify } from "node:util";
import { maskSecret, readJsonObject, writeJsonObject } from "./claude-settings.js";

const execFileAsync = promisify(execFile);

export type ClaudeDesktopProfileMode = "subscription" | "gateway" | "manual";

export interface ClaudeDesktopPathOptions {
  homeDir?: string;
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  desktop1pDir?: string;
  desktop3pDir?: string;
}

export interface ClaudeCliDetection {
  installed: boolean;
  path: string | null;
}

export interface ClaudeDesktopDetection {
  installed: boolean;
  appPath: string | null;
  launchCommand: string;
}

export interface RunGateDesktopProfileMeta {
  id: string;
  name: string;
  mode: ClaudeDesktopProfileMode;
}

export const RUNGATE_DESKTOP_PROFILES: Record<ClaudeDesktopProfileMode, RunGateDesktopProfileMeta> =
  {
    subscription: {
      id: "72756e67-6174-4cc0-8000-000000000001",
      name: "RunGate Claude Code",
      mode: "subscription",
    },
    gateway: {
      id: "72756e67-6174-4cc0-8000-000000000002",
      name: "RunGate AI Gateway",
      mode: "gateway",
    },
    manual: {
      id: "72756e67-6174-4cc0-8000-000000000003",
      name: "RunGate Custom",
      mode: "manual",
    },
  };

const RUNGATE_PROFILE_BY_ID = new Map<string, RunGateDesktopProfileMeta>(
  Object.values(RUNGATE_DESKTOP_PROFILES).map((p) => [p.id, p]),
);

export function isRunGateProfileId(id: string): boolean {
  return RUNGATE_PROFILE_BY_ID.has(id);
}

function getEffectiveHome(opts?: ClaudeDesktopPathOptions): string {
  return opts?.homeDir || opts?.env?.HOME || homedir();
}

function getEffectivePlatform(opts?: ClaudeDesktopPathOptions): NodeJS.Platform {
  return opts?.platform ?? process.platform;
}

function getEffectiveEnv(opts?: ClaudeDesktopPathOptions): Record<string, string | undefined> {
  return opts?.env ?? process.env;
}

export function getClaudeDesktop1pDir(opts?: ClaudeDesktopPathOptions): string {
  if (opts?.desktop1pDir?.trim()) {
    return resolve(opts.desktop1pDir.trim());
  }
  const home = getEffectiveHome(opts);
  const platform = getEffectivePlatform(opts);
  const env = getEffectiveEnv(opts);

  if (platform === "darwin") {
    return join(home, "Library", "Application Support", "Claude");
  }
  if (platform === "win32") {
    return join(env.APPDATA || join(home, "AppData", "Roaming"), "Claude");
  }
  return join(env.XDG_CONFIG_HOME || join(home, ".config"), "Claude");
}

export function getClaudeDesktop3pDir(opts?: ClaudeDesktopPathOptions): string {
  const env = getEffectiveEnv(opts);
  if (opts?.desktop3pDir?.trim()) {
    return resolve(opts.desktop3pDir.trim());
  }
  if (env.CLAUDE_DESKTOP_3P_DIR?.trim()) {
    return resolve(env.CLAUDE_DESKTOP_3P_DIR.trim());
  }

  const home = getEffectiveHome(opts);
  const platform = getEffectivePlatform(opts);

  if (platform === "darwin") {
    return join(home, "Library", "Application Support", "Claude-3p");
  }
  if (platform === "win32") {
    return join(env.LOCALAPPDATA || env.APPDATA || join(home, "AppData", "Local"), "Claude-3p");
  }
  return join(env.XDG_CONFIG_HOME || join(home, ".config"), "Claude-3p");
}

export function getClaudeDesktop3pConfigPath(opts?: ClaudeDesktopPathOptions): string {
  return join(getClaudeDesktop3pDir(opts), "claude_desktop_config.json");
}

export function getClaudeDesktopConfigLibraryDir(opts?: ClaudeDesktopPathOptions): string {
  return join(getClaudeDesktop3pDir(opts), "configLibrary");
}

export function getClaudeDesktopMetaPath(opts?: ClaudeDesktopPathOptions): string {
  return join(getClaudeDesktopConfigLibraryDir(opts), "_meta.json");
}

export function getClaudeDesktopProfilePath(id: string, opts?: ClaudeDesktopPathOptions): string {
  return join(getClaudeDesktopConfigLibraryDir(opts), `${id}.json`);
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function isExecutable(targetPath: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    const mode = platform === "win32" ? constants.F_OK : constants.X_OK;
    await access(targetPath, mode);
    const s = await stat(targetPath);
    return s.isFile();
  } catch {
    return false;
  }
}

async function findBinaryInPath(
  names: string[],
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
  extraDirs: string[] = [],
): Promise<string | null> {
  const pathEnv = env.PATH || "";
  const dirs = [...pathEnv.split(delimiter).filter(Boolean), ...extraDirs];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (await isExecutable(candidate, platform)) {
        return candidate;
      }
    }
  }
  return null;
}

export async function detectClaudeCli(opts?: {
  env?: Record<string, string | undefined>;
  homeDir?: string;
  platform?: NodeJS.Platform;
}): Promise<ClaudeCliDetection> {
  const env = opts?.env ?? process.env;
  const home = opts?.homeDir || env.HOME || homedir();
  const platform = opts?.platform ?? process.platform;
  const names = platform === "win32" ? ["claude.exe", "claude.cmd", "claude.bat"] : ["claude"];
  const extraDirs =
    platform === "win32"
      ? [join(home, ".local", "bin")]
      : [join(home, ".local", "bin"), join(home, ".claude", "local")];

  const found = await findBinaryInPath(names, env, platform, extraDirs);
  return { installed: found !== null, path: found };
}

export async function detectClaudeDesktop(
  opts?: ClaudeDesktopPathOptions,
): Promise<ClaudeDesktopDetection> {
  const home = getEffectiveHome(opts);
  const platform = getEffectivePlatform(opts);
  const env = getEffectiveEnv(opts);

  if (platform === "darwin") {
    const candidates = ["/Applications/Claude.app", join(home, "Applications", "Claude.app")];
    for (const candidate of candidates) {
      if (await pathExists(candidate)) {
        return { installed: true, appPath: candidate, launchCommand: 'open -a "Claude"' };
      }
    }
    const dirExists =
      (await pathExists(getClaudeDesktop1pDir(opts))) ||
      (await pathExists(getClaudeDesktop3pDir(opts)));
    return {
      installed: dirExists,
      appPath: null,
      launchCommand: 'open -a "Claude"',
    };
  }

  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || join(home, "AppData", "Local");
    const candidates = [
      join(localAppData, "AnthropicClaude", "claude.exe"),
      join(localAppData, "Programs", "claude-desktop", "Claude.exe"),
    ];
    for (const candidate of candidates) {
      if (await pathExists(candidate)) {
        return { installed: true, appPath: candidate, launchCommand: "Claude" };
      }
    }
    const dirExists =
      (await pathExists(getClaudeDesktop1pDir(opts))) ||
      (await pathExists(getClaudeDesktop3pDir(opts)));
    return { installed: dirExists, appPath: null, launchCommand: "Claude" };
  }

  const binPath = await findBinaryInPath(["claude-desktop", "claude-desktop-bin"], env, platform);
  if (binPath) {
    return { installed: true, appPath: binPath, launchCommand: "claude-desktop" };
  }
  const dirExists =
    (await pathExists(getClaudeDesktop1pDir(opts))) ||
    (await pathExists(getClaudeDesktop3pDir(opts)));
  return { installed: dirExists, appPath: null, launchCommand: "claude-desktop" };
}

interface ConfigLibraryEntry {
  id: string;
  name: string;
}

interface ConfigLibraryMeta {
  appliedId: string;
  entries: ConfigLibraryEntry[];
  [key: string]: unknown;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseMetaEntries(rawEntries: unknown): ConfigLibraryEntry[] {
  if (!Array.isArray(rawEntries)) return [];
  const entries: ConfigLibraryEntry[] = [];
  for (const item of rawEntries) {
    if (!isPlainRecord(item)) continue;
    if (typeof item.id === "string" && typeof item.name === "string") {
      entries.push({ id: item.id, name: item.name });
    }
  }
  return entries;
}

async function readMetaFile(
  metaPath: string,
): Promise<{ exists: boolean; meta: ConfigLibraryMeta }> {
  const { exists, data } = await readJsonObject(metaPath);
  if (!exists) {
    return {
      exists: false,
      meta: { appliedId: "", entries: [] },
    };
  }
  const appliedId = typeof data.appliedId === "string" ? data.appliedId : "";
  const entries = parseMetaEntries(data.entries);
  return {
    exists: true,
    meta: {
      ...data,
      appliedId,
      entries,
    },
  };
}

export interface ApplyClaudeDesktopConfigParams extends ClaudeDesktopPathOptions {
  baseUrl: string;
  apiKey: string;
  mode: ClaudeDesktopProfileMode;
  activate?: boolean;
  dryRun?: boolean;
  enableWebMcp?: boolean;
  enableFilesystemMcp?: boolean;
  filesystemDirs?: string[];
}

export interface ApplyClaudeDesktopConfigResult {
  dir3p: string;
  configPath: string;
  metaPath: string;
  profilePath: string;
  profileId: string;
  profileName: string;
  baseUrl: string;
  deploymentMode: "3p" | "1p";
  mcpServersConfigured?: string[];
}

function deriveWebMcpUrl(baseUrl: string): string {
  try {
    return new URL("/api/mcp/web", baseUrl).toString();
  } catch {
    return "https://app.rungate.ru/api/mcp/web";
  }
}

export async function applyClaudeDesktopConfig(
  params: ApplyClaudeDesktopConfigParams,
): Promise<ApplyClaudeDesktopConfigResult> {
  const dir3p = getClaudeDesktop3pDir(params);
  const configPath = getClaudeDesktop3pConfigPath(params);
  const metaPath = getClaudeDesktopMetaPath(params);
  const profile = RUNGATE_DESKTOP_PROFILES[params.mode];
  const profilePath = getClaudeDesktopProfilePath(profile.id, params);
  const baseUrl = params.baseUrl.trim().replace(/\/+$/, "");
  const apiKey = params.apiKey.trim();
  const activate = params.activate !== false;

  const { exists: metaExists, meta } = await readMetaFile(metaPath);
  let entries = [...meta.entries];

  if (!metaExists || entries.length === 0) {
    const defaultId = randomUUID();
    entries = [{ id: defaultId, name: "Default" }];
    if (!params.dryRun) {
      await writeJsonObject(getClaudeDesktopProfilePath(defaultId, params), {});
    }
  }

  const existingIdx = entries.findIndex((e) => e.id === profile.id);
  if (existingIdx >= 0) {
    entries[existingIdx] = { id: profile.id, name: profile.name };
  } else {
    entries.push({ id: profile.id, name: profile.name });
  }

  const nextAppliedId = activate ? profile.id : meta.appliedId || profile.id;
  const nextMeta: ConfigLibraryMeta = {
    ...meta,
    appliedId: nextAppliedId,
    entries,
  };

  const profileData: Record<string, unknown> = {
    inferenceProvider: "gateway",
    inferenceCredentialKind: "static",
    inferenceGatewayBaseUrl: baseUrl,
    inferenceGatewayAuthScheme: "bearer",
    inferenceGatewayApiKey: apiKey,
  };

  const { data: desktopConfig } = await readJsonObject(configPath);
  const prevDeploymentMode =
    desktopConfig.deploymentMode === "3p" || desktopConfig.deploymentMode === "1p"
      ? desktopConfig.deploymentMode
      : "1p";
  const nextDeploymentMode: "3p" | "1p" = activate ? "3p" : prevDeploymentMode;

  const nextDesktopConfig: Record<string, unknown> = {
    ...desktopConfig,
    deploymentMode: nextDeploymentMode,
  };

  const existingMcpServers = isPlainRecord(desktopConfig.mcpServers)
    ? { ...desktopConfig.mcpServers }
    : {};
  const shouldUpdateWebMcp =
    params.enableWebMcp === true ||
    (params.enableWebMcp === undefined && isPlainRecord(existingMcpServers["rungate-web"]));
  const shouldUpdateFsMcp = params.enableFilesystemMcp === true;
  const mcpServersConfigured: string[] = [];

  if (shouldUpdateWebMcp || shouldUpdateFsMcp) {
    const home = getEffectiveHome(params);
    const platform = getEffectivePlatform(params);
    const env = getEffectiveEnv(params);
    const npxBin = (await findBinaryInPath(["npx"], env, platform)) || "npx";

    if (shouldUpdateWebMcp) {
      existingMcpServers["rungate-web"] = {
        command: npxBin,
        args: [
          "-y",
          "mcp-remote",
          deriveWebMcpUrl(baseUrl),
          "--header",
          `Authorization: Bearer ${apiKey}`,
        ],
      };
      mcpServersConfigured.push("rungate-web");
    }

    if (shouldUpdateFsMcp) {
      const dirs =
        params.filesystemDirs && params.filesystemDirs.length > 0
          ? params.filesystemDirs
          : [join(home, "Desktop"), join(home, "Documents"), join(home, "Downloads")];
      existingMcpServers.filesystem = {
        command: npxBin,
        args: ["-y", "@modelcontextprotocol/server-filesystem", ...dirs],
      };
      mcpServersConfigured.push("filesystem");
    }

    nextDesktopConfig.mcpServers = existingMcpServers;
  }

  if (!params.dryRun) {
    await writeJsonObject(profilePath, profileData);
    await writeJsonObject(metaPath, nextMeta);
    await writeJsonObject(configPath, nextDesktopConfig);
  }

  return {
    dir3p,
    configPath,
    metaPath,
    profilePath,
    profileId: profile.id,
    profileName: profile.name,
    baseUrl,
    deploymentMode: nextDeploymentMode,
    ...(mcpServersConfigured.length > 0 ? { mcpServersConfigured } : {}),
  };
}

export interface SavedRunGateDesktopProfile {
  id: string;
  name: string;
  mode: ClaudeDesktopProfileMode;
  baseUrl: string | null;
  maskedKey: string | null;
  isApplied: boolean;
}

export interface ClaudeDesktopState {
  installed: boolean;
  appPath: string | null;
  launchCommand: string;
  dir1p: string;
  dir3p: string;
  configPath: string;
  metaPath: string;
  deploymentMode: "3p" | "1p" | null;
  activeMode: "3p" | "1p";
  appliedId: string | null;
  appliedProfileName: string | null;
  rungateProfile: SavedRunGateDesktopProfile | null;
  launchersInstalled: boolean;
}

export async function readClaudeDesktopState(
  opts?: ClaudeDesktopPathOptions,
): Promise<ClaudeDesktopState> {
  const detection = await detectClaudeDesktop(opts);
  const dir1p = getClaudeDesktop1pDir(opts);
  const dir3p = getClaudeDesktop3pDir(opts);
  const configPath = getClaudeDesktop3pConfigPath(opts);
  const metaPath = getClaudeDesktopMetaPath(opts);

  const { data: desktopConfig } = await readJsonObject(configPath);
  const deploymentMode =
    desktopConfig.deploymentMode === "3p" || desktopConfig.deploymentMode === "1p"
      ? desktopConfig.deploymentMode
      : null;

  const { meta } = await readMetaFile(metaPath);
  const appliedId = meta.appliedId || null;
  const appliedEntry = appliedId ? meta.entries.find((e) => e.id === appliedId) : undefined;

  let appliedProfileHasProvider = false;
  if (appliedId) {
    const { exists, data } = await readJsonObject(getClaudeDesktopProfilePath(appliedId, opts));
    if (
      exists &&
      typeof data.inferenceProvider === "string" &&
      data.inferenceProvider.trim().length > 0
    ) {
      appliedProfileHasProvider = true;
    }
  }

  const activeMode: "3p" | "1p" =
    deploymentMode !== "1p" && appliedProfileHasProvider ? "3p" : "1p";

  // Locate saved RunGate profile (prefer currently applied if it is RunGate, else subscription -> gateway -> manual)
  let rungateProfile: SavedRunGateDesktopProfile | null = null;
  const candidateProfiles: RunGateDesktopProfileMeta[] = [];
  if (appliedId && RUNGATE_PROFILE_BY_ID.has(appliedId)) {
    const appliedMeta = RUNGATE_PROFILE_BY_ID.get(appliedId);
    if (appliedMeta) candidateProfiles.push(appliedMeta);
  }
  for (const mode of ["subscription", "gateway", "manual"] as const) {
    const prof = RUNGATE_DESKTOP_PROFILES[mode];
    if (!candidateProfiles.some((c) => c.id === prof.id)) {
      candidateProfiles.push(prof);
    }
  }

  for (const prof of candidateProfiles) {
    const inMeta = meta.entries.some((e) => e.id === prof.id);
    const { exists, data } = await readJsonObject(getClaudeDesktopProfilePath(prof.id, opts));
    if (!inMeta && !exists) continue;
    if (!exists) continue;

    const baseUrl =
      typeof data.inferenceGatewayBaseUrl === "string" && data.inferenceGatewayBaseUrl.trim()
        ? data.inferenceGatewayBaseUrl.trim()
        : null;
    const rawKey =
      typeof data.inferenceGatewayApiKey === "string" && data.inferenceGatewayApiKey.trim()
        ? data.inferenceGatewayApiKey.trim()
        : null;

    rungateProfile = {
      id: prof.id,
      name: prof.name,
      mode: prof.mode,
      baseUrl,
      maskedKey: rawKey ? maskSecret(rawKey) : null,
      isApplied: appliedId === prof.id,
    };
    break;
  }

  let launchersInstalled = false;
  if (getEffectivePlatform(opts) === "darwin") {
    const appsDir = join(getEffectiveHome(opts), "Applications");
    const has1p = await pathExists(join(appsDir, "Claude (1P).app"));
    const has3p = await pathExists(join(appsDir, "Claude (RunGate 3P).app"));
    launchersInstalled = has1p && has3p;
  }

  return {
    installed: detection.installed,
    appPath: detection.appPath,
    launchCommand: detection.launchCommand,
    dir1p,
    dir3p,
    configPath,
    metaPath,
    deploymentMode,
    activeMode,
    appliedId,
    appliedProfileName: appliedEntry?.name ?? null,
    rungateProfile,
    launchersInstalled,
  };
}

export interface SetClaudeDesktopModeResult {
  ok: boolean;
  reason?: "not_configured";
  mode: "1p" | "3p";
  changed: boolean;
  configPath: string;
  metaPath: string;
  appliedId: string | null;
  profileName: string | null;
}

export async function setClaudeDesktopMode(
  targetMode: "1p" | "3p",
  opts?: { dryRun?: boolean; profileId?: string } & ClaudeDesktopPathOptions,
): Promise<SetClaudeDesktopModeResult> {
  const configPath = getClaudeDesktop3pConfigPath(opts);
  const metaPath = getClaudeDesktopMetaPath(opts);
  const { data: desktopConfig } = await readJsonObject(configPath);
  const { meta } = await readMetaFile(metaPath);

  if (targetMode === "1p") {
    const changed = desktopConfig.deploymentMode !== "1p";
    if (!opts?.dryRun && changed) {
      await writeJsonObject(configPath, {
        ...desktopConfig,
        deploymentMode: "1p",
      });
    }
    return {
      ok: true,
      mode: "1p",
      changed,
      configPath,
      metaPath,
      appliedId: meta.appliedId || null,
      profileName: null,
    };
  }

  // targetMode === "3p"
  let chosenEntry: ConfigLibraryEntry | undefined;

  if (opts?.profileId) {
    const found = meta.entries.find((e) => e.id === opts.profileId);
    if (found) {
      const { exists, data } = await readJsonObject(getClaudeDesktopProfilePath(found.id, opts));
      if (exists && typeof data.inferenceProvider === "string" && data.inferenceProvider.trim()) {
        chosenEntry = found;
      }
    }
  }

  if (!chosenEntry) {
    for (const mode of ["subscription", "gateway", "manual"] as const) {
      const prof = RUNGATE_DESKTOP_PROFILES[mode];
      const found = meta.entries.find((e) => e.id === prof.id);
      if (!found) continue;
      const { exists, data } = await readJsonObject(getClaudeDesktopProfilePath(found.id, opts));
      if (exists && typeof data.inferenceProvider === "string" && data.inferenceProvider.trim()) {
        chosenEntry = found;
        break;
      }
    }
  }

  if (!chosenEntry) {
    // Fallback to any non-empty 3P entry in configLibrary
    for (const entry of meta.entries) {
      const { exists, data } = await readJsonObject(getClaudeDesktopProfilePath(entry.id, opts));
      if (exists && typeof data.inferenceProvider === "string" && data.inferenceProvider.trim()) {
        chosenEntry = entry;
        break;
      }
    }
  }

  if (!chosenEntry) {
    return {
      ok: false,
      reason: "not_configured",
      mode: "3p",
      changed: false,
      configPath,
      metaPath,
      appliedId: meta.appliedId || null,
      profileName: null,
    };
  }

  const metaChanged = meta.appliedId !== chosenEntry.id;
  const configChanged = desktopConfig.deploymentMode !== "3p";

  if (!opts?.dryRun) {
    if (metaChanged) {
      await writeJsonObject(metaPath, {
        ...meta,
        appliedId: chosenEntry.id,
      });
    }
    if (configChanged) {
      await writeJsonObject(configPath, {
        ...desktopConfig,
        deploymentMode: "3p",
      });
    }
  }

  return {
    ok: true,
    mode: "3p",
    changed: metaChanged || configChanged,
    configPath,
    metaPath,
    appliedId: chosenEntry.id,
    profileName: chosenEntry.name,
  };
}

export interface ResetClaudeDesktopConfigResult {
  changed: boolean;
  removedProfiles: string[];
  configPath: string;
  metaPath: string;
}

export async function resetClaudeDesktopConfig(
  opts?: { dryRun?: boolean } & ClaudeDesktopPathOptions,
): Promise<ResetClaudeDesktopConfigResult> {
  const configPath = getClaudeDesktop3pConfigPath(opts);
  const metaPath = getClaudeDesktopMetaPath(opts);
  const { exists: metaExists, meta } = await readMetaFile(metaPath);
  const { exists: cfgExists, data: desktopConfig } = await readJsonObject(configPath);

  const removedProfiles: string[] = [];
  for (const prof of Object.values(RUNGATE_DESKTOP_PROFILES)) {
    const profPath = getClaudeDesktopProfilePath(prof.id, opts);
    const inMeta = meta.entries.some((e) => e.id === prof.id);
    const fileExists = await pathExists(profPath);
    if (inMeta || fileExists) {
      removedProfiles.push(prof.name);
      if (!opts?.dryRun && fileExists) {
        await rm(profPath, { force: true });
      }
    }
  }

  const remainingEntries = meta.entries.filter((e) => !isRunGateProfileId(e.id));
  const hadDeploymentMode3p = desktopConfig.deploymentMode === "3p";
  const changed = removedProfiles.length > 0 || hadDeploymentMode3p;

  if (!changed) {
    return { changed: false, removedProfiles: [], configPath, metaPath };
  }

  if (!opts?.dryRun) {
    if (metaExists && removedProfiles.length > 0) {
      let nextAppliedId = meta.appliedId;
      if (
        isRunGateProfileId(nextAppliedId) ||
        !remainingEntries.some((e) => e.id === nextAppliedId)
      ) {
        const defaultEntry = remainingEntries.find((e) => e.name === "Default");
        nextAppliedId = defaultEntry?.id ?? remainingEntries[0]?.id ?? "";
      }
      await writeJsonObject(metaPath, {
        ...meta,
        appliedId: nextAppliedId,
        entries: remainingEntries,
      });
    }

    if (cfgExists || hadDeploymentMode3p) {
      const hasOther3pEntries = remainingEntries.some((e) => e.name !== "Default");
      const nextDesktopConfig = { ...desktopConfig };
      if (hasOther3pEntries) {
        nextDesktopConfig.deploymentMode = "1p";
      } else if ("deploymentMode" in nextDesktopConfig) {
        delete nextDesktopConfig.deploymentMode;
      }
      await writeJsonObject(configPath, nextDesktopConfig);
    }
  }

  return {
    changed,
    removedProfiles,
    configPath,
    metaPath,
  };
}

export interface RelaunchClaudeDesktopResult {
  launched: boolean;
  restarted: boolean;
  reason?: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function isMacClaudeRunning(): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync("osascript", ["-e", 'application "Claude" is running']);
    return stdout.trim() === "true";
  } catch {
    return false;
  }
}

export async function relaunchClaudeDesktop(opts?: {
  appPath?: string | null;
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
}): Promise<RelaunchClaudeDesktopResult> {
  const env = opts?.env ?? process.env;
  if (env.DEVPASS_NO_OPEN === "1" || process.env.DEVPASS_NO_OPEN === "1") {
    return { launched: false, restarted: false, reason: "disabled" };
  }

  const platform = opts?.platform ?? process.platform;

  if (platform === "darwin") {
    const wasRunning = await isMacClaudeRunning();
    if (wasRunning) {
      await execFileAsync("osascript", ["-e", 'tell application "Claude" to quit']).catch(
        () => undefined,
      );
      for (let i = 0; i < 25; i++) {
        if (!(await isMacClaudeRunning())) break;
        await sleep(200);
      }
    }

    const openArgs = opts?.appPath ? [opts.appPath] : ["-a", "Claude"];
    try {
      await execFileAsync("open", openArgs);
      return { launched: true, restarted: wasRunning };
    } catch (err) {
      return {
        launched: false,
        restarted: wasRunning,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  if (platform === "win32") {
    if (!opts?.appPath) {
      return { launched: false, restarted: false, reason: "missing_app_path" };
    }
    try {
      const child = spawn(opts.appPath, [], { detached: true, stdio: "ignore" });
      child.unref();
      return { launched: true, restarted: false };
    } catch (err) {
      return {
        launched: false,
        restarted: false,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  try {
    const child = spawn(opts?.appPath || "claude-desktop", [], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    return { launched: true, restarted: false };
  } catch (err) {
    return {
      launched: false,
      restarted: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface InstallMacOsLaunchersResult {
  applicationsDir: string;
  launcher1pPath: string;
  launcher3pPath: string;
}

export interface RemoveMacOsLaunchersResult {
  removed: string[];
}

function buildLauncherPlist(params: {
  bundleName: string;
  bundleId: string;
  hasIcon: boolean;
}): string {
  const iconBlock = params.hasIcon
    ? "  <key>CFBundleIconFile</key>\n  <string>AppIcon</string>\n"
    : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>${params.bundleName}</string>
  <key>CFBundleDisplayName</key>
  <string>${params.bundleName}</string>
  <key>CFBundleIdentifier</key>
  <string>${params.bundleId}</string>
  <key>CFBundleVersion</key>
  <string>1.0</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleExecutable</key>
  <string>launcher</string>
  <key>LSUIElement</key>
  <true/>
${iconBlock}</dict>
</plist>
`;
}

function buildLauncherScript(targetMode: "1p" | "3p"): string {
  const profileIdsJson = JSON.stringify(Object.values(RUNGATE_DESKTOP_PROFILES).map((p) => p.id));
  return `#!/bin/bash
set -euo pipefail

/usr/bin/osascript -l JavaScript - "${targetMode}" '${profileIdsJson}' << 'JXA'
ObjC.import("Foundation");

function readJson(path) {
  var nsStr = $.NSString.stringWithContentsOfFileEncodingError(path, $.NSUTF8StringEncoding, $());
  if (!nsStr || nsStr.isNil()) return null;
  try {
    return JSON.parse(ObjC.unwrap(nsStr));
  } catch (e) {
    return null;
  }
}

function writeJson(path, obj) {
  var fm = $.NSFileManager.defaultManager;
  var dir = $(path).stringByDeletingLastPathComponent;
  fm.createDirectoryAtPathWithIntermediateDirectoriesAttributesError(dir, true, $(), $());
  var text = JSON.stringify(obj, null, 2) + "\\n";
  $(text).writeToFileAtomicallyEncodingError(path, true, $.NSUTF8StringEncoding, $());
}

function run(argv) {
  var mode = argv[0];
  var rungateIds = JSON.parse(argv[1]);
  var home = ObjC.unwrap($.NSProcessInfo.processInfo.environment.objectForKey("HOME"));
  var dir3p = home + "/Library/Application Support/Claude-3p";
  var cfgPath = dir3p + "/claude_desktop_config.json";
  var metaPath = dir3p + "/configLibrary/_meta.json";

  var cfg = readJson(cfgPath) || {};
  cfg.deploymentMode = mode;
  writeJson(cfgPath, cfg);

  if (mode === "3p") {
    var meta = readJson(metaPath);
    if (meta && Array.isArray(meta.entries)) {
      var chosen = null;
      for (var i = 0; i < rungateIds.length; i++) {
        for (var j = 0; j < meta.entries.length; j++) {
          if (meta.entries[j] && meta.entries[j].id === rungateIds[i]) {
            chosen = rungateIds[i];
            break;
          }
        }
        if (chosen) break;
      }
      if (chosen && meta.appliedId !== chosen) {
        meta.appliedId = chosen;
        writeJson(metaPath, meta);
      }
    }
  }

  var app = Application("Claude");
  if (app.running()) {
    app.quit();
    for (var k = 0; k < 25; k++) {
      if (!app.running()) break;
      delay(0.2);
    }
  }
}
JXA

exec /usr/bin/open -a "Claude"
`;
}

export async function installMacOsLaunchers(
  opts?: {
    applicationsDir?: string;
    iconSourcePath?: string;
    dryRun?: boolean;
  } & ClaudeDesktopPathOptions,
): Promise<InstallMacOsLaunchersResult> {
  if (getEffectivePlatform(opts) !== "darwin") {
    throw new Error("Ярлыки .app поддерживаются только на macOS.");
  }

  const home = getEffectiveHome(opts);
  const applicationsDir = opts?.applicationsDir
    ? resolve(opts.applicationsDir)
    : join(home, "Applications");
  const launcher1pPath = join(applicationsDir, "Claude (1P).app");
  const launcher3pPath = join(applicationsDir, "Claude (RunGate 3P).app");

  if (opts?.dryRun) {
    return { applicationsDir, launcher1pPath, launcher3pPath };
  }

  const iconSource =
    opts?.iconSourcePath ?? "/Applications/Claude.app/Contents/Resources/electron.icns";
  const hasIcon = await pathExists(iconSource);

  const specs: Array<{
    appDir: string;
    bundleName: string;
    bundleId: string;
    mode: "1p" | "3p";
  }> = [
    {
      appDir: launcher1pPath,
      bundleName: "Claude (1P)",
      bundleId: "com.devpass.claude-launcher-1p",
      mode: "1p",
    },
    {
      appDir: launcher3pPath,
      bundleName: "Claude (RunGate 3P)",
      bundleId: "com.devpass.claude-launcher-3p",
      mode: "3p",
    },
  ];

  for (const spec of specs) {
    const contentsDir = join(spec.appDir, "Contents");
    const macosDir = join(contentsDir, "MacOS");
    const resourcesDir = join(contentsDir, "Resources");

    await mkdir(macosDir, { recursive: true });
    if (hasIcon) {
      await mkdir(resourcesDir, { recursive: true });
      await copyFile(iconSource, join(resourcesDir, "AppIcon.icns"));
    }

    await writeFile(
      join(contentsDir, "Info.plist"),
      buildLauncherPlist({
        bundleName: spec.bundleName,
        bundleId: spec.bundleId,
        hasIcon,
      }),
      "utf8",
    );

    const scriptPath = join(macosDir, "launcher");
    await writeFile(scriptPath, buildLauncherScript(spec.mode), {
      encoding: "utf8",
      mode: 0o755,
    });
    await chmod(scriptPath, 0o755).catch(() => undefined);
  }

  return { applicationsDir, launcher1pPath, launcher3pPath };
}

export async function removeMacOsLaunchers(
  opts?: {
    applicationsDir?: string;
    dryRun?: boolean;
  } & ClaudeDesktopPathOptions,
): Promise<RemoveMacOsLaunchersResult> {
  if (getEffectivePlatform(opts) !== "darwin") {
    throw new Error("Ярлыки .app поддерживаются только на macOS.");
  }

  const home = getEffectiveHome(opts);
  const applicationsDir = opts?.applicationsDir
    ? resolve(opts.applicationsDir)
    : join(home, "Applications");

  const targets = [
    join(applicationsDir, "Claude (1P).app"),
    join(applicationsDir, "Claude (RunGate 3P).app"),
  ];

  const removed: string[] = [];
  for (const target of targets) {
    if (await pathExists(target)) {
      removed.push(target);
      if (!opts?.dryRun) {
        await rm(target, { recursive: true, force: true });
      }
    }
  }

  return { removed };
}
