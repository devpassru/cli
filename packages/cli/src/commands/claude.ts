import { hostname } from "node:os";
import { c } from "@devpass/cli-core";
import type { ClaudeCodeStatusResponse, ClaudeCodeWindowUsage } from "../api.js";
import { RunGateClient } from "../api.js";
import {
  type ApplyClaudeDesktopConfigResult,
  applyClaudeDesktopConfig,
  type ClaudeCliDetection,
  type ClaudeDesktopDetection,
  type ClaudeDesktopProfileMode,
  detectClaudeCli,
  detectClaudeDesktop,
  installMacOsLaunchers,
  readClaudeDesktopState,
  relaunchClaudeDesktop,
  removeMacOsLaunchers,
  resetClaudeDesktopConfig,
  setClaudeDesktopMode,
} from "../claude-desktop.js";
import {
  type ApplyClaudeCodeConfigResult,
  applyClaudeCodeConfig,
  maskSecret,
  readClaudeCodeConfig,
  resetClaudeCodeConfig,
} from "../claude-settings.js";
import { DEFAULT_GATEWAY_BASE_URL, resolveAuthToken, resolveRungateApiUrl } from "../config.js";
import { type CommonFlags, ensureAuthenticatedClient } from "../context.js";
import { isInteractiveTty, promptMultiSelect, promptSelect } from "../prompts.js";

const DEFAULT_SUBSCRIPTION_PROXY_URL = "https://app.rungate.ru/api/claude-code/proxy";
const CLAUDE_CODE_PAGE_URL = "https://app.rungate.ru/claude-code";
const GATEWAY_PAGE_URL = "https://app.rungate.ru/gateway";

export interface ClaudeFlags extends CommonFlags {
  gateway?: boolean;
  key?: string;
  baseUrl?: string;
  noOnboarding?: boolean;
  noStatusline?: boolean;
  dryRun?: boolean;
  cli?: boolean;
  desktop?: boolean;
  all?: boolean;
  open?: boolean;
  noOpen?: boolean;
  yes?: boolean;
}

