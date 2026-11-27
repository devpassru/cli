# runport

Официальный CLI для мгновенных SSH-туннелей, логов вебхуков и визуального ревью на [RunPort](https://runport.ru).

Этот пакет является unscoped-обёрткой над [`@devpass/runport`](https://www.npmjs.com/package/@devpass/runport), чтобы можно было запускать CLI короткой командой `npx runport`.

## Быстрый старт

```bash
# 1. Авторизация через браузер (единая для всех CLI DevPass)
npx runport login

# 2. Добавить локальный SSH-ключ в аккаунт RunPort
npx runport keys add

# 3. Открыть HTTPS-туннель на localhost:3000
npx runport 3000
```
