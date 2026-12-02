#!/usr/bin/env node
import { parseArgs } from "node:util";
import { c, printError } from "@devpass/cli-core";
import { ApiError } from "./api.js";
import { type AntigravityFlags, runAntigravityCommand } from "./commands/antigravity.js";
import { type ClaudeFlags, runClaudeCommand } from "./commands/claude.js";
import { runLogin, runLogout, runWhoami } from "./commands/login.js";
import { type McpFlags, runMcpCommand } from "./commands/mcp.js";
import type { CommonFlags } from "./context.js";
import { isInteractiveTty, promptSelect } from "./prompts.js";

const VERSION = "0.3.1";

function printHelp(): void {
  console.log(`${c.bold("devpass")} v${VERSION} — единый CLI экосистемы DevPass (https://devpass.ru)

${c.bold("Использование:")}
  devpass                            Интерактивное меню настройки (в терминале)
  devpass claude [опции]             Настроить Claude Code CLI и/или Claude Desktop (3P)
  devpass claude desktop             Настроить Claude Desktop (3P) на RunGate
  devpass claude desktop 1p|3p|toggle Переключить обычный Claude Desktop (1P) ↔ RunGate (3P)
  devpass claude desktop launchers   Создать ярлыки Claude (1P).app и (RunGate 3P).app (macOS)
  devpass claude status              Статус CLI, Claude Desktop и 5ч/7д лимиты подписки
  devpass claude reset               Удалить настройки RunGate из ~/.claude/settings.json
  devpass claude regenerate          Перевыпустить ключ подписки и обновить локальный конфиг
  devpass antigravity [hub] [опции]  Запустить Antigravity (Hub) через RunGate Vault
  devpass antigravity ide [опции]    Запустить Antigravity IDE через RunGate Vault
  devpass antigravity cli [-- args]  Запустить Antigravity CLI (agy) через RunGate Vault
  devpass antigravity push           Выгрузить текущую сессию Antigravity или JSON в RunGate Vault
  devpass antigravity status         Статус ключа устройства и аккаунтов Antigravity Vault
  devpass antigravity logout         Удалить ключ устройства и локальный токен Antigravity
  devpass mcp [опции]                Интерактивно подключить @devpass/mcp (Cursor, Claude, Windsurf, Cline, Roo)
  devpass mcp status                 Показать статус MCP-конфигов во всех клиентах
  devpass mcp remove                 Отключить @devpass/mcp в выбранных клиентах
  devpass login [token]              Войти через браузер (или по ключу dp_live_...)
  devpass logout                     Удалить локальные учетные данные
  devpass whoami                     Показать текущий аккаунт и подписку

${c.bold("Опции команды claude:")}
      --cli              Настроить только Claude Code CLI (~/.claude/settings.json)
      --desktop          Настроить только Claude Desktop (3P)
      --all              Настроить и CLI, и Claude Desktop (3P)
      --gateway          Подключить через RunGate AI Gateway (оплата с баланса в ₽)
  -k, --key <sk-...>     Прописать переданный API-ключ напрямую без запроса к API
      --base-url <url>   Переопределить ANTHROPIC_BASE_URL / Gateway URL
      --open             Перезапустить Claude Desktop после настройки
      --no-open          Не перезапускать Claude Desktop при переключении 1P/3P
      --no-onboarding    Не изменять ~/.claude.json (флаг hasCompletedOnboarding)
      --no-statusline    Не добавлять строку лимитов 5ч/7д (statusLine) в settings.json
      --dry-run          Показать результат без изменения локальных файлов

${c.bold("Опции команды antigravity:")}
  -k, --key <sk-rg-ag-...> Ключ устройства RunGate Antigravity
      --account <id>       Привязать к конкретному аккаунту Antigravity из Vault
      --import-token <t>   Одноразовый токен agimp_... для push без devpass login
      --file <path.json>   Путь к JSON-файлу аккаунтов для команды push
      --keep-session       Не удалять часовой access_token из state.vscdb после закрытия IDE
      --ide-path <path>    Путь к исполняемому файлу Antigravity IDE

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
  antigravityFlags: AntigravityFlags,
): Promise<void> {
  type LauncherAction = "claude" | "claude-desktop" | "antigravity" | "mcp" | "status" | "help";
  console.log(
    `${c.bold("DevPass CLI")} v${VERSION} — ${c.dim("единая настройка инструментов (devpass.ru)")}\n`,
  );
  const action = await promptSelect<LauncherAction>({
    title: "Что хотите настроить?",
    defaultIndex: 0,
    choices: [
      {
        value: "claude",
        label: "Настроить Claude Code / Desktop (RunGate)",
        description: "Подписка Claude Code или AI Gateway",
      },
      {
        value: "claude-desktop",
        label: "Настроить / переключить Claude Desktop (1P ↔ 3P)",
        description: "Подключение RunGate 3P и быстрое переключение с обычным Claude",
      },
      {
        value: "antigravity",
        label: "Запустить Antigravity IDE через RunGate Vault",
        description: "Авторефреш через OAuth-релей без refresh_token на диске",
      },
      {
        value: "mcp",
        label: "Подключить MCP-сервер DevPass",
        description: "Cursor, Claude Code, Windsurf, Cline, Roo Code",
      },
      {
        value: "status",
        label: "Статус аккаунта и локальных настроек",
        description: "Подписка, Claude Code, Desktop и MCP-клиенты",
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
      await runClaudeCommand([], claudeFlags);
      break;
    case "claude-desktop": {
      type DesktopAction = "setup" | "toggle" | "3p" | "1p" | "status";
      const sub = await promptSelect<DesktopAction>({
        title: "Действие для Claude Desktop",
        defaultIndex: 0,
        choices: [
          {
            value: "setup",
            label: "Настроить Claude Desktop (3P) на RunGate",
          },
          {
            value: "toggle",
            label: "Переключить режим (1P ↔ 3P) и перезапустить",
          },
          {
            value: "3p",
            label: "Включить RunGate (3P)",
          },
          {
            value: "1p",
            label: "Вернуть обычный Claude Desktop (1P)",
          },
          {
            value: "status",
            label: "Показать статус Claude Desktop",
          },
        ],
      });
      if (sub) {
        console.log("");
        await runClaudeCommand(["desktop", sub], claudeFlags);
      }
      break;
    }
    case "antigravity":
      await runAntigravityCommand([], antigravityFlags);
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
      await runClaudeCommand(["status"], claudeFlags);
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
      cli: { type: "boolean" },
      desktop: { type: "boolean" },
      open: { type: "boolean" },
      "no-open": { type: "boolean" },
      "no-onboarding": { type: "boolean" },
      "no-statusline": { type: "boolean" },
      "dry-run": { type: "boolean" },
      account: { type: "string" },
      "import-token": { type: "string" },
      file: { type: "string" },
      "keep-session": { type: "boolean" },
      "no-inject": { type: "boolean" },
      "ide-path": { type: "string" },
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
    cli: Boolean(values.cli),
    desktop: Boolean(values.desktop),
    all: Boolean(values.all),
    yes: Boolean(values.yes),
    open: Boolean(values.open),
    noOpen: Boolean(values["no-open"]),
    noOnboarding: Boolean(values["no-onboarding"]),
    noStatusline: Boolean(values["no-statusline"]),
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

  const antigravityFlags: AntigravityFlags = {
    ...commonFlags,
    key: typeof values.key === "string" ? values.key : undefined,
    account: typeof values.account === "string" ? values.account : undefined,
    importToken: typeof values["import-token"] === "string" ? values["import-token"] : undefined,
    file: typeof values.file === "string" ? values.file : undefined,
    keepSession: Boolean(values["keep-session"]),
    noInject: Boolean(values["no-inject"]),
    idePath: typeof values["ide-path"] === "string" ? values["ide-path"] : undefined,
    dryRun: Boolean(values["dry-run"]),
  };

  const [cmd, ...rest] = positionals;

  if (!cmd) {
    if (isInteractiveTty() && !isJsonMode) {
      await runInteractiveLauncher(commonFlags, claudeFlags, mcpFlags, antigravityFlags);
    } else {
      printHelp();
    }
    return;
  }

  switch (cmd) {
    case "claude":
    case "claude-code":
      await runClaudeCommand(rest, claudeFlags);
      break;

    case "claude-desktop":
      await runClaudeCommand(["desktop", ...rest], claudeFlags);
      break;

    case "antigravity":
    case "ag":
      await runAntigravityCommand(rest, antigravityFlags);
      break;

    case "mcp":
      await runMcpCommand(rest[0], mcpFlags);
      break;

    case "setup":
      if (rest[0] === "claude" || rest[0] === "claude-code") {
        await runClaudeCommand(rest.slice(1), claudeFlags);
      } else if (rest[0] === "claude-desktop") {
        await runClaudeCommand(["desktop", ...rest.slice(1)], claudeFlags);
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