interface SetupTargets {
  cli: boolean;
  desktop: boolean;
  cliInfo: ClaudeCliDetection;
  desktopInfo: ClaudeDesktopDetection;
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

async function resolveSetupTargets(flags: ClaudeFlags): Promise<SetupTargets | null> {
  const [cliInfo, desktopInfo] = await Promise.all([detectClaudeCli(), detectClaudeDesktop()]);

  if (flags.all || (flags.cli && flags.desktop)) {
    return { cli: true, desktop: true, cliInfo, desktopInfo };
  }
  if (flags.desktop) {
    return { cli: false, desktop: true, cliInfo, desktopInfo };
  }
  if (flags.cli) {
    return { cli: true, desktop: false, cliInfo, desktopInfo };
  }

  if (!flags.json && !flags.yes && isInteractiveTty() && desktopInfo.installed) {
    type Choice = "both" | "desktop" | "cli";
    const defaultIndex = cliInfo.installed ? 0 : 1;
    const choice = await promptSelect<Choice>({
      title: "Что настроить для RunGate?",
      defaultIndex,
      choices: [
        {
          value: "both",
          label: "Claude Code CLI + Claude Desktop (3P)",
          description: "~/.claude/settings.json и Claude Desktop через RunGate",
        },
        {
          value: "desktop",
          label: "Только Claude Desktop (3P)",
          description: cliInfo.installed
            ? "Не изменять настройки терминального CLI"
            : "Рекомендуется: CLI `claude` не найден, установлен Claude Desktop",
        },
        {
          value: "cli",
          label: "Только Claude Code CLI (~/.claude/settings.json)",
          description: "Для терминала (claude)",
        },
      ],
    });
    if (!choice) {
      return null;
    }
    return {
      cli: choice === "both" || choice === "cli",
      desktop: choice === "both" || choice === "desktop",
      cliInfo,
      desktopInfo,
    };
  }

  return { cli: true, desktop: false, cliInfo, desktopInfo };
}

async function applyTargets(params: {
  targets: SetupTargets;
  baseUrl: string;
  apiKey: string;
  desktopMode: ClaudeDesktopProfileMode;
  flags: ClaudeFlags;
}): Promise<{
  cliResult: ApplyClaudeCodeConfigResult | null;
  desktopResult: ApplyClaudeDesktopConfigResult | null;
}> {
  const cliResult = params.targets.cli
    ? await applyClaudeCodeConfig({
        baseUrl: params.baseUrl,
        authToken: params.apiKey,
        skipOnboarding: params.flags.noOnboarding,
        skipStatusLine: params.flags.noStatusline,
        dryRun: params.flags.dryRun,
      })
    : null;

  let enableWebMcp = true;
  let enableFilesystemMcp = false;
  if (params.targets.desktop && isInteractiveTty() && !params.flags.json && !params.flags.yes) {
    const selectedMcp = await promptMultiSelect<"web" | "filesystem">({
      title: "Дополнительные возможности для Claude Desktop (3P) через MCP:",
      choices: [
        {
          value: "web",
          label: "Поиск в интернете и чтение сайтов (RunGate Web MCP)",
          description: "бесплатно через сервер RunGate, без сторонних ключей",
          checked: true,
        },
        {
          value: "filesystem",
          label: "Доступ к файлам на ПК (домашняя папка ~)",
          description: "локальный @modelcontextprotocol/server-filesystem",
          checked: false,
        },
      ],
    });
    if (selectedMcp) {
      enableWebMcp = selectedMcp.includes("web");
      enableFilesystemMcp = selectedMcp.includes("filesystem");
    }
  }

  const desktopResult = params.targets.desktop
    ? await applyClaudeDesktopConfig({
        baseUrl: params.baseUrl,
        apiKey: params.apiKey,
        mode: params.desktopMode,
        activate: true,
        dryRun: params.flags.dryRun,
        enableWebMcp,
        enableFilesystemMcp,
      })
    : null;

  return { cliResult, desktopResult };
}

async function printPostSetupDetails(params: {
  targets: SetupTargets;
  cliResult: ApplyClaudeCodeConfigResult | null;
  desktopResult: ApplyClaudeDesktopConfigResult | null;
  flags: ClaudeFlags;
}): Promise<void> {
  const { targets, cliResult, desktopResult, flags } = params;

  if (cliResult) {
    console.log(`  CLI конфиг: ${c.dim(cliResult.settingsPath)}`);
    if (cliResult.updatedStatusLine && cliResult.statusLinePath) {
      console.log(c.dim(`  Статус-бар 5ч/7д: ${cliResult.statusLinePath}`));
    }
    if (cliResult.updatedOnboarding) {
      console.log(c.dim(`  Онбординг пропущен (${cliResult.statePath})`));
    }
    if (cliResult.removedApiKey) {
      console.log(c.dim("  Удалён конфликтующий ANTHROPIC_API_KEY из settings.json"));
    }
  }

  if (desktopResult) {
    console.log(
      `  Desktop 3P: ${c.dim(desktopResult.configPath)} (${c.cyan(desktopResult.profileName)})`,
    );
    console.log(`  Профиль:    ${c.dim(desktopResult.profilePath)}`);
    if (desktopResult.mcpServersConfigured && desktopResult.mcpServersConfigured.length > 0) {
      console.log(`  MCP 3P:     ${c.green(desktopResult.mcpServersConfigured.join(", "))}`);
    }
  }

  let shouldOpenDesktop = Boolean(flags.open);
  if (
    desktopResult &&
    !shouldOpenDesktop &&
    !flags.dryRun &&
    !flags.json &&
    !flags.yes &&
    isInteractiveTty()
  ) {
    const launchChoice = await promptSelect<"open" | "later">({
      title: "Запустить (или перезапустить) Claude Desktop сейчас?",
      choices: [
        {
          value: "open",
          label: "Да, открыть Claude Desktop в режиме RunGate 3P",
          description: "перезапустит приложение, чтобы сразу подхватить профиль и MCP",
        },
        {
          value: "later",
          label: "Нет, открою позже вручную",
        },
      ],
    });
    shouldOpenDesktop = launchChoice === "open";
  }

  if (desktopResult && shouldOpenDesktop && !flags.dryRun) {
    const launchRes = await relaunchClaudeDesktop({ appPath: targets.desktopInfo.appPath });
    if (launchRes.launched) {
      console.log(
        `\n${c.green("✓")} ${
          launchRes.restarted
            ? "Claude Desktop перезапущен в режиме RunGate 3P."
            : "Claude Desktop запущен в режиме RunGate 3P."
        }`,
      );
    } else {
      console.log(
        `\nГотово! Запустите Claude Desktop: ${c.bold(targets.desktopInfo.launchCommand)}`,
      );
    }
  } else if (cliResult && desktopResult) {
    if (targets.cliInfo.installed) {
      console.log(
        `\nГотово! Запустите ${c.bold("claude")} в терминале или откройте Claude Desktop: ${c.bold(targets.desktopInfo.launchCommand)}`,
      );
    } else {
      console.log(
        `\nГотово! Откройте Claude Desktop: ${c.bold(targets.desktopInfo.launchCommand)}`,
      );
      console.log(
        c.dim(
          "  (Команда `claude` в терминале не найдена; установка CLI: curl -fsSL https://claude.ai/install.sh | bash)",
        ),
      );
    }
  } else if (desktopResult) {
    console.log(`\nГотово! Запустите Claude Desktop: ${c.bold(targets.desktopInfo.launchCommand)}`);
  } else if (cliResult) {
    if (targets.cliInfo.installed) {
      console.log(`\nГотово! Запустите ${c.bold("claude")} в терминале.`);
    } else {
      console.log(
        `\n${c.yellow("!")} Конфиг CLI сохранён, но команда ${c.bold("claude")} не найдена в PATH.`,
      );
      console.log(
        `  Установить CLI: ${c.cyan("curl -fsSL https://claude.ai/install.sh | bash")} ${c.dim("или")} ${c.cyan("npm i -g @anthropic-ai/claude-code")}`,
      );
      if (targets.desktopInfo.installed) {
        console.log(
          `  Для приложения Claude Desktop выполните: ${c.bold("npx devpass claude desktop")}`,
        );
      }
    }
  }

  if (desktopResult) {
    console.log(
      c.dim(
        `  Переключение 1P ↔ 3P: ${c.bold("devpass claude desktop 1p")} / ${c.bold("3p")} / ${c.bold("toggle")}`,
      ),
    );
    if (process.platform === "darwin") {
      const desktopState = await readClaudeDesktopState().catch(() => null);
      if (!desktopState?.launchersInstalled) {
        console.log(
          c.dim(
            `  Отдельные ярлыки для Spotlight/Dock: ${c.bold("devpass claude desktop launchers")}`,
          ),
        );
      }
    }
  }
}

async function runClaudeSetup(flags: ClaudeFlags): Promise<void> {
  const targets = await resolveSetupTargets(flags);
  if (!targets) {
    console.log(c.dim("Настройка отменена."));
    return;
  }

  // Mode 1: Direct manual key override (--key)
  if (flags.key?.trim()) {
    const baseUrl = (
      flags.baseUrl || (flags.gateway ? DEFAULT_GATEWAY_BASE_URL : DEFAULT_SUBSCRIPTION_PROXY_URL)
    )
      .trim()
      .replace(/\/+$/, "");

    const { cliResult, desktopResult } = await applyTargets({
      targets,
      baseUrl,
      apiKey: flags.key.trim(),
      desktopMode: flags.gateway ? "gateway" : "manual",
      flags,
    });

    if (flags.json) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            mode: flags.gateway ? "gateway" : "manual",
            dryRun: Boolean(flags.dryRun),
            targets: [...(cliResult ? ["cli"] : []), ...(desktopResult ? ["desktop"] : [])],
            ...(cliResult ?? {}),
            ...(desktopResult ? { desktop: desktopResult, baseUrl: desktopResult.baseUrl } : {}),
          },
          null,
          2,
        ),
      );
      return;
    }

    const prefix = flags.dryRun ? `${c.yellow("[dry-run]")} ` : "";
    const subject =
      cliResult && desktopResult
        ? "Claude Code CLI и Claude Desktop (3P)"
        : desktopResult
          ? "Claude Desktop (3P)"
          : "Claude Code";
    console.log(`${prefix}${c.green("✓")} ${subject} настроен.`);
    console.log(`  Base URL: ${c.cyan(baseUrl)}`);
    await printPostSetupDetails({ targets, cliResult, desktopResult, flags });
    return;
  }

  const client = await ensureAuthenticatedClient(flags, { autoLogin: !flags.json });

  // Mode 2: Pay-as-you-go AI Gateway (--gateway)
  if (flags.gateway) {
    const gatewayInfo = await client.listGatewayKeys();
    const keyLabel = targets.desktop && !targets.cli ? "Claude Desktop" : "Claude Code";
    const keyName = `${keyLabel} (${hostname()})`.slice(0, 50);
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
    const { cliResult, desktopResult } = await applyTargets({
      targets,
      baseUrl,
      apiKey: created.secretKey,
      desktopMode: "gateway",
      flags,
    });

    if (flags.json) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            mode: "gateway",
            dryRun: Boolean(flags.dryRun),
            targets: [...(cliResult ? ["cli"] : []), ...(desktopResult ? ["desktop"] : [])],
            balanceRub: gatewayInfo.balanceRub,
            discountPercent: gatewayInfo.discountPercent,
            keyId: created.id,
            maskedKey: created.maskedKey,
            ...(cliResult ?? {}),
            ...(desktopResult ? { desktop: desktopResult, baseUrl: desktopResult.baseUrl } : {}),
          },
          null,
          2,
        ),
      );
      return;
    }

    const prefix = flags.dryRun ? `${c.yellow("[dry-run]")} ` : "";
    const subject =
      cliResult && desktopResult
        ? "Claude Code CLI и Claude Desktop (3P)"
        : desktopResult
          ? "Claude Desktop (3P)"
          : "Claude Code";
    console.log(`${prefix}${c.green("✓")} ${subject} подключён к RunGate AI Gateway.`);
    console.log(
      `  Баланс:   ${c.bold(`${gatewayInfo.balanceRub.toFixed(2)} ₽`)}${
        gatewayInfo.discountPercent > 0
          ? c.green(` (скидка DevPass Pro −${gatewayInfo.discountPercent}%)`)
          : ""
      }`,
    );
    console.log(`  Ключ:     ${c.dim(created.maskedKey)}`);
    console.log(`  Base URL: ${c.cyan(baseUrl)}`);
    await printPostSetupDetails({ targets, cliResult, desktopResult, flags });
    if (gatewayInfo.balanceRub <= 0) {
      console.log(
        `\n${c.yellow("!")} На балансе AI Gateway сейчас ${gatewayInfo.balanceRub.toFixed(2)} ₽. Пополните баланс: ${c.cyan(GATEWAY_PAGE_URL)}`,
      );
    }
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

    const gatewayCmd =
      targets.desktop && !targets.cli
        ? "npx devpass claude desktop --gateway"
        : "npx devpass claude --gateway";
    console.log(`\nОформить подписку: ${c.cyan(CLAUDE_CODE_PAGE_URL)}`);
    console.log(`Или подключить оплату по факту через AI Gateway: ${c.bold(gatewayCmd)}`);
    process.exitCode = 1;
    return;
  }

  const baseUrl = (flags.baseUrl || status.proxyBaseUrl || DEFAULT_SUBSCRIPTION_PROXY_URL)
    .trim()
    .replace(/\/+$/, "");

  const { cliResult, desktopResult } = await applyTargets({
    targets,
    baseUrl,
    apiKey: status.apiKey,
    desktopMode: "subscription",
    flags,
  });

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          mode: "subscription",
          dryRun: Boolean(flags.dryRun),
          targets: [...(cliResult ? ["cli"] : []), ...(desktopResult ? ["desktop"] : [])],
          plan: status.subscription.planName,
          expiresAt: status.subscription.expiresAt,
          maskedKey: status.maskedKey,
          windows: status.windows,
          ...(cliResult ?? {}),
          ...(desktopResult ? { desktop: desktopResult, baseUrl: desktopResult.baseUrl } : {}),
        },
        null,
        2,
      ),
    );
    return;
  }

  const prefix = flags.dryRun ? `${c.yellow("[dry-run]")} ` : "";
  const expires = new Date(status.subscription.expiresAt).toLocaleDateString("ru-RU");
  const subject =
    cliResult && desktopResult
      ? "Claude Code CLI и Claude Desktop (3P)"
      : desktopResult
        ? "Claude Desktop (3P)"
        : "Claude Code";
  console.log(
    `${prefix}${c.green("✓")} ${subject} настроен (тариф ${c.bold(status.subscription.planName)}, до ${expires}).`,
  );
  if (status.windows) {
    console.log("");
    printWindowLine("5ч:", status.windows.window5h);
    printWindowLine("7д:", status.windows.window7d);
  }
  console.log("");
  console.log(`  Base URL: ${c.cyan(baseUrl)}`);
  console.log(`  Ключ:     ${c.dim(status.maskedKey || maskSecret(status.apiKey))}`);
  await printPostSetupDetails({ targets, cliResult, desktopResult, flags });
}

