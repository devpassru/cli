#!/usr/bin/env node
import { parseArgs } from "node:util";
import { c, printError } from "@devpass/cli-core";
import { ApiError } from "./api.js";
import { type ClaudeFlags, runClaudeCommand } from "./commands/claude.js";
import { runLogin, runLogout, runWhoami } from "./commands/login.js";
import { type McpFlags, runMcpCommand } from "./commands/mcp.js";
import type { CommonFlags } from "./context.js";
import { isInteractiveTty, promptSelect } from "./prompts.js";

const VERSION = "0.2.0";

function printHelp(): void {
  console.log(`${c.bold("devpass")} v${VERSION} — единый CLI экосистемы DevPass (https://devpass.ru)

${c.bold("Использование:")}
  devpass                            Интерактивное меню настройки (в терминале)
  devpass claude [опции]             Настроить Claude Code одной командой (подписка RunGate)
  devpass claude status              Статус локального конфига и 5ч/7д лимиты подписки
  devpass claude reset               Удалить настройки RunGate из ~/.claude/settings.json
  devpass claude regenerate          Перевыпустить ключ подписки и обновить локальный конфиг
  devpass mcp [опции]                Интерактивно подключить @devpass/mcp (Cursor, Claude, Windsurf, Cline, Roo)
  devpass mcp status                 Показать статус MCP-конфигов во всех клиентах
  devpass mcp remove                 Отключить @devpass/mcp в выбранных клиентах
  devpass login [token]              Войти через браузер (или по ключу dp_live_...)
  devpass logout                     Удалить локальные учетные данные
  devpass whoami                     Показать текущий аккаунт и подписку

${c.bold("Опции команды claude:")}
      --gateway          Подключить через RunGate AI Gateway (оплата с баланса в ₽)
  -k, --key <sk-...>     Прописать переданный API-ключ напрямую без запроса к API
      --base-url <url>   Переопределить ANTHROPIC_BASE_URL
      --no-onboarding    Не изменять ~/.claude.json (флаг hasCompletedOnboarding)
      --dry-run          Показать результат без изменения локальных файлов

${c.bold("Опции команды mcp:")}
  -c, --client <list>    Клиенты через запятую (claude, cursor, windsurf, cline, roo)
      --all              Выбрать все поддерживаемые клиенты
  -s, --scope <scope>    Область: user (глобально) или project (текущая папка)
  -y, --yes              Подтвердить без интерактивных вопросов
      --dry-run          Показать результат без изменения локальных файлов

${c.bold("Общие опции:")}
  -t, --token <token>    API-ключ DevPass (dp_live_...)
      --api-url <url>    URL API RunGate (по умолчанию https://app.rungate.ru)
      --auth-url <url>   URL DevPass ID (по умолчанию https://id.devpass.ru)
      --no-browser       Ввести API-ключ вручную вместо входа через браузер
      --json             Вывод результата в формате JSON
  -v, --version          Показать версию
  -h, --help             Показать справку
`);
}

async function runInteractiveLauncher(
  commonFlags: CommonFlags,
  claudeFlags: ClaudeFlags,
  mcpFlags: McpFlags,
): Promise<void> {
  type LauncherAction = "claude" | "mcp" | "status" | "help";
  console.log(
    `${c.bold("DevPass CLI")} v${VERSION} — ${c.dim("единая настройка инструментов (devpass.ru)")}\n`,
  );
  const action = await promptSelect<LauncherAction>({
    title: "Что хотите настроить?",
    defaultIndex: 0,
    choices: [
      {
        value: "claude",
        label: "Настроить Claude Code (RunGate)",
        description: "Подписка Claude Code или AI Gateway",
      },
      {
        value: "mcp",
        label: "Подключить MCP-сервер DevPass",
        description: "Cursor, Claude Code, Windsurf, Cline, Roo Code",
      },
      {
        value: "status",
        label: "Статус аккаунта и локальных настроек",
        description: "Подписка, Claude Code и MCP-клиенты",
      },
      {
        value: "help",
        label: "Показать справку (все команды)",
      },
    ],
  });

  if (!action) {
    return;
  }

  console.log("");
  switch (action) {
    case "claude":
      await runClaudeCommand(undefined, claudeFlags);
      break;
    case "mcp":
      await runMcpCommand(undefined, mcpFlags);
      break;
    case "status":
      try {
        await runWhoami(commonFlags);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.log(`${c.yellow("!")} ${msg}`);
      }
      console.log("");
      await runClaudeCommand("status", claudeFlags);
      console.log("");
      await runMcpCommand("status", mcpFlags);
      break;
    case "help":
      printHelp();
      break;
  }
}

