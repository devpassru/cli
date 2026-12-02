# devpass

Официальный единый CLI экосистемы [DevPass](https://devpass.ru).

Использует общую авторизацию DevPass (`~/.config/devpass/credentials.json`) вместе с `runport` и `rundeploy`.

При запуске без аргументов в интерактивном терминале открывает меню выбора действия:

```bash
npx devpass
```

## Настройка Claude Code и Claude Desktop одной командой

```bash
npx devpass claude
```

Что делает команда:

1. Если вы ещё не вошли в DevPass — открывает браузерный вход на `id.devpass.ru`.
2. Получает ваш персональный ключ подписки RunGate Claude Code (`sk-rg-cc-...`).
3. Если на компьютере установлен **Claude Desktop**, предлагает выбрать: настроить **Claude Code CLI**, **Claude Desktop (3P)** или оба.
4. Для CLI аккуратно добавляет `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN` и статус-бар лимитов `statusLine` (5ч/7д в нижней строке Claude Code) в `~/.claude/settings.json` и выставляет `hasCompletedOnboarding: true` в `~/.claude.json`.
5. Для **Claude Desktop (3P)** создаёт профиль в `Claude-3p/configLibrary/` и включает `deploymentMode: "3p"` в `Claude-3p/claude_desktop_config.json` (не затрагивая обычный аккаунт `claude.ai` в папке `Claude/`).

### Подкоманды и опции

```bash
# Настроить только Claude Code CLI или только Claude Desktop (3P)
npx devpass claude --cli
npx devpass claude --desktop
npx devpass claude --all

# Подключить через AI Gateway (оплата по балансу в рублях)
npx devpass claude --gateway
npx devpass claude desktop --gateway

# Переключение между обычным Claude Desktop (1P) и RunGate (3P) с перезапуском
npx devpass claude desktop 1p        # обычный Claude (claude.ai)
npx devpass claude desktop 3p        # RunGate 3P (профиль не теряется)
npx devpass claude desktop toggle    # быстро переключить 1P ↔ 3P
npx devpass claude desktop status    # текущий режим и сохранённый профиль
npx devpass claude desktop reset     # удалить профиль RunGate из Claude-3p

# Создать отдельные ярлыки запуска в ~/Applications (macOS)
# «Claude (1P).app» и «Claude (RunGate 3P).app» для Spotlight и Dock
npx devpass claude desktop launchers
npx devpass claude desktop launchers remove

# Проверить локальный конфиг CLI + Desktop и остаток 5ч/7д лимитов
npx devpass claude status

# Перевыпустить ключ подписки и обновить локальный конфиг (CLI и Desktop)
npx devpass claude regenerate

# Удалить переменные RunGate из ~/.claude/settings.json
npx devpass claude reset

# Прописать готовый ключ без обращения к API
npx devpass claude --key sk-rg-cc-...
```

Флаги запуска для Desktop: `--open` (перезапустить Claude Desktop после настройки), `--no-open` (не перезапускать при переключении `1p`/`3p`/`toggle`).

## Интерактивное подключение MCP (`@devpass/mcp`)

```bash
npx devpass mcp
```

Автоматически определяет установленные AI-клиенты (**Claude Code**, **Cursor**, **Windsurf**, **Cline**, **Roo Code**), открывает браузерный вход (если вы ещё не авторизованы) и аккуратно прописывает `mcpServers.devpass` в выбранные конфиги без ручного копирования токена и JSON.

```bash
# Показать статус MCP-конфигов во всех клиентах
npx devpass mcp status

# Подключить конкретные клиенты неинтерактивно
npx devpass mcp --client cursor,claude --scope user --yes

# Подключить только в текущем проекте (.mcp.json / .cursor/mcp.json)
npx devpass mcp --client cursor,claude --scope project --yes

# Отключить @devpass/mcp в выбранных клиентах
npx devpass mcp remove
```

## Аккаунт

```bash
npx devpass login [dp_live_...]   # Единый вход в DevPass
npx devpass whoami                # Текущий пользователь и подписка
npx devpass logout                # Удалить локальные учётные данные
```

## Переменные окружения

- `DEVPASS_TOKEN` / `DEVPASS_API_KEY` / `RUNGATE_TOKEN` — токен авторизации `dp_live_...`
- `RUNGATE_API_URL` — URL API RunGate (по умолчанию `https://app.rungate.ru`)
- `CLAUDE_CONFIG_DIR` — альтернативная директория конфигурации Claude Code (вместо `~/.claude`)
- `CLAUDE_DESKTOP_3P_DIR` — альтернативная директория конфигурации Claude Desktop 3P (вместо `~/Library/Application Support/Claude-3p`)