function formatDesktopModeLabel(state: Awaited<ReturnType<typeof readClaudeDesktopState>>): string {
  if (state.activeMode === "3p") {
    if (state.rungateProfile?.isApplied) {
      return c.green(`3P (${state.rungateProfile.name})`);
    }
    return c.green(`3P (${state.appliedProfileName || "сторонний шлюз"})`);
  }
  return c.cyan("1P (обычный Claude / claude.ai)");
}

async function printDesktopStatusBlock(
  state: Awaited<ReturnType<typeof readClaudeDesktopState>>,
): Promise<void> {
  console.log(c.bold("Claude Desktop"));
  console.log(
    `  Приложение: ${state.installed ? c.green(state.appPath || "Установлено") : c.dim("Не найдено")}`,
  );
  console.log(`  Режим:      ${formatDesktopModeLabel(state)}`);
  console.log(`  Конфиг 3P:  ${c.dim(state.configPath)}`);
  if (state.rungateProfile) {
    console.log(`  Профиль:    ${state.rungateProfile.name}`);
    if (state.rungateProfile.baseUrl) {
      console.log(`  Base URL:   ${c.cyan(state.rungateProfile.baseUrl)}`);
    }
    if (state.rungateProfile.maskedKey) {
      console.log(`  Ключ:       ${c.dim(state.rungateProfile.maskedKey)}`);
    }
  } else {
    console.log(
      `  Профиль:    ${c.dim("не настроен")} ${c.dim("(настроить: npx devpass claude desktop)")}`,
    );
  }
  if (process.platform === "darwin") {
    console.log(
      `  Ярлыки:     ${
        state.launchersInstalled
          ? c.green("установлены в ~/Applications")
          : c.dim("не установлены (devpass claude desktop launchers)")
      }`,
    );
  }
}

