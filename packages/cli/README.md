# @devpass/cli (`devpass`)

Официальный единый CLI экосистемы [DevPass](https://devpass.ru).

Доступен в npm как `devpass` и `@devpass/cli`. Использует общую авторизацию DevPass (`~/.config/devpass/credentials.json`) вместе с `runport` и `rundeploy`.

## Настройка Claude Code одной командой

```bash
npx devpass claude
```

Что делает команда:

1. Если вы ещё не вошли в DevPass — открывает браузерный вход на `id.devpass.ru`.
2. Получает ваш персональный ключ подписки RunGate Claude Code (`sk-rg-cc-...`).
3. Аккуратно добавляет `ANTHROPIC_BASE_URL` и `ANTHROPIC_AUTH_TOKEN` в `~/.claude/settings.json` (не затирая существующие настройки и плагины) и выставляет `hasCompletedOnboarding: true` в `~/.claude.json`.

### Подкоманды и опции

```bash
# Подключить через AI Gateway (оплата по балансу в рублях)
npx devpass claude --gateway

# Проверить локальный конфиг и остаток 5ч/7д лимитов
npx devpass claude status

# Перевыпустить ключ подписки и обновить локальный конфиг
npx devpass claude regenerate

# Удалить переменные RunGate из ~/.claude/settings.json
npx devpass claude reset

# Прописать готовый ключ без обращения к API
npx devpass claude --key sk-rg-cc-...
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
