import { hostname } from "node:os";
import { c } from "@devpass/cli-core";
import type { ClaudeCodeStatusResponse, ClaudeCodeWindowUsage } from "../api.js";
import { RunGateClient } from "../api.js";
import {
  applyClaudeCodeConfig,
  maskSecret,
  readClaudeCodeConfig,
  resetClaudeCodeConfig,
} from "../claude-settings.js";
import { DEFAULT_GATEWAY_BASE_URL, resolveAuthToken, resolveRungateApiUrl } from "../config.js";
import { type CommonFlags, ensureAuthenticatedClient } from "../context.js";

const DEFAULT_SUBSCRIPTION_PROXY_URL = "https://app.rungate.ru/api/claude-code/proxy";
const CLAUDE_CODE_PAGE_URL = "https://app.rungate.ru/claude-code";
const GATEWAY_PAGE_URL = "https://app.rungate.ru/gateway";

export interface ClaudeFlags extends CommonFlags {
  gateway?: boolean;
  key?: string;
  baseUrl?: string;
  noOnboarding?: boolean;
  dryRun?: boolean;
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return n.toLocaleString("ru-RU");
}

export function renderProgressBar(percent: number, width = 20): string {
  const clamped = Math.max(0, Math.min(100, percent));
  const filled = Math.round((clamped / 100) * width);
  const empty = Math.max(0, width - filled);
  const bar = `${"█".repeat(filled)}${"░".repeat(empty)}`;
  if (clamped >= 95) return c.red(bar);
  if (clamped >= 75) return c.yellow(bar);
  return c.green(bar);
}

export function formatResetCountdown(resetAt: string | null): string {
  if (!resetAt) return "запустится при первом запросе";
  const diffMs = Date.parse(resetAt) - Date.now();
  if (!Number.isFinite(diffMs) || diffMs <= 0) {
    return "обновится при следующем запросе";
  }
  const totalMins = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMins / (60 * 24));
  const hours = Math.floor((totalMins % (60 * 24)) / 60);
  const mins = totalMins % 60;
  if (days >= 1) return `сброс через ${days} дн. ${hours} ч.`;
  if (hours >= 1) return `сброс через ${hours} ч. ${mins} мин.`;
  return `сброс через ${Math.max(1, mins)} мин.`;
}

function printWindowLine(label: string, win: ClaudeCodeWindowUsage): void {
  const pct = win.percent.toFixed(1).padStart(5);
  const bar = renderProgressBar(win.percent);
  const counts = `${formatTokens(win.usedWeighted)} / ${formatTokens(win.limitWeighted)} взв.`;
  const reset = formatResetCountdown(win.resetAt);
  console.log(`  ${label.padEnd(6)} [${bar}] ${pct}%  ${c.dim(`(${counts} · ${reset})`)}`);
}

function classifyLocalMode(baseUrl: string | null): "subscription" | "gateway" | "custom" | "none" {
  if (!baseUrl) return "none";
  if (baseUrl.includes("/api/claude-code/proxy") || baseUrl.endsWith("/claude")) {
    return "subscription";
  }
  if (baseUrl.includes("api.rungate.ru")) {
    return "gateway";
  }
  return "custom";
}

function formatLocalModeLabel(mode: "subscription" | "gateway" | "custom" | "none"): string {
  switch (mode) {
    case "subscription":
      return "Подписка RunGate Claude Code";
    case "gateway":
      return "RunGate AI Gateway (по балансу)";
    case "custom":
      return "Сторонний / пользовательский URL";
    case "none":
      return "Не настроено";
  }
}