async function runClaudeStatus(flags: ClaudeFlags): Promise<void> {
  const [local, desktopState, cliInfo] = await Promise.all([
    readClaudeCodeConfig(),
    readClaudeDesktopState(),
    detectClaudeCli(),
  ]);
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
            installed: cliInfo.installed,
            binPath: cliInfo.path,
            settingsPath: local.settingsPath,
            exists: local.exists,
            mode,
            baseUrl: local.baseUrl,
            maskedToken: local.authToken ? maskSecret(local.authToken) : null,
            hasApiKey: local.hasApiKey,
          },
          desktop: desktopState,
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

  console.log(c.bold("Локальная конфигурация Claude Code CLI"));
  console.log(
    `  CLI:      ${cliInfo.installed ? c.green(cliInfo.path || "установлен") : c.dim("не найден в PATH")}`,
  );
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
  await printDesktopStatusBlock(desktopState);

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
  const resetDesktopToo = Boolean(flags.desktop || flags.all);
  const cliOnly = !flags.desktop || Boolean(flags.cli || flags.all);

  const cliRes = cliOnly ? await resetClaudeCodeConfig({ dryRun: flags.dryRun }) : null;
  const desktopRes = resetDesktopToo
    ? await resetClaudeDesktopConfig({ dryRun: flags.dryRun })
    : null;

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          dryRun: Boolean(flags.dryRun),
          ...(cliRes ?? {}),
          ...(desktopRes ? { desktop: desktopRes } : {}),
        },
        null,
        2,
      ),
    );
    return;
  }

  const prefix = flags.dryRun ? `${c.yellow("[dry-run]")} ` : "";
  if (cliRes) {
    if (!cliRes.changed) {
      console.log(
        `${c.dim("•")} В ${cliRes.settingsPath} не найдены переменные RunGate (изменений не требуется).`,
      );
    } else {
      console.log(
        `${prefix}${c.green("✓")} Удалены переменные ${c.bold(cliRes.removedKeys.join(", "))} из ${c.dim(cliRes.settingsPath)}.`,
      );
    }
  }

  if (desktopRes) {
    if (!desktopRes.changed) {
      console.log(`${c.dim("•")} В конфигурации Claude Desktop 3P профили RunGate не найдены.`);
    } else {
      console.log(
        `${prefix}${c.green("✓")} Настройки RunGate удалены из Claude Desktop 3P (${c.dim(desktopRes.configPath)}).`,
      );
    }
  } else {
    const desktopState = await readClaudeDesktopState().catch(() => null);
    if (desktopState?.rungateProfile) {
      console.log(
        c.dim(
          `  Для сброса Claude Desktop 3P выполните: ${c.bold("devpass claude desktop reset")}`,
        ),
      );
    }
  }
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
    skipStatusLine: flags.noStatusline,
    dryRun: flags.dryRun,
  });

  const desktopBefore = await readClaudeDesktopState();
  let desktopUpdated: ApplyClaudeDesktopConfigResult | null = null;
  if (desktopBefore.rungateProfile?.mode === "subscription") {
    desktopUpdated = await applyClaudeDesktopConfig({
      baseUrl,
      apiKey: regenerated.apiKey,
      mode: "subscription",
      activate: desktopBefore.activeMode === "3p",
      dryRun: flags.dryRun,
    });
  }

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          dryRun: Boolean(flags.dryRun),
          maskedKey: regenerated.maskedKey,
          ...applied,
          ...(desktopUpdated ? { desktop: desktopUpdated } : {}),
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
  console.log(`  CLI конфиг: ${c.dim(applied.settingsPath)}`);
  if (desktopUpdated) {
    console.log(`  Desktop 3P: ${c.dim(desktopUpdated.profilePath)}`);
  }
}

