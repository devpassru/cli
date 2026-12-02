import { execFile } from "node:child_process";
import { access, chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const ANTIGRAVITY_OAUTH_TOKEN_KEY = "antigravityUnifiedStateSync.oauthToken";
export const ANTIGRAVITY_AUTH_STATUS_KEY = "antigravityAuthStatus";

export interface AntigravityDeviceConfig {
  deviceKey?: string;
  apiUrl?: string;
  accountId?: string;
  updatedAt?: string;
}

export function getAntigravityDeviceConfigPath(): string {
  const xdgConfig = process.env.XDG_CONFIG_HOME;
  const baseDir = xdgConfig ? resolve(xdgConfig) : join(homedir(), ".config");
  return join(baseDir, "devpass", "antigravity.json");
}

export type AntigravityTarget = "hub" | "ide" | "cli";

export function getJetskiStandaloneTokenPath(homeDir = homedir()): string {
  return join(homeDir, ".gemini", "jetski-standalone-oauth-token");
}

export function getAntigravityCliTokenPath(homeDir = homedir()): string {
  return join(homeDir, ".gemini", "antigravity-cli", "antigravity-oauth-token");
}

export async function writeJetskiStandaloneToken(params: {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  tokenType?: string;
  authMethod?: string;
  path?: string;
}): Promise<{ path: string; previousContent: string | null }> {
  const path = params.path ?? getJetskiStandaloneTokenPath();
  let previousContent: string | null = null;
  try {
    previousContent = await readFile(path, "utf8");
  } catch {
    previousContent = null;
  }

  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const payload = {
    token: {
      access_token: params.accessToken,
      token_type: params.tokenType || "Bearer",
      refresh_token: params.refreshToken,
      expiry: params.expiresAt,
    },
    auth_method: params.authMethod || "consumer",
  };
  await writeFile(path, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await chmod(path, 0o600).catch(() => undefined);
  return { path, previousContent };
}

export async function restoreJetskiStandaloneToken(
  path: string,
  previousContent: string | null,
): Promise<void> {
  if (previousContent !== null) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, previousContent, { encoding: "utf8", mode: 0o600 });
    await chmod(path, 0o600).catch(() => undefined);
  } else {
    await rm(path, { force: true });
  }
}

export async function readAntigravityDeviceConfig(): Promise<AntigravityDeviceConfig> {
  const path = getAntigravityDeviceConfigPath();
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as AntigravityDeviceConfig) : {};
  } catch {
    return {};
  }
}