let isJsonMode = false;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    strict: false,
    options: {
      gateway: { type: "boolean" },
      key: { type: "string", short: "k" },
      "base-url": { type: "string" },
      "no-onboarding": { type: "boolean" },
      "dry-run": { type: "boolean" },
      client: { type: "string", short: "c" },
      all: { type: "boolean" },
      scope: { type: "string", short: "s" },
      yes: { type: "boolean", short: "y" },
      json: { type: "boolean" },
      token: { type: "string", short: "t" },
      "api-url": { type: "string" },
      "auth-url": { type: "string" },
      "no-browser": { type: "boolean" },
      version: { type: "boolean", short: "v" },
      help: { type: "boolean", short: "h" },
    },
  });

  isJsonMode = Boolean(values.json);

  if (values.help) {
    printHelp();
    return;
  }

  if (values.version) {
    console.log(VERSION);
    return;
  }

  const commonFlags: CommonFlags = {
    token: typeof values.token === "string" ? values.token : undefined,
    apiUrl: typeof values["api-url"] === "string" ? values["api-url"] : undefined,
    authUrl: typeof values["auth-url"] === "string" ? values["auth-url"] : undefined,
    noBrowser: Boolean(values["no-browser"]),
    json: isJsonMode,
  };

  const claudeFlags: ClaudeFlags = {
    ...commonFlags,
    gateway: Boolean(values.gateway),
    key: typeof values.key === "string" ? values.key : undefined,
    baseUrl: typeof values["base-url"] === "string" ? values["base-url"] : undefined,
    noOnboarding: Boolean(values["no-onboarding"]),
    dryRun: Boolean(values["dry-run"]),
  };

  const mcpFlags: McpFlags = {
    ...commonFlags,
    client: typeof values.client === "string" ? values.client : undefined,
    all: Boolean(values.all),
    scope: typeof values.scope === "string" ? values.scope : undefined,
    yes: Boolean(values.yes),
    dryRun: Boolean(values["dry-run"]),
  };

  const [cmd, ...rest] = positionals;

  if (!cmd) {
    if (isInteractiveTty() && !isJsonMode) {
      await runInteractiveLauncher(commonFlags, claudeFlags, mcpFlags);
    } else {
      printHelp();
    }
    return;
  }

  switch (cmd) {
    case "claude":
    case "claude-code":
      await runClaudeCommand(rest[0], claudeFlags);
      break;

    case "mcp":
      await runMcpCommand(rest[0], mcpFlags);
      break;

    case "setup":
      if (rest[0] === "claude" || rest[0] === "claude-code") {
        await runClaudeCommand(rest[1], claudeFlags);
      } else if (rest[0] === "mcp") {
        await runMcpCommand(rest[1], mcpFlags);
      } else {
        throw new Error(
          `Неизвестная цель настройки: "${rest[0] || ""}". Попробуйте \`devpass claude\` или \`devpass mcp\`.`,
        );
      }
      break;

    case "login":
      await runLogin({
        ...commonFlags,
        tokenArg: rest[0],
      });
      break;

    case "logout":
      await runLogout({ json: isJsonMode });
      break;

    case "whoami":
      await runWhoami(commonFlags);
      break;

    default:
      throw new Error(`Неизвестная команда: "${cmd}". Запустите \`devpass --help\`.`);
  }
}

main().catch((err: unknown) => {
  const message =
    err instanceof ApiError
      ? `${err.message} (HTTP ${err.status})`
      : err instanceof Error
        ? err.message
        : String(err);

  if (isJsonMode) {
    console.log(
      JSON.stringify(
        {
          ok: false,
          error: message,
          ...(err instanceof ApiError ? { status: err.status, code: err.code } : {}),
        },
        null,
        2,
      ),
    );
  } else {
    printError(message);
  }
  process.exit(1);
});
