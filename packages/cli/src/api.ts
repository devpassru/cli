export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface RunGateMeResponse {
  user: {
    id: string;
    email: string;
    role: string;
  } | null;
  entitlements: Record<string, unknown> | null;
}

export interface ClaudeCodeWindowUsage {
  active: boolean;
  usedWeighted: number;
  limitWeighted: number;
  remainingWeighted: number;
  rawTokens: number;
  percent: number;
  exceeded: boolean;
  startedAt: string | null;
  resetAt: string | null;
}

export interface ClaudeCodePlan {
  id: string;
  devpassPlanCode: string;
  name: string;
  subtitle: string;
  priceMonthlyRub: number;
  window5hWeightedLimit: number;
  window7dWeightedLimit: number;
  approxMonthlyRawTokens: string;
  allowedFamilies: string[];
  checkoutUrl: string;
}

export interface ClaudeCodeStatusResponse {
  plans: ClaudeCodePlan[];
  subscription: {
    planId: string;
    planName: string;
    subtitle: string;
    priceMonthlyRub: number;
    status: "active" | "canceled" | "expired";
    active: boolean;
    expired: boolean;
    startedAt: string;
    expiresAt: string;
    lastUsedAt: string | null;
    allowedFamilies: string[];
  } | null;
  windows: {
    window5h: ClaudeCodeWindowUsage;
    window7d: ClaudeCodeWindowUsage;
  } | null;
  stats?: {
    monthly: {
      requests: number;
      rawTokens: number;
      weightedTokens: number;
      cacheReadTokens: number;
      cacheHitRatioPercent: number;
    };
  };
  apiKey: string | null;
  maskedKey: string | null;
  proxyBaseUrl: string;
}

export interface ClaudeCodeRegenerateResponse {
  apiKey: string;
  maskedKey: string;
}

export interface GatewayKeysResponse {
  balanceRub: number;
  spentRub: number;
  discountPercent: number;
  devpassProActive: boolean;
  apiUrl: string;
  keys: Array<{
    id: number;
    name: string;
    maskedKey: string;
    status: "active" | "disabled";
  }>;
}

export interface CreatedGatewayKey {
  id: number;
  name: string;
  secretKey: string;
  maskedKey: string;
  status: "active";
}

export interface AntigravityAccountItem {
  id: string;
  name: string;
  email: string;
  projectId: string;
  refreshTokenHint: string;
  isDefault: boolean;
  status: "active" | "disabled" | "error" | "revoked";
  subscriptionTier: string;
  lastRefreshedAt: string | null;
  tokenExpiresAt: string | null;
  lastError: string | null;
  requestCount: number;
}

export interface AntigravityKeyItem {
  id: string;
  name: string;
  accountId: string | null;
  keyPrefix: string;
  status: "active" | "revoked";
  lastUsedAt: string | null;
  lastUsedIp: string | null;
  requestCount: number;
}

export interface AntigravityOverviewResponse {
  accounts?: AntigravityAccountItem[];
  assignedAccount?: AntigravityAccountItem | null;
  subscription?: { active?: boolean } | null;
  keys: AntigravityKeyItem[];
  stats: {
    requests30d: number;
    activeDevices: number;
  };
  apiBaseUrl: string;
  sniProxyHost: string | null;
}

export interface AntigravityBootstrapResponse {
  accessToken: string;
  expiresIn: number;
  expiresAt: string;
  tokenType: "Bearer";
  surrogateRefreshToken: string;
  oauthTokenProtoBase64: string;
  email: string;
  name: string;
  projectId: string;
  accountId: string;
  accountName: string;
  authStatus: Record<string, unknown> | null;
}

export class RunGateClient {
  readonly baseUrl: string;
  readonly token: string;

  constructor(params: { baseUrl: string; token: string }) {
    this.baseUrl = params.baseUrl.replace(/\/+$/, "");
    this.token = params.token;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${this.token}`);
    if (init.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }

    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers,
    });

    const text = await res.text();
    let json: unknown = {};
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        // non-JSON response
      }
    }

    if (!res.ok) {
      const obj =
        typeof json === "object" && json !== null ? (json as Record<string, unknown>) : {};
      const msg =
        (typeof obj.error === "string" && obj.error) ||
        (typeof obj.message === "string" && obj.message) ||
        `HTTP ${res.status} ${res.statusText}`;
      const code = typeof obj.code === "string" ? obj.code : undefined;
      throw new ApiError(res.status, msg, code);
    }

    return json as T;
  }

  me() {
    return this.request<RunGateMeResponse>("/api/me");
  }

  getClaudeCodeStatus() {
    return this.request<ClaudeCodeStatusResponse>("/api/claude-code/status");
  }

  regenerateClaudeCodeKey() {
    return this.request<ClaudeCodeRegenerateResponse>("/api/claude-code/key/regenerate", {
      method: "POST",
    });
  }

  listGatewayKeys() {
    return this.request<GatewayKeysResponse>("/api/gateway/keys");
  }

  createGatewayKey(name: string) {
    return this.request<CreatedGatewayKey>("/api/gateway/keys", {
      method: "POST",
      body: JSON.stringify({ name }),
    });
  }

  getAntigravityOverview() {
    return this.request<AntigravityOverviewResponse>("/api/antigravity/overview");
  }

  importAntigravityAccounts(payload: unknown) {
    return this.request<{ ok: boolean; accounts: AntigravityAccountItem[]; importedCount: number }>(
      "/api/antigravity/accounts/import",
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    );
  }

  createAntigravityKey(params: { name: string; accountId?: string | null }) {
    return this.request<{ key: AntigravityKeyItem; apiKey: string }>("/api/antigravity/keys", {
      method: "POST",
      body: JSON.stringify(params),
    });
  }
}

export async function importAntigravityWithImportToken(params: {
  baseUrl: string;
  importToken: string;
  payload: unknown;
}): Promise<{ ok: boolean; accounts: AntigravityAccountItem[]; importedCount: number }> {
  const client = new RunGateClient({ baseUrl: params.baseUrl, token: params.importToken });
  return client.importAntigravityAccounts(params.payload);
}

export async function bootstrapAntigravitySession(params: {
  baseUrl: string;
  deviceKey: string;
  accountId?: string;
}): Promise<AntigravityBootstrapResponse> {
  const base = params.baseUrl.replace(/\/+$/, "");
  const res = await fetch(`${base}/api/antigravity/oauth/bootstrap`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${params.deviceKey}`,
      "Content-Type": "application/json",
      ...(params.accountId ? { "x-rungate-antigravity-account": params.accountId } : {}),
    },
    body: JSON.stringify(params.accountId ? { accountId: params.accountId } : {}),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    json = {};
  }
  if (!res.ok) {
    const msg =
      (typeof json.error === "string" && json.error) || `HTTP ${res.status} ${res.statusText}`;
    throw new ApiError(res.status, msg);
  }
  return json as unknown as AntigravityBootstrapResponse;
}
