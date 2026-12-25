import type {
  CommandsCatalog,
  ContextReport,
  ConversationSummary,
  DeskSummary,
  ModelsCatalog,
  RuntimeSnapshot,
  SessionProbeResponse,
  UsageReport,
  WireConversationItem,
} from "./types";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

let unauthorizedHandler: (() => void) | undefined;

export function setUnauthorizedHandler(handler: (() => void) | undefined): void {
  unauthorizedHandler = handler;
}

async function requestJson<T>(
  url: string,
  init: RequestInit = {},
  options: { skipUnauthorizedHook?: boolean } = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const response = await fetch(url, {
    ...init,
    headers,
    credentials: "same-origin",
  });

  if (response.status === 401 && !options.skipUnauthorizedHook) {
    unauthorizedHandler?.();
  }

  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }

  if (!response.ok) {
    const errObj =
      parsed && typeof parsed === "object" && "error" in parsed
        ? (parsed as { error?: { message?: string; code?: string | null } }).error
        : undefined;
    throw new ApiError(
      response.status,
      errObj?.code ?? null,
      errObj?.message ?? `请求失败（HTTP ${response.status}）`,
    );
  }
  return parsed as T;
}

export const api = {
  probeSession: () =>
    requestJson<SessionProbeResponse>("/v1/console/auth/session", { method: "GET" }, { skipUnauthorizedHook: true }),

  login: (key: string) =>
    requestJson<{ authenticated: true; principal: SessionProbeResponse["principal"]; expiresAt: number }>(
      "/v1/console/auth/login",
      { method: "POST", body: JSON.stringify({ key }) },
      { skipUnauthorizedHook: true },
    ),

  logout: () =>
    requestJson<{ authenticated: false }>(
      "/v1/console/auth/logout",
      { method: "POST" },
      { skipUnauthorizedHook: true },
    ),

  getCommands: () => requestJson<CommandsCatalog>("/v1/console/commands"),

  listDesks: () => requestJson<{ desks: DeskSummary[] }>("/v1/console/desks"),

  createDesk: (name: string, cwd?: string) =>
    requestJson<{ desk: string; deskDir: string; cwd: string }>("/v1/console/desks", {
      method: "POST",
      body: JSON.stringify({ name, ...(cwd ? { cwd } : {}) }),
    }),

  setDeskCwd: (desk: string, cwd: string | null) =>
    requestJson<{ desk: string; cwd: string; isDefault: boolean }>(
      `/v1/console/desks/${encodeURIComponent(desk)}/cwd`,
      { method: "PATCH", body: JSON.stringify({ cwd }) },
    ),

  archiveDesk: (desk: string) =>
    requestJson<{ desk: string; archived: boolean }>(
      `/v1/console/desks/${encodeURIComponent(desk)}/archive`,
      { method: "POST" },
    ),

  unarchiveDesk: (desk: string) =>
    requestJson<{ desk: string; archived: boolean }>(
      `/v1/console/desks/${encodeURIComponent(desk)}/unarchive`,
      { method: "POST" },
    ),

  listConversations: (params: { desk?: string; q?: string; limit?: number } = {}) => {
    const qs = new URLSearchParams();
    if (params.desk) qs.set("desk", params.desk);
    if (params.q) qs.set("q", params.q);
    if (params.limit) qs.set("limit", String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson<{ conversations: ConversationSummary[] }>(`/v1/console/conversations${suffix}`);
  },

  createConversation: (metadata?: Record<string, string>) =>
    requestJson<{ id: string; created_at: number; metadata: Record<string, string> }>("/v1/conversations", {
      method: "POST",
      body: JSON.stringify(metadata ? { metadata } : {}),
    }),

  deleteConversation: (id: string) =>
    requestJson<{ id: string; deleted: boolean }>(`/v1/conversations/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  patchConversation: (id: string, patch: { title?: string | null; pinned?: boolean }) =>
    requestJson<{ id: string; title: string | null; pinned: boolean }>(
      `/v1/console/conversations/${encodeURIComponent(id)}`,
      { method: "PATCH", body: JSON.stringify(patch) },
    ),

  setConversationRead: (id: string, action: "read" | "unread", throughResponseId?: string) =>
    requestJson<{ id: string; unread: boolean }>(`/v1/console/conversations/${encodeURIComponent(id)}/read`, {
      method: "POST",
      body: JSON.stringify({ action, ...(throughResponseId ? { throughResponseId } : {}) }),
    }),

  bindConversationDesk: (id: string, desk: string) =>
    requestJson<{ id: string; desk: string; kind: string }>(
      `/v1/console/conversations/${encodeURIComponent(id)}/bind-desk`,
      { method: "POST", body: JSON.stringify({ desk }) },
    ),

  listConversationItems: (id: string, limit = 100) =>
    requestJson<{ data: WireConversationItem[]; has_more: boolean }>(
      `/v1/conversations/${encodeURIComponent(id)}/items?order=asc&limit=${limit}`,
    ),

  startNewSession: (id: string) =>
    requestJson<{ sessionId: string }>(`/v1/console/conversations/${encodeURIComponent(id)}/new-session`, {
      method: "POST",
    }),

  compactSession: (id: string, instructions?: string) =>
    requestJson<{ summary?: string; tokensBefore?: number; estimatedTokensAfter?: number }>(
      `/v1/console/conversations/${encodeURIComponent(id)}/compact`,
      { method: "POST", body: JSON.stringify(instructions ? { instructions } : {}) },
    ),

  reloadSession: (id: string) =>
    requestJson<{ warnings: string[] }>(`/v1/console/conversations/${encodeURIComponent(id)}/reload`, {
      method: "POST",
    }),

  listModels: () => requestJson<ModelsCatalog>("/v1/console/models"),

  getRuntime: (id: string) =>
    requestJson<RuntimeSnapshot>(`/v1/console/conversations/${encodeURIComponent(id)}/runtime`),

  updateRuntime: (id: string, patch: { model?: string; thinking?: string; setDefault?: boolean }) =>
    requestJson<RuntimeSnapshot>(`/v1/console/conversations/${encodeURIComponent(id)}/runtime`, {
      method: "POST",
      body: JSON.stringify(patch),
    }),

  getContext: (id: string) =>
    requestJson<ContextReport>(`/v1/console/conversations/${encodeURIComponent(id)}/context`),

  getUsage: (params: { desk?: string; conversationId?: string; mode?: "default" | "7d" | "month" } = {}) => {
    const qs = new URLSearchParams();
    if (params.desk) qs.set("desk", params.desk);
    if (params.conversationId) qs.set("conversationId", params.conversationId);
    if (params.mode) qs.set("mode", params.mode);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson<UsageReport>(`/v1/console/usage${suffix}`);
  },

  fetchRawText: async (rawUrl: string): Promise<{ text: string; contentType: string }> => {
    const response = await fetch(rawUrl, { credentials: "same-origin" });
    if (response.status === 401) unauthorizedHandler?.();
    if (!response.ok) {
      throw new ApiError(response.status, null, `无法读取文件（HTTP ${response.status}）`);
    }
    return {
      text: await response.text(),
      contentType: response.headers.get("content-type") ?? "text/plain",
    };
  },
};

export function buildRawFileUrl(desk: string, scope: "cwd" | "desk", relativePath: string): string {
  const cleaned = relativePath.replace(/^\/+/, "");
  const encodedPath = cleaned
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `/v1/console/desks/${encodeURIComponent(desk)}/raw/${scope}/${encodedPath}`;
}