async function switchDesktopMode(targetMode: "1p" | "3p", flags: ClaudeFlags): Promise<void> {
  const res = await setClaudeDesktopMode(targetMode, { dryRun: flags.dryRun });

  if (targetMode === "3p" && !res.ok && res.reason === "not_configured") {
    await runClaudeSetup({
      ...flags,
      desktop: true,
      cli: false,
      open: !flags.noOpen,
    });
    return;
  }

  const desktopInfo = await detectClaudeDesktop();
  let launchRes: { launched: boolean; restarted: boolean; reason?: string } | null = null;
  if (!flags.noOpen && !flags.dryRun && !flags.json && desktopInfo.installed) {
    launchRes = await relaunchClaudeDesktop({ appPath: desktopInfo.appPath });
  }

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          ok: res.ok,
          dryRun: Boolean(flags.dryRun),
          mode: res.mode,
          changed: res.changed,
          configPath: res.configPath,
          metaPath: res.metaPath,
          appliedId: res.appliedId,
          profileName: res.profileName,
        },
        null,
        2,
      ),
    );
    return;
  }

  const prefix = flags.dryRun ? `${c.yellow("[dry-run]")} ` : "";
  if (targetMode === "3p") {
    console.log(
      `${prefix}${c.green("✓")} Claude Desktop переключён в режим ${c.bold("3P")} (${c.cyan(res.profileName || "RunGate")}).`,
    );
  } else {
    console.log(
      `${prefix}${c.green("✓")} Claude Desktop переключён в обычный режим ${c.bold("1P")} (claude.ai).`,
    );
    console.log(
      c.dim(
        `  Профиль RunGate сохранён. Вернуться обратно: ${c.bold("devpass claude desktop 3p")}`,
      ),
    );
  }

  if (launchRes?.launched) {
    console.log(
      c.dim(`  ${launchRes.restarted ? "Claude Desktop перезапущен." : "Claude Desktop запущен."}`),
    );
  } else if (!flags.dryRun) {
    console.log(`  Запуск: ${c.bold(desktopInfo.launchCommand)}`);
  }
}

