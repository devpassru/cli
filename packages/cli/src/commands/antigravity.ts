import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { c } from "@devpass/cli-core";
import { ensureLocalOAuthCerts } from "../antigravity-cert.js";
import { startAntigravityOAuthRelay } from "../antigravity-relay.js";
import {
  ANTIGRAVITY_AUTH_STATUS_KEY,
  ANTIGRAVITY_OAUTH_TOKEN_KEY,
  type AntigravityTarget,
  clearAntigravityDeviceConfig,
  deleteStateValue,
  findAntigravityExecutable,
  findOpenCodeAccountsPath,
  findPrimaryAntigravityStateDb,
  findRunningAntigravityPid,
  getAntigravityCliTokenPath,
  getAntigravityDeviceConfigPath,
  getAntigravityStateDbCandidates,
  getJetskiStandaloneTokenPath,
  readAntigravityDeviceConfig,
  readStateValue,
  restoreJetskiStandaloneToken,
  writeAntigravityDeviceConfig,
  writeJetskiStandaloneToken,
  writeStateValue,
} from "../antigravity-state.js";
import { bootstrapAntigravitySession, importAntigravityWithImportToken } from "../api.js";
import { readCredentials, resolveRungateApiUrl } from "../config.js";
import { type CommonFlags, ensureAuthenticatedClient } from "../context.js";

export interface AntigravityFlags extends CommonFlags {
  key?: string;
  account?: string;
  importToken?: string;
  file?: string;
  keepSession?: boolean;
  noInject?: boolean;
  idePath?: string;
  dryRun?: boolean;
}

const ANTIGRAVITY_PAGE_URL = "https://app.rungate.ru/antigravity";

async function runPush(flags: AntigravityFlags): Promise<void> {
  const apiUrl = resolveRungateApiUrl(flags.apiUrl);
  let payload: unknown;

  if (flags.file?.trim()) {
    const rawFile = await readFile(flags.file.trim(), "utf8");
    const trimmed = rawFile.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      payload = JSON.parse(trimmed) as unknown;
    } else {
      payload = { rawPayload: trimmed };
    }
  } else {
    const stateDbPath = await findPrimaryAntigravityStateDb();
    const oauthToken = stateDbPath
      ? await readStateValue(stateDbPath, ANTIGRAVITY_OAUTH_TOKEN_KEY)
      : null;
    const authStatusRaw = stateDbPath
      ? await readStateValue(stateDbPath, ANTIGRAVITY_AUTH_STATUS_KEY)
      : null;

    if (oauthToken) {
      payload = {
        oauthToken,
        ...(authStatusRaw ? { authStatusRaw } : {}),
        verify: true,
      };
    } else {
      const openCodePath = await findOpenCodeAccountsPath();
      if (!openCodePath) {
        throw new Error(
          "Не найден локальный токен Antigravity в state.vscdb или antigravity-accounts.json. Войдите в Antigravity IDE или передайте --file <путь.json>.",
        );
      }
      const rawJson = await readFile(openCodePath, "utf8");
      const parsed = JSON.parse(rawJson) as Record<string, unknown>;
      payload = { ...parsed, verify: true };
    }
  }

  let result: {
    ok: boolean;
    accounts: Array<{ id: string; name: string; email: string }>;
    importedCount: number;
  };
  if (flags.importToken?.trim()) {
    result = await importAntigravityWithImportToken({
      baseUrl: apiUrl,
      importToken: flags.importToken.trim(),
      payload,
    });
  } else {
    const client = await ensureAuthenticatedClient(flags, { autoLogin: true });
    result = await client.importAntigravityAccounts(payload);
  }

  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  console.log(
    `${c.green("✓")} Загружено аккаунтов в RunGate Antigravity Vault: ${result.importedCount}`,
  );
  for (const acc of result.accounts) {
    console.log(`  • ${c.bold(acc.name)} ${acc.email ? c.dim(`(${acc.email})`) : ""}`);
  }
  console.log(`\nУправление на сервере: ${c.cyan(ANTIGRAVITY_PAGE_URL)}`);
}

