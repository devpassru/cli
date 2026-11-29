import { resolveAuthToken as resolveCoreAuthToken } from "@devpass/cli-core";

export {
  clearCredentials,
  getCredentialsPath,
  readCredentials,
  resolveAuthUrl,
  writeCredentials,
} from "@devpass/cli-core";

export const DEFAULT_RUNGATE_API_URL = "https://app.rungate.ru";
export const DEFAULT_GATEWAY_BASE_URL = "https://api.rungate.ru";

export function resolveRungateApiUrl(explicit?: string): string {
  if (explicit?.trim()) {
    return explicit.trim().replace(/\/+$/, "");
  }
  if (process.env.RUNGATE_API_URL?.trim()) {
    return process.env.RUNGATE_API_URL.trim().replace(/\/+$/, "");
  }
  return DEFAULT_RUNGATE_API_URL;
}

export async function resolveAuthToken(explicit?: string): Promise<string | null> {
  return resolveCoreAuthToken(explicit, ["RUNGATE_TOKEN"]);
}