export async function writeAntigravityDeviceConfig(cfg: AntigravityDeviceConfig): Promise<string> {
  const path = getAntigravityDeviceConfigPath();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const existing = await readAntigravityDeviceConfig();
  const next = {
    ...existing,
    ...cfg,
    updatedAt: new Date().toISOString(),
  };
  await writeFile(path, `${JSON.stringify(next, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await chmod(path, 0o600).catch(() => undefined);
  return path;
}

export async function clearAntigravityDeviceConfig(): Promise<void> {
  await rm(getAntigravityDeviceConfigPath(), { force: true });
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

export function getAntigravityStateDbCandidates(
  platform = process.platform,
  target: "hub" | "ide" = "hub",
): string[] {
  const home = homedir();
  const order =
    target === "ide" ? ["Antigravity IDE", "Antigravity"] : ["Antigravity", "Antigravity IDE"];
  if (platform === "darwin") {
    return order.map((dir) =>
      join(home, "Library", "Application Support", dir, "User", "globalStorage", "state.vscdb"),
    );
  }
  if (platform === "win32") {
    const appData = process.env.APPDATA || join(home, "AppData", "Roaming");
    return order.map((dir) => join(appData, dir, "User", "globalStorage", "state.vscdb"));
  }
  const xdgConfig = process.env.XDG_CONFIG_HOME || join(home, ".config");
  return order.map((dir) => join(xdgConfig, dir, "User", "globalStorage", "state.vscdb"));
}

export async function findPrimaryAntigravityStateDb(
  platform = process.platform,
  target: "hub" | "ide" = "hub",
): Promise<string | null> {
  const candidates = getAntigravityStateDbCandidates(platform, target);
  for (const candidate of candidates) {
    if (await pathExists(candidate)) {
      return candidate;
    }
  }
  return candidates[0] ?? null;
}

export async function findOpenCodeAccountsPath(
  platform = process.platform,
): Promise<string | null> {
  const home = homedir();
  const candidates =
    platform === "win32"
      ? [
          join(
            process.env.APPDATA || join(home, "AppData", "Roaming"),
            "opencode",
            "antigravity-accounts.json",
          ),
          join(home, ".config", "opencode", "antigravity-accounts.json"),
        ]
      : [
          join(
            process.env.XDG_CONFIG_HOME || join(home, ".config"),
            "opencode",
            "antigravity-accounts.json",
          ),
        ];

  for (const candidate of candidates) {
    if (await pathExists(candidate)) {
      return candidate;
    }
  }
  return null;
}

async function runPythonSqlite(payload: {
  action: "read" | "write" | "delete";
  dbPath: string;
  key: string;
  value?: string;
}): Promise<{ ok: boolean; value?: string | null }> {
  const script = `
import json, os, sqlite3, sys
req = json.loads(sys.stdin.read())
db_path = req["dbPath"]
action = req["action"]
key = req["key"]
if action == "read":
    if not os.path.exists(db_path):
        print(json.dumps({"ok": True, "value": None}))
        sys.exit(0)
    conn = sqlite3.connect(db_path, timeout=5.0)
    try:
        row = conn.execute("SELECT value FROM ItemTable WHERE key = ?", (key,)).fetchone()
        print(json.dumps({"ok": True, "value": row[0] if row else None}))
    except sqlite3.OperationalError:
        print(json.dumps({"ok": True, "value": None}))
    finally:
        conn.close()
elif action == "write":
    os.makedirs(os.path.dirname(db_path), exist_ok=True)
    conn = sqlite3.connect(db_path, timeout=5.0)
    try:
        conn.execute("CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)")
        conn.execute("INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)", (key, req.get("value", "")))
        conn.commit()
        print(json.dumps({"ok": True}))
    finally:
        conn.close()
elif action == "delete":
    if not os.path.exists(db_path):
        print(json.dumps({"ok": True}))
        sys.exit(0)
    conn = sqlite3.connect(db_path, timeout=5.0)
    try:
        conn.execute("DELETE FROM ItemTable WHERE key = ?", (key,))
        conn.commit()
        print(json.dumps({"ok": True}))
    except sqlite3.OperationalError:
        print(json.dumps({"ok": True}))
    finally:
        conn.close()
`.trim();

  const bins = process.platform === "win32" ? ["python", "python3"] : ["python3", "python"];
  let lastErr: unknown = null;

  for (const bin of bins) {
    try {
      const { spawn } = await import("node:child_process");
      const out = await new Promise<string>((resolvePromise, rejectPromise) => {
        const child = spawn(bin, ["-c", script], {
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d: Buffer) => {
          stdout += d.toString("utf8");
        });
        child.stderr.on("data", (d: Buffer) => {
          stderr += d.toString("utf8");
        });
        child.on("error", rejectPromise);
        child.on("close", (code) => {
          if (code === 0) {
            resolvePromise(stdout.trim());
          } else {
            rejectPromise(new Error(stderr.trim() || `${bin} exited with ${code}`));
          }
        });
        child.stdin.write(JSON.stringify(payload));
        child.stdin.end();
      });
      return JSON.parse(out) as { ok: boolean; value?: string | null };
    } catch (err) {
      lastErr = err;
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error("Python sqlite3 fallback unavailable");
}

function sqlLiteral(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

async function runSqliteCli(dbPath: string, sqlCommand: string): Promise<string> {
  const { spawn } = await import("node:child_process");
  return new Promise<string>((resolvePromise, rejectPromise) => {
    const child = spawn("sqlite3", [dbPath], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    child.on("error", rejectPromise);
    child.on("close", (code) => {
      if (code === 0) {
        resolvePromise(stdout);
      } else {
        rejectPromise(new Error(stderr.trim() || `sqlite3 exited with ${code}`));
      }
    });
    child.stdin.write(`.timeout 5000\n${sqlCommand}\n`);
    child.stdin.end();
  });
}

export async function readStateValue(dbPath: string, key: string): Promise<string | null> {
  try {
    const res = await runPythonSqlite({ action: "read", dbPath, key });
    return res.value ?? null;
  } catch {
    if (!(await pathExists(dbPath))) return null;
    const out = await runSqliteCli(
      dbPath,
      `SELECT value FROM ItemTable WHERE key = ${sqlLiteral(key)} LIMIT 1;`,
    );
    const trimmed = out.replace(/\r?\n$/, "");
    return trimmed || null;
  }
}

export async function writeStateValue(dbPath: string, key: string, value: string): Promise<void> {
  try {
    await runPythonSqlite({ action: "write", dbPath, key, value });
  } catch {
    await mkdir(dirname(dbPath), { recursive: true });
    await runSqliteCli(
      dbPath,
      `CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);\nINSERT OR REPLACE INTO ItemTable (key, value) VALUES (${sqlLiteral(key)}, ${sqlLiteral(value)});`,
    );
  }
}

export async function deleteStateValue(dbPath: string, key: string): Promise<void> {
  try {
    await runPythonSqlite({ action: "delete", dbPath, key });
  } catch {
    if (!(await pathExists(dbPath))) return;
    await runSqliteCli(dbPath, `DELETE FROM ItemTable WHERE key = ${sqlLiteral(key)};`);
  }
}

async function resolveCommandInPath(cmd: string): Promise<string | null> {
  const finder = process.platform === "win32" ? "where" : "which";
  try {
    const { stdout } = await execFileAsync(finder, [cmd]);
    const firstLine = stdout.split(/\r?\n/).find((l) => l.trim().length > 0);
    return firstLine ? firstLine.trim() : null;
  } catch {
    return null;
  }
}

export async function findAntigravityExecutable(
  explicitPath?: string,
  target: AntigravityTarget = "hub",
): Promise<string | null> {
  if (explicitPath?.trim()) {
    return explicitPath.trim();
  }

  const home = homedir();
  const candidates: string[] = [];

  if (target === "cli") {
    if (process.platform === "win32") {
      const localAppData = process.env.LOCALAPPDATA || join(home, "AppData", "Local");
      candidates.push(join(localAppData, "Programs", "Antigravity", "agy.exe"));
    } else {
      candidates.push(join(home, ".local", "bin", "agy"), "/usr/local/bin/agy", "/usr/bin/agy");
    }
    for (const candidate of candidates) {
      if (await pathExists(candidate)) {
        return candidate;
      }
    }
    return (await resolveCommandInPath("agy")) ?? (await resolveCommandInPath("antigravity-cli"));
  }

  if (target === "ide") {
    if (process.platform === "darwin") {
      candidates.push(
        "/Applications/Antigravity IDE.app/Contents/MacOS/Electron",
        "/Applications/Antigravity IDE.app/Contents/MacOS/Antigravity IDE",
        join(home, "Applications", "Antigravity IDE.app", "Contents", "MacOS", "Electron"),
        join(home, "Applications", "Antigravity IDE.app", "Contents", "MacOS", "Antigravity IDE"),
      );
    } else if (process.platform === "win32") {
      const localAppData = process.env.LOCALAPPDATA || join(home, "AppData", "Local");
      const programFiles = process.env.ProgramFiles || "C:\\Program Files";
      candidates.push(
        join(localAppData, "Programs", "Antigravity IDE", "Antigravity IDE.exe"),
        join(programFiles, "Antigravity IDE", "Antigravity IDE.exe"),
      );
    } else {
      candidates.push(
        "/usr/bin/antigravity-ide",
        "/usr/local/bin/antigravity-ide",
        "/opt/Antigravity IDE/antigravity-ide",
      );
    }
    for (const candidate of candidates) {
      if (await pathExists(candidate)) {
        return candidate;
      }
    }
    return resolveCommandInPath("antigravity-ide");
  }

  if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Antigravity.app/Contents/MacOS/Electron",
      "/Applications/Antigravity.app/Contents/MacOS/Antigravity",
      join(home, "Applications", "Antigravity.app", "Contents", "MacOS", "Electron"),
      join(home, "Applications", "Antigravity.app", "Contents", "MacOS", "Antigravity"),
    );
  } else if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || join(home, "AppData", "Local");
    const programFiles = process.env.ProgramFiles || "C:\\Program Files";
    candidates.push(
      join(localAppData, "Programs", "Antigravity", "Antigravity.exe"),
      join(programFiles, "Antigravity", "Antigravity.exe"),
    );
  } else {
    candidates.push(
      "/usr/bin/antigravity",
      "/usr/local/bin/antigravity",
      "/opt/Antigravity/antigravity",
    );
  }

  for (const candidate of candidates) {
    if (await pathExists(candidate)) {
      return candidate;
    }
  }

  return (await resolveCommandInPath("antigravity")) ?? (await resolveCommandInPath("agy"));
}

export function matchAntigravityProcessLine(
  line: string,
  executablePath: string,
  selfPid = process.pid,
): number | null {
  const match = line.trim().match(/^(\d+)\s+(.+)$/);
  if (!match) return null;
  const pid = Number.parseInt(match[1] ?? "", 10);
  const command = (match[2] ?? "").trim();
  if (!Number.isFinite(pid) || pid <= 0 || pid === selfPid || !command) {
    return null;
  }

  const targets = [executablePath];
  if (
    executablePath.endsWith("/Contents/MacOS/Electron") ||
    executablePath.endsWith("/Contents/MacOS/Antigravity") ||
    executablePath.endsWith("/Contents/MacOS/Antigravity IDE")
  ) {
    const macOsDir = dirname(executablePath);
    targets.push(`${macOsDir}/Antigravity`, `${macOsDir}/Antigravity IDE`, `${macOsDir}/Electron`);
  }

  for (const target of targets) {
    if (command === target || command.startsWith(`${target} `)) {
      return pid;
    }
  }
  return null;
}

export async function findRunningAntigravityPid(executablePath: string): Promise<number | null> {
  try {
    if (process.platform === "win32") {
      const exeName = executablePath.split(/[\\/]/).pop() || "Antigravity.exe";
      const { stdout } = await execFileAsync("tasklist", [
        "/FI",
        `IMAGENAME eq ${exeName}`,
        "/FO",
        "CSV",
        "/NH",
      ]);
      for (const line of stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("INFO:")) continue;
        const cols = trimmed.split(",").map((c) => c.replace(/^"|"$/g, ""));
        const pid = Number.parseInt(cols[1] ?? "", 10);
        if (Number.isFinite(pid) && pid > 0 && pid !== process.pid) {
          return pid;
        }
      }
      return null;
    }

    const { stdout } = await execFileAsync("ps", ["-ax", "-o", "pid=,args="]);
    for (const line of stdout.split(/\r?\n/)) {
      const pid = matchAntigravityProcessLine(line, executablePath);
      if (pid !== null) {
        return pid;
      }
    }
    return null;
  } catch {
    return null;
  }
}