async function runClaudeSetup(flags: ClaudeFlags): Promise<void> {
  // Mode 1: Direct manual key override (--key)
  if (flags.key?.trim()) {
    const baseUrl = (
      flags.baseUrl || (flags.gateway ? DEFAULT_GATEWAY_BASE_URL : DEFAULT_SUBSCRIPTION_PROXY_URL)
    )
      .trim()
      .replace(/\/+$/, "");

    const applied = await applyClaudeCodeConfig({
      baseUrl,
      authToken: flags.key.trim(),
      skipOnboarding: flags.noOnboarding,
      dryRun: flags.dryRun,
    });

    if (flags.json) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            mode: flags.gateway ? "gateway" : "manual",
            dryRun: Boolean(flags.dryRun),
            ...applied,
          },
          null,
          2,
        ),
      );
      return;
    }

    const prefix = flags.dryRun ? `${c.yellow("[dry-run]")} ` : "";
    console.log(`${prefix}${c.green("✓")} Claude Code настроен.`);
    console.log(`  Base URL: ${c.cyan(applied.baseUrl)}`);
    console.log(`  Конфиг:   ${c.dim(applied.settingsPath)}`);
    if (applied.updatedOnboarding) {
      console.log(c.dim(`  Онбординг пропущен (${applied.statePath})`));
    }
    if (applied.removedApiKey) {
      console.log(c.dim("  Удалён конфликтующий ANTHROPIC_API_KEY из settings.json"));
    }
    console.log(`\nГотово! Запустите ${c.bold("claude")} в терминале.`);
    return;
  }

  const client = await ensureAuthenticatedClient(flags, { autoLogin: !flags.json });

  // Mode 2: Pay-as-you-go AI Gateway (--gateway)
  if (flags.gateway) {
    const gatewayInfo = await client.listGatewayKeys();
    const keyName = `Claude Code (${hostname()})`.slice(0, 50);
    const created = flags.dryRun
      ? {
          id: 0,
          name: keyName,
          secretKey: "sk-rg-live-<dry-run>",
          maskedKey: "sk-rg-live-***",
          status: "active" as const,
        }
      : await client.createGatewayKey(keyName);

    const baseUrl = (flags.baseUrl || DEFAULT_GATEWAY_BASE_URL).trim().replace(/\/+$/, "");
    const applied = await applyClaudeCodeConfig({
      baseUrl,
      authToken: created.secretKey,
      skipOnboarding: flags.noOnboarding,
      dryRun: flags.dryRun,
    });

    if (flags.json) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            mode: "gateway",
            dryRun: Boolean(flags.dryRun),
            balanceRub: gatewayInfo.balanceRub,
            discountPercent: gatewayInfo.discountPercent,
            keyId: created.id,
            maskedKey: created.maskedKey,
            ...applied,
          },
          null,
          2,
        ),
      );
      return;
    }

    const prefix = flags.dryRun ? `${c.yellow("[dry-run]")} ` : "";
    console.log(`${prefix}${c.green("✓")} Claude Code подключён к RunGate AI Gateway.`);
    console.log(
      `  Баланс:   ${c.bold(`${gatewayInfo.balanceRub.toFixed(2)} ₽`)}${
        gatewayInfo.discountPercent > 0
          ? c.green(` (скидка DevPass Pro −${gatewayInfo.discountPercent}%)`)
          : ""
      }`,
    );
    console.log(`  Ключ:     ${c.dim(created.maskedKey)}`);
    console.log(`  Base URL: ${c.cyan(applied.baseUrl)}`);
    console.log(`  Конфиг:   ${c.dim(applied.settingsPath)}`);
    if (applied.updatedOnboarding) {
      console.log(c.dim(`  Онбординг пропущен (${applied.statePath})`));
    }
    if (applied.removedApiKey) {
      console.log(c.dim("  Удалён конфликтующий ANTHROPIC_API_KEY из settings.json"));
    }
    if (gatewayInfo.balanceRub <= 0) {
      console.log(
        `\n${c.yellow("!")} На балансе AI Gateway сейчас ${gatewayInfo.balanceRub.toFixed(2)} ₽. Пополните баланс: ${c.cyan(GATEWAY_PAGE_URL)}`,
      );
    }
    console.log(`\nГотово! Запустите ${c.bold("claude")} в терминале.`);
    return;
  }

  // Mode 3: Default Claude Code Subscription
  const status = await client.getClaudeCodeStatus();
  if (!status.subscription?.active || !status.apiKey) {
    if (flags.json) {
      console.log(
        JSON.stringify(
          {
            ok: false,
            error: "no_active_subscription",
            expired: Boolean(status.subscription?.expired),
            checkoutUrl: CLAUDE_CODE_PAGE_URL,
            plans: status.plans,
          },
          null,
          2,
        ),
      );
      process.exitCode = 1;
      return;
    }

    if (status.subscription?.expired) {
      const expiredAt = new Date(status.subscription.expiresAt).toLocaleDateString("ru-RU");
      console.log(
        `${c.yellow("!")} Подписка Claude Code (${c.bold(status.subscription.planName)}) истекла ${expiredAt}.`,
      );
    } else {
      console.log(`${c.yellow("!")} У вашего аккаунта пока нет активной подписки Claude Code.`);
    }

    if (status.plans.length > 0) {
      console.log("\nДоступные тарифы:");
      for (const plan of status.plans) {
        console.log(
          `  • ${c.bold(plan.name.padEnd(8))} ${c.cyan(`${plan.priceMonthlyRub.toLocaleString("ru-RU")} ₽/мес`)} — ${plan.subtitle}`,
        );
      }
    }

    console.log(`\nОформить подписку: ${c.cyan(CLAUDE_CODE_PAGE_URL)}`);
    console.log(
      `Или подключить оплату по факту через AI Gateway: ${c.bold("npx devpass claude --gateway")}`,
    );
    process.exitCode = 1;
    return;
  }

  const baseUrl = (flags.baseUrl || status.proxyBaseUrl || DEFAULT_SUBSCRIPTION_PROXY_URL)
    .trim()
    .replace(/\/+$/, "");

  const applied = await applyClaudeCodeConfig({
    baseUrl,
    authToken: status.apiKey,
    skipOnboarding: flags.noOnboarding,
    dryRun: flags.dryRun,
  });

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          mode: "subscription",
          dryRun: Boolean(flags.dryRun),
          plan: status.subscription.planName,
          expiresAt: status.subscription.expiresAt,
          maskedKey: status.maskedKey,
          windows: status.windows,
          ...applied,
        },
        null,
        2,
      ),
    );
    return;
  }

  const prefix = flags.dryRun ? `${c.yellow("[dry-run]")} ` : "";
  const expires = new Date(status.subscription.expiresAt).toLocaleDateString("ru-RU");
  console.log(
    `${prefix}${c.green("✓")} Claude Code настроен (тариф ${c.bold(status.subscription.planName)}, до ${expires}).`,
  );
  if (status.windows) {
    console.log("");
    printWindowLine("5ч:", status.windows.window5h);
    printWindowLine("7д:", status.windows.window7d);
  }
  console.log("");
  console.log(`  Base URL: ${c.cyan(applied.baseUrl)}`);
  console.log(`  Ключ:     ${c.dim(status.maskedKey || maskSecret(status.apiKey))}`);
  console.log(`  Конфиг:   ${c.dim(applied.settingsPath)}`);
  if (applied.updatedOnboarding) {
    console.log(c.dim(`  Онбординг пропущен (${applied.statePath})`));
  }
  if (applied.removedApiKey) {
    console.log(c.dim("  Удалён конфликтующий ANTHROPIC_API_KEY из settings.json"));
  }
  console.log(`\nГотово! Запустите ${c.bold("claude")} в терминале.`);
}