async function resolveOrCreateDeviceKey(flags: AntigravityFlags, apiUrl: string): Promise<string> {
  if (flags.key?.trim()) {
    const key = flags.key.trim();
    await writeAntigravityDeviceConfig({
      deviceKey: key,
      apiUrl,
      ...(flags.account ? { accountId: flags.account } : {}),
    });
    return key;
  }

  const saved = await readAntigravityDeviceConfig();
  if (saved.deviceKey?.trim()) {
    return saved.deviceKey.trim();
  }

  const client = await ensureAuthenticatedClient(flags, { autoLogin: !flags.json });
  const overview = await client.getAntigravityOverview();
  const hasAccount = Boolean(
    overview.assignedAccount || (overview.accounts && overview.accounts.length > 0),
  );
  if (!hasAccount) {
    throw new Error(
      `У вас нет активной подписки или выделенного аккаунта Antigravity. Оформите доступ на ${ANTIGRAVITY_PAGE_URL}`,
    );
  }

  const deviceName = hostname() || "Device";
  const created = await client.createAntigravityKey({
    name: deviceName,
    accountId: flags.account ?? null,
  });

  await writeAntigravityDeviceConfig({
    deviceKey: created.apiKey,
    apiUrl,
    ...(flags.account ? { accountId: flags.account } : {}),
  });

  if (!flags.json) {
    console.log(
      `${c.green("✓")} Создан ключ устройства ${c.bold(created.key.name)} (${c.dim(created.key.keyPrefix)})`,
    );
  }

  return created.apiKey;
}

const TARGET_LABELS: Record<AntigravityTarget, string> = {
  hub: "Antigravity",
  ide: "Antigravity IDE",
  cli: "Antigravity CLI (agy)",
};

