#!/usr/bin/env node
import { parseArgs } from "node:util";
import { c, printError } from "@devpass/cli-core";
import { ApiError } from "./api.js";
import { runClaudeCommand } from "./commands/claude.js";
import { runLogin, runLogout, runWhoami } from "./commands/login.js";

const VERSION = "0.1.0";

function printHelp(): void {
  console.log(`${c.bold("devpass")} v${VERSION} — единый CLI экосистемы DevPass (https://devpass.ru)

${c.bold("Использование:")}
  devpass claude [опции]             Настроить Claude Code одной командой (подписка RunGate)
  devpass claude status              Статус локального конфига и 5ч/7д лимиты подписки
  devpass claude reset               Удалить настройки RunGate из ~/.claude/settings.json
  devpass claude regenerate          Перевыпустить ключ подписки и обновить локальный конфиг
  devpass login [token]              Войти через браузер (или по ключу dp_live_...)
  devpass logout                     Удалить локальные учетные данные
  devpass whoami                     Показать текущий аккаунт и подписку

${c.bold("Опции команды claude:")}
      --gateway          Подключить через RunGate AI Gateway (оплата с баланса в ₽)
  -k, --key <sk-...>     Прописать переданный API-ключ напрямую без запроса к API
      --base-url <url>   Переопределить ANTHROPIC_BASE_URL
      --no-onboarding    Не изменять ~/.claude.json (флаг hasCompletedOnboarding)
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

  const commonFlags = {
    token: typeof values.token === "string" ? values.token : undefined,
    apiUrl: typeof values["api-url"] === "string" ? values["api-url"] : undefined,
    authUrl: typeof values["auth-url"] === "string" ? values["auth-url"] : undefined,
    noBrowser: Boolean(values["no-browser"]),
    json: isJsonMode,
  };

  const claudeFlags = {
    ...commonFlags,
    gateway: Boolean(values.gateway),
    key: typeof values.key === "string" ? values.key : undefined,
    baseUrl: typeof values["base-url"] === "string" ? values["base-url"] : undefined,
    noOnboarding: Boolean(values["no-onboarding"]),
    dryRun: Boolean(values["dry-run"]),
  };

  const [cmd, ...rest] = positionals;

  if (!cmd) {
    printHelp();
    return;
  }

  switch (cmd) {
    case "claude":
    case "claude-code":
      await runClaudeCommand(rest[0], claudeFlags);
      break;

    case "setup":
      if (rest[0] === "claude" || rest[0] === "claude-code") {
        await runClaudeCommand(rest[1], claudeFlags);
      } else {
        throw new Error(
          `Неизвестная цель настройки: "${rest[0] || ""}". Попробуйте \`devpass claude\`.`,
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