async function runClaudeStatus(flags: ClaudeFlags): Promise<void> {
  const local = await readClaudeCodeConfig();
  const mode = classifyLocalMode(local.baseUrl);

  const token = await resolveAuthToken(flags.token);
  let remote: ClaudeCodeStatusResponse | null = null;
  let remoteError: string | null = null;

  if (token) {
    try {
      const client = new RunGateClient({
        baseUrl: resolveRungateApiUrl(flags.apiUrl),
        token,
      });
      remote = await client.getClaudeCodeStatus();
    } catch (err) {
      remoteError = err instanceof Error ? err.message : String(err);
    }
  }

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          local: {
            settingsPath: local.settingsPath,
            exists: local.exists,
            mode,
            baseUrl: local.baseUrl,
            maskedToken: local.authToken ? maskSecret(local.authToken) : null,
            hasApiKey: local.hasApiKey,
          },
          remote: remote
            ? {
                subscription: remote.subscription,
                windows: remote.windows,
                stats: remote.stats,
              }
            : null,
          remoteError,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(c.bold("Локальная конфигурация Claude Code"));
  console.log(
    `  Статус:   ${mode === "none" ? c.dim("Не настроено") : c.green(formatLocalModeLabel(mode))}`,
  );
  console.log(`  Конфиг:   ${c.dim(local.settingsPath)}`);
  if (local.baseUrl) {
    console.log(`  Base URL: ${c.cyan(local.baseUrl)}`);
  }
  if (local.authToken) {
    console.log(`  Токен:    ${c.dim(maskSecret(local.authToken))}`);
  }
  if (local.hasApiKey) {
    console.log(
      `  ${c.yellow("!")} Обнаружен ANTHROPIC_API_KEY в settings.json — выполните \`devpass claude\` для очистки конфликта.`,
    );
  }

  console.log("");
  if (!token) {
    console.log(c.dim("Выполните `devpass login` для просмотра лимитов подписки RunGate."));
    return;
  }

  if (remoteError) {
    console.log(`${c.yellow("!")} Не удалось загрузить статус подписки: ${remoteError}`);
    return;
  }

  if (!remote?.subscription) {
    console.log(
      `Подписка RunGate Claude Code: ${c.dim("не оформлена")} (${c.cyan(CLAUDE_CODE_PAGE_URL)})`,
    );
    return;
  }

  const sub = remote.subscription;
  const expires = new Date(sub.expiresAt).toLocaleDateString("ru-RU");
  const statusBadge = sub.active ? c.green("активна") : c.yellow("истекла");
  console.log(`${c.bold(`Подписка ${sub.planName}`)} (${statusBadge} · до ${expires})`);
  if (remote.windows) {
    printWindowLine("5ч:", remote.windows.window5h);
    printWindowLine("7д:", remote.windows.window7d);
  }
  if (remote.stats?.monthly) {
    const m = remote.stats.monthly;
    console.log(
      c.dim(
        `  За 30 дней: ${m.requests.toLocaleString("ru-RU")} запр. · ${formatTokens(m.rawTokens)} сырых токенов · кэш ${m.cacheHitRatioPercent.toFixed(1)}%`,
      ),
    );
  }
}

