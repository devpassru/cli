import { c, resolveAuthUrl, runUnifiedLogin } from "@devpass/cli-core";
import { RunGateClient } from "../api.js";
import { clearCredentials, resolveRungateApiUrl } from "../config.js";
import { type CommonFlags, ensureAuthenticatedClient } from "../context.js";

export async function runLogin(flags: CommonFlags & { tokenArg?: string }): Promise<void> {
  const apiUrl = resolveRungateApiUrl(flags.apiUrl);
  const authUrl = resolveAuthUrl(flags.authUrl);

  await runUnifiedLogin({
    client: "devpass",
    title: "Авторизация в DevPass",
    tokenArg: flags.tokenArg,
    tokenFlag: flags.token,
    noBrowser: flags.noBrowser,
    authUrl,
    verifyToken: async (token) => {
      const client = new RunGateClient({ baseUrl: apiUrl, token });
      const me = await client.me();
      return {
        email: me.user?.email || "пользователь DevPass",
      };
    },
  });
}

export async function runLogout(flags?: { json?: boolean }): Promise<void> {
  await clearCredentials();
  if (flags?.json) {
    console.log(JSON.stringify({ ok: true }));
    return;
  }
  console.log(`${c.green("✓")} Локальные учетные данные DevPass удалены (для всех CLI).`);
}

export async function runWhoami(flags: CommonFlags): Promise<void> {
  const client = await ensureAuthenticatedClient(flags, { autoLogin: false });
  const [me, ccStatus] = await Promise.all([
    client.me(),
    client.getClaudeCodeStatus().catch(() => null),
  ]);

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          user: me.user,
          entitlements: me.entitlements,
          claudeCode: ccStatus?.subscription ?? null,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(`${c.bold(me.user?.email || "пользователь DevPass")} (${me.user?.id || "—"})`);
  if (ccStatus?.subscription?.active) {
    const expires = new Date(ccStatus.subscription.expiresAt).toLocaleDateString("ru-RU");
    console.log(
      `Claude Code: ${c.green(ccStatus.subscription.planName)} · действует до ${expires}`,
    );
  } else {
    console.log(`Claude Code: ${c.dim("нет активной подписки")}`);
  }
}
