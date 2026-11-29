import { runUnifiedLogin } from "@devpass/cli-core";
import { RunGateClient } from "./api.js";
import { resolveAuthToken, resolveAuthUrl, resolveRungateApiUrl } from "./config.js";

export interface CommonFlags {
  token?: string;
  apiUrl?: string;
  authUrl?: string;
  noBrowser?: boolean;
  json?: boolean;
}

export async function ensureAuthenticatedClient(
  flags: CommonFlags,
  options?: { autoLogin?: boolean },
): Promise<RunGateClient> {
  const baseUrl = resolveRungateApiUrl(flags.apiUrl);
  let token = await resolveAuthToken(flags.token);

  if (!token) {
    if (options?.autoLogin && !flags.json) {
      const loginRes = await runUnifiedLogin({
        client: "devpass",
        title: "Авторизация в DevPass",
        noBrowser: flags.noBrowser,
        authUrl: resolveAuthUrl(flags.authUrl),
      });
      token = loginRes.token;
    } else {
      throw new Error(
        "Вы не авторизованы. Выполните `devpass login` или передайте `--token <dp_live_...>`.",
      );
    }
  }

  return new RunGateClient({ baseUrl, token });
}