async function runClaudeReset(flags: ClaudeFlags): Promise<void> {
  const res = await resetClaudeCodeConfig({ dryRun: flags.dryRun });
  if (flags.json) {
    console.log(JSON.stringify({ ok: true, dryRun: Boolean(flags.dryRun), ...res }, null, 2));
    return;
  }

  if (!res.changed) {
    console.log(
      `${c.dim("•")} В ${res.settingsPath} не найдены переменные RunGate (изменений не требуется).`,
    );
    return;
  }

  const prefix = flags.dryRun ? `${c.yellow("[dry-run]")} ` : "";
  console.log(
    `${prefix}${c.green("✓")} Удалены переменные ${c.bold(res.removedKeys.join(", "))} из ${c.dim(res.settingsPath)}.`,
  );
}

async function runClaudeRegenerate(flags: ClaudeFlags): Promise<void> {
  const client = await ensureAuthenticatedClient(flags, { autoLogin: !flags.json });
  const regenerated = await client.regenerateClaudeCodeKey();
  const status = await client.getClaudeCodeStatus();

  const baseUrl = (flags.baseUrl || status.proxyBaseUrl || DEFAULT_SUBSCRIPTION_PROXY_URL)
    .trim()
    .replace(/\/+$/, "");

  const applied = await applyClaudeCodeConfig({
    baseUrl,
    authToken: regenerated.apiKey,
    skipOnboarding: flags.noOnboarding,
    dryRun: flags.dryRun,
  });

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          dryRun: Boolean(flags.dryRun),
          maskedKey: regenerated.maskedKey,
          ...applied,
        },
        null,
        2,
      ),
    );
    return;
  }

  const prefix = flags.dryRun ? `${c.yellow("[dry-run]")} ` : "";
  console.log(
    `${prefix}${c.green("✓")} Ключ подписки перевыпущен и обновлён в локальной конфигурации.`,
  );
  console.log(`  Новый ключ: ${c.dim(regenerated.maskedKey)}`);
  console.log(`  Конфиг:     ${c.dim(applied.settingsPath)}`);
}

export async function runClaudeCommand(
  subcommand: string | undefined,
  flags: ClaudeFlags,
): Promise<void> {
  switch (subcommand) {
    case undefined:
    case "setup":
    case "init":
      await runClaudeSetup(flags);
      break;

    case "status":
      await runClaudeStatus(flags);
      break;

    case "reset":
    case "off":
      await runClaudeReset(flags);
      break;

    case "regenerate":
    case "rotate":
      await runClaudeRegenerate(flags);
      break;

    default:
      throw new Error(
        `Неизвестная подкоманда \`claude ${subcommand}\`. Доступны: setup, status, reset, regenerate.`,
      );
  }
}