async function runTargetWithRelay(
  target: AntigravityTarget,
  flags: AntigravityFlags,
  extraArgs: string[] = [],
): Promise<void> {
  const label = TARGET_LABELS[target];
  let executable: string | null = null;
  if (!flags.dryRun) {
    executable = await findAntigravityExecutable(flags.idePath, target);
    if (!executable) {
      throw new Error(
        `Не найден исполняемый файл ${label}. Установите ${label} или передайте --ide-path <путь>.`,
      );
    }
    if (target !== "cli") {
      const runningPid = await findRunningAntigravityPid(executable);
      if (runningPid !== null) {
        throw new Error(
          `${label} уже запущен (PID ${runningPid}). Полностью закройте приложение (Cmd+Q) перед запуском "devpass antigravity${target === "ide" ? " ide" : ""}".`,
        );
      }
    }
  }

  const apiUrl = resolveRungateApiUrl(flags.apiUrl);
  const deviceKey = await resolveOrCreateDeviceKey(flags, apiUrl);
  const [savedCfg, creds] = await Promise.all([
    readAntigravityDeviceConfig(),
    readCredentials().catch(() => ({ email: undefined })),
  ]);
  const accountId = flags.account?.trim() || savedCfg.accountId;

  const session = await bootstrapAntigravitySession({
    baseUrl: apiUrl,
    deviceKey,
    accountId,
  });

  const devpassEmail = creds.email?.trim() || "rungate@rungate.ru";
  const certs = await ensureLocalOAuthCerts();
  const relay = await startAntigravityOAuthRelay({
    apiUrl,
    deviceKey,
    leafCertPem: certs.leafCertPem,
    leafKeyPem: certs.leafKeyPem,
    accountId,
    userInfo: {
      id: session.accountId || "rungate-antigravity",
      email: devpassEmail,
      name: "RunGate",
    },
  });

  const stateDbPath =
    target === "cli"
      ? null
      : await findPrimaryAntigravityStateDb(process.platform, target === "ide" ? "ide" : "hub");
  let injectedStateDb = false;
  let injectedFileToken: { path: string; previousContent: string | null } | null = null;

  if (!flags.noInject) {
    if (stateDbPath) {
      await writeStateValue(
        stateDbPath,
        ANTIGRAVITY_OAUTH_TOKEN_KEY,
        session.oauthTokenProtoBase64,
      );
      if (session.authStatus) {
        await writeStateValue(
          stateDbPath,
          ANTIGRAVITY_AUTH_STATUS_KEY,
          JSON.stringify(session.authStatus),
        );
      }
      injectedStateDb = true;
    }

    if (target === "hub" || target === "cli") {
      injectedFileToken = await writeJetskiStandaloneToken({
        accessToken: session.accessToken,
        refreshToken: session.surrogateRefreshToken,
        expiresAt: session.expiresAt,
        tokenType: session.tokenType,
        path: target === "cli" ? getAntigravityCliTokenPath() : getJetskiStandaloneTokenPath(),
      });
    }
  }

  const cleanupSession = async () => {
    await relay.close().catch(() => undefined);
    if (!flags.keepSession) {
      if (injectedStateDb && stateDbPath) {
        await deleteStateValue(stateDbPath, ANTIGRAVITY_OAUTH_TOKEN_KEY).catch(() => undefined);
      }
      if (injectedFileToken) {
        await restoreJetskiStandaloneToken(
          injectedFileToken.path,
          injectedFileToken.previousContent,
        ).catch(() => undefined);
      }
    }
  };

  if (flags.dryRun) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          target,
          accountName: session.accountName,
          email: session.email,
          expiresAt: session.expiresAt,
          relayProxyUrl: relay.proxyUrl,
          caBundlePath: certs.caBundlePath,
          stateDbPath,
          fileTokenPath: injectedFileToken?.path ?? null,
        },
        null,
        2,
      ),
    );
    await cleanupSession();
    return;
  }

  if (!executable) {
    await cleanupSession();
    throw new Error(
      `Не найден исполняемый файл ${label}. Установите ${label} или передайте --ide-path <путь>.`,
    );
  }

  const noProxy = [
    process.env.NO_PROXY,
    "localhost",
    "127.0.0.1",
    "::1",
    "app.rungate.ru",
    "id.devpass.ru",
  ]
    .filter(Boolean)
    .join(",");

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HTTPS_PROXY: relay.proxyUrl,
    https_proxy: relay.proxyUrl,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    SSL_CERT_FILE: certs.caBundlePath,
    NODE_EXTRA_CA_CERTS: certs.caCertPath,
    ...(!flags.noInject && (target === "hub" || target === "cli")
      ? { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true" }
      : {}),
  };

  console.log(
    `${c.green("✓")} Сессия ${c.bold(session.accountName)} ${session.email ? c.dim(`(${session.email})`) : ""} подготовлена (access_token до ${new Date(session.expiresAt).toLocaleTimeString("ru-RU")})`,
  );
  console.log(
    `${c.dim("•")} Локальный OAuth-релей: ${c.cyan(relay.proxyUrl)} ${c.dim("(перехватывает oauth2.googleapis.com и www.googleapis.com/oauth2/v2/userinfo)")}`,
  );
  console.log(`${c.dim("•")} Запуск ${label}... (Ctrl+C для остановки)\n`);

  const exitCode = await new Promise<number>((resolveExit) => {
    const child = spawn(executable, extraArgs, {
      env: childEnv,
      stdio: "inherit",
    });

    const handleSignal = () => {
      if (!child.killed) {
        child.kill("SIGTERM");
      }
    };
    process.once("SIGINT", handleSignal);
    process.once("SIGTERM", handleSignal);

    child.on("exit", (code) => {
      process.removeListener("SIGINT", handleSignal);
      process.removeListener("SIGTERM", handleSignal);
      resolveExit(code ?? 0);
    });
    child.on("error", () => {
      process.removeListener("SIGINT", handleSignal);
      process.removeListener("SIGTERM", handleSignal);
      resolveExit(1);
    });
  });

  await cleanupSession();
  console.log(
    `\n${c.green("✓")} ${label} закрыт, OAuth-релей остановлен${(injectedStateDb || injectedFileToken) && !flags.keepSession ? ", локальный access_token очищен" : ""}.`,
  );
  if (exitCode !== 0) {
    process.exitCode = exitCode;
  }
}