async function runClaudeDesktopStatus(flags: ClaudeFlags): Promise<void> {
  const desktopState = await readClaudeDesktopState();

  const token = await resolveAuthToken(flags.token);
  let remote: ClaudeCodeStatusResponse | null = null;
  if (token) {
    try {
      const client = new RunGateClient({
        baseUrl: resolveRungateApiUrl(flags.apiUrl),
        token,
      });
      remote = await client.getClaudeCodeStatus();
    } catch {
      // Optional remote status
    }
  }

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          desktop: desktopState,
          subscription: remote?.subscription ?? null,
          windows: remote?.windows ?? null,
        },
        null,
        2,
      ),
    );
    return;
  }

  await printDesktopStatusBlock(desktopState);
  if (remote?.subscription) {
    const sub = remote.subscription;
    const expires = new Date(sub.expiresAt).toLocaleDateString("ru-RU");
    const statusBadge = sub.active ? c.green("активна") : c.yellow("истекла");
    console.log(`\n${c.bold(`Подписка ${sub.planName}`)} (${statusBadge} · до ${expires})`);
    if (remote.windows) {
      printWindowLine("5ч:", remote.windows.window5h);
      printWindowLine("7д:", remote.windows.window7d);
    }
  }
}

export async function runClaudeDesktopCommand(
  action: string | undefined,
  rest: string[],
  flags: ClaudeFlags,
): Promise<void> {
  switch (action) {
    case undefined:
    case "setup":
    case "init":
      await runClaudeSetup({ ...flags, desktop: true, cli: false });
      break;

    case "3p":
    case "on":
    case "rungate":
      await switchDesktopMode("3p", flags);
      break;

    case "1p":
    case "off":
    case "normal":
    case "default":
      await switchDesktopMode("1p", flags);
      break;

    case "toggle":
    case "switch": {
      const state = await readClaudeDesktopState();
      const nextMode = state.activeMode === "3p" ? "1p" : "3p";
      await switchDesktopMode(nextMode, flags);
      break;
    }

    case "status":
      await runClaudeDesktopStatus(flags);
      break;

    case "reset":
      await runClaudeReset({ ...flags, desktop: true, cli: false });
      break;

    case "launchers":
    case "shortcuts": {
      const subAction = rest[0];
      if (subAction === "remove" || subAction === "uninstall" || subAction === "off") {
        const res = await removeMacOsLaunchers({ dryRun: flags.dryRun });
        if (flags.json) {
          console.log(JSON.stringify({ ok: true, dryRun: Boolean(flags.dryRun), ...res }, null, 2));
          return;
        }
        const prefix = flags.dryRun ? `${c.yellow("[dry-run]")} ` : "";
        if (res.removed.length === 0) {
          console.log(`${c.dim("•")} Ярлыки в ~/Applications не найдены.`);
        } else {
          console.log(`${prefix}${c.green("✓")} Удалены ярлыки:`);
          for (const p of res.removed) {
            console.log(`  • ${c.dim(p)}`);
          }
        }
        return;
      }

      const res = await installMacOsLaunchers({ dryRun: flags.dryRun });
      if (flags.json) {
        console.log(JSON.stringify({ ok: true, dryRun: Boolean(flags.dryRun), ...res }, null, 2));
        return;
      }
      const prefix = flags.dryRun ? `${c.yellow("[dry-run]")} ` : "";
      console.log(
        `${prefix}${c.green("✓")} Ярлыки Claude Desktop созданы в ${c.dim(res.applicationsDir)}:`,
      );
      console.log(`  • ${c.cyan("Claude (1P).app")} — обычный Claude Desktop (claude.ai)`);
      console.log(`  • ${c.cyan("Claude (RunGate 3P).app")} — Claude Desktop через RunGate 3P`);
      console.log(
        c.dim("\nТеперь их можно запускать через Spotlight (⌘Space) или закрепить в Dock."),
      );
      break;
    }

    default:
      throw new Error(
        `Неизвестная подкоманда \`claude desktop ${action}\`. Доступны: setup, 3p, 1p, toggle, status, reset, launchers.`,
      );
  }
}

export async function runClaudeCommand(args: string[], flags: ClaudeFlags): Promise<void> {
  const [subcommand, ...rest] = args;
  switch (subcommand) {
    case undefined:
    case "setup":
    case "init":
      await runClaudeSetup(flags);
      break;

    case "desktop":
      await runClaudeDesktopCommand(rest[0], rest.slice(1), flags);
      break;

    case "3p":
      await runClaudeDesktopCommand("3p", rest, flags);
      break;

    case "1p":
      await runClaudeDesktopCommand("1p", rest, flags);
      break;

    case "toggle":
      await runClaudeDesktopCommand("toggle", rest, flags);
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
        `Неизвестная подкоманда \`claude ${subcommand}\`. Доступны: setup, desktop, 3p, 1p, toggle, status, reset, regenerate.`,
      );
  }
}
