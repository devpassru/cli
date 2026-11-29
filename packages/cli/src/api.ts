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
}