async function runStatus(flags: AntigravityFlags): Promise<void> {
  const cfg = await readAntigravityDeviceConfig();
  const stateDbPath = await findPrimaryAntigravityStateDb();
  const hasLocalToken = stateDbPath
    ? Boolean(await readStateValue(stateDbPath, ANTIGRAVITY_OAUTH_TOKEN_KEY))
    : false;

  let overview: unknown = null;
  try {
    const client = await ensureAuthenticatedClient(flags, { autoLogin: false });
    overview = await client.getAntigravityOverview();
  } catch {
    // Optional if not logged into devpass CLI
  }

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          configPath: getAntigravityDeviceConfigPath(),
          hasDeviceKey: Boolean(cfg.deviceKey),
          stateDbPath,
          hasLocalOAuthToken: hasLocalToken,
          overview,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(`${c.bold("Antigravity Vault — статус устройства")}\n`);
  console.log(
    `  Ключ устройства: ${cfg.deviceKey ? `${c.green("настроен")} (${cfg.deviceKey.slice(0, 14)}…)` : c.yellow("не настроен")}`,
  );
  console.log(`  state.vscdb:     ${stateDbPath || c.dim("не найден")}`);
  console.log(
    `  Локальный токен: ${hasLocalToken ? c.yellow("присутствует в state.vscdb") : c.green("отсутствует (чисто)")}`,
  );

  if (overview && typeof overview === "object") {
    const ov = overview as {
      accounts: Array<{ name: string; email: string; status: string; isDefault: boolean }>;
      sniProxyHost: string | null;
    };
    console.log(
      `  SNI-прокси:      ${ov.sniProxyHost ? c.green(ov.sniProxyHost) : c.dim("отключён")}`,
    );
    console.log(`\n  Аккаунты в сейфе (${ov.accounts.length}):`);
    for (const acc of ov.accounts) {
      const tag = acc.isDefault ? c.cyan(" [основной]") : "";
      console.log(
        `    • ${acc.name} ${acc.email ? c.dim(`(${acc.email})`) : ""} — ${acc.status}${tag}`,
      );
    }
  }
}

async function runLogout(flags: AntigravityFlags): Promise<void> {
  await clearAntigravityDeviceConfig();
  for (const dbPath of getAntigravityStateDbCandidates()) {
    await deleteStateValue(dbPath, ANTIGRAVITY_OAUTH_TOKEN_KEY).catch(() => undefined);
  }
  await restoreJetskiStandaloneToken(getJetskiStandaloneTokenPath(), null).catch(() => undefined);
  await restoreJetskiStandaloneToken(getAntigravityCliTokenPath(), null).catch(() => undefined);

  if (flags.json) {
    console.log(JSON.stringify({ ok: true, cleared: true }, null, 2));
    return;
  }

  console.log(
    `${c.green("✓")} Ключ устройства и локальная сессия Antigravity удалены с этого компьютера.`,
  );
}

export async function runAntigravityCommand(
  args: string[],
  flags: AntigravityFlags,
): Promise<void> {
  const sub = (args[0] || "run").toLowerCase();

  switch (sub) {
    case "push":
      await runPush(flags);
      break;
    case "status":
      await runStatus(flags);
      break;
    case "logout":
    case "reset":
      await runLogout(flags);
      break;
    case "run":
    case "start":
    case "hub":
      await runTargetWithRelay("hub", flags);
      break;
    case "ide":
      await runTargetWithRelay("ide", flags);
      break;
    case "cli":
      await runTargetWithRelay("cli", flags, args.slice(1));
      break;
    default:
      throw new Error(
        `Неизвестная подкоманда antigravity: "${sub}". Доступны: hub, ide, cli, push, status, logout.`,
      );
  }
}
