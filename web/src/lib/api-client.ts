import type { DoctorReport, ReloadAllResult } from "@/views/settings/settings-types";
import { resolveAppUrl } from "./app-url";
import type {
  ConversationSnapshotResponse,
  DeskGitDiffResponse,
  DeskGitDiffScope,
  DeskGitStatusResponse,
  DeskTreeResponse,
  DiffResultResponse,
  EventHistoryRecord,
  EventItem,
  EvolutionsListResponse,
  FileSuggestionsResponse,
  JobSummary,
  JournalDayResponse,
  JournalListResponse,
  McpStatusResponse,
  MemoryDetailResponse,
  MemoryListResponse,
  MemoryType,
  OutputSliceResponse,
  PrivateInputSummary,
  RunDetailResponse,
  RunSummary,
  SkillDetailResponse,
  SkillsListResponse,
  SubAgentsCatalogResponse,
  TaskDetailResponse,
  TaskListResponse,
  TaskLogPageResponse,
  TaskMode,
} from "./review-types";
import type {
  CommandExecutionResponse,
  CommandsCatalog,
  ContextReport,
  ConversationSummary,
  DeskSearchResponse,
  DeskSummary,
  ModelsCatalog,
  RuntimeSnapshot,
  SessionProbeResponse,
  UsageReport,
  WireConversationItem,
} from "./types";

export type TaskMessageOutcomeKind = "injected" | "woke" | "queued_for_next_step" | "held_paused" | "held_frozen";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
    readonly param?: string | null,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

let unauthorizedHandler: (() => void) | undefined;

export function setUnauthorizedHandler(handler: (() => void) | undefined): void {
  unauthorizedHandler = handler;
}

export async function requestJson<T>(
  url: string,
  init: RequestInit = {},
  options: { skipUnauthorizedHook?: boolean } = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const response = await fetch(resolveAppUrl(url), {
    ...init,
    headers,
    credentials: "same-origin",
  });

  if (response.status === 401 && !options.skipUnauthorizedHook) {
    unauthorizedHandler?.();
  }

  const text = await response.text();
  let parsed: unknown;
  let parseFailed = false;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
    parseFailed = true;
  }

  if (!response.ok) {
    const errObj =
      parsed && typeof parsed === "object" && "error" in parsed
        ? (parsed as { error?: { message?: string; code?: string | null; param?: string | null } }).error
        : undefined;
    throw new ApiError(
      response.status,
      errObj?.code ?? null,
      errObj?.message ?? `请求失败（HTTP ${response.status}）`,
      errObj?.param,
    );
  }
  if (response.status !== 204 && text.trim().length > 0 && parseFailed) {
    throw new ApiError(response.status, "invalid_json", `接口返回了非 JSON 内容（HTTP ${response.status}）`);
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
    requestJson<{ desk: string; archived: boolean }>(`/v1/console/desks/${encodeURIComponent(desk)}/archive`, {
      method: "POST",
    }),

  unarchiveDesk: (desk: string) =>
    requestJson<{ desk: string; archived: boolean }>(`/v1/console/desks/${encodeURIComponent(desk)}/unarchive`, {
      method: "POST",
    }),

  listConversations: (params: { desk?: string; q?: string; limit?: number; offset?: number } = {}) => {
    const qs = new URLSearchParams();
    if (params.desk) qs.set("desk", params.desk);
    if (params.q) qs.set("q", params.q);
    if (params.limit !== undefined) qs.set("limit", String(params.limit));
    if (params.offset !== undefined) qs.set("offset", String(params.offset));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson<{
      readCatalogId?: string;
      conversations: ConversationSummary[];
      total?: number;
      hasMore?: boolean;
    }>(`/v1/console/conversations${suffix}`);
  },

  runConversationCommand: (id: string, text: string) =>
    requestJson<CommandExecutionResponse>(`/v1/console/conversations/${encodeURIComponent(id)}/command`, {
      method: "POST",
      body: JSON.stringify({ text }),
    }),

  searchDeskHistory: (desk: string, q: string, limit = 20, signal?: AbortSignal) => {
    const qs = new URLSearchParams({ q, limit: String(limit) });
    return requestJson<DeskSearchResponse>(`/v1/console/desks/${encodeURIComponent(desk)}/search?${qs.toString()}`, {
      signal,
    });
  },

  createConversation: (metadata?: Record<string, string>) =>
    requestJson<{ id: string; created_at: number; metadata: Record<string, string> }>("/v1/conversations", {
      method: "POST",
      body: JSON.stringify(metadata ? { metadata } : {}),
    }),

  createBackgroundResponse: (conversation: string, input: unknown) =>
    requestJson<{ id: string; status: string; created_at: number }>("/v1/responses", {
      method: "POST",
      body: JSON.stringify({ conversation, input, background: true }),
    }),

  cancelConversationResponse: (id: string, responseId?: string) =>
    requestJson<{ id: string; cancelledResponseIds: string[] }>(
      `/v1/console/conversations/${encodeURIComponent(id)}/cancel`,
      {
        method: "POST",
        body: JSON.stringify(responseId ? { responseId } : {}),
      },
    ),

  deleteConversation: (id: string) =>
    requestJson<{ id: string; deleted: boolean }>(`/v1/conversations/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  patchConversation: (id: string, patch: { title?: string | null; pinned?: boolean }) =>
    requestJson<{ id: string; title: string | null; pinned: boolean }>(
      `/v1/console/conversations/${encodeURIComponent(id)}`,
      { method: "PATCH", body: JSON.stringify(patch) },
    ),

  setConversationRead: (
    id: string,
    action: "read" | "unread",
    opts?: { catalogId?: string; throughOrder?: number } | string,
  ) => {
    const body: Record<string, unknown> = { action };
    if (typeof opts === "string") {
      body.throughResponseId = opts;
    } else if (opts) {
      if (opts.catalogId !== undefined) body.catalogId = opts.catalogId;
      if (opts.throughOrder !== undefined) body.throughOrder = opts.throughOrder;
    }
    return requestJson<{ id: string; unread: boolean; completionOrder?: number; catalogId?: string }>(
      `/v1/console/conversations/${encodeURIComponent(id)}/read`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    );
  },

  getConversationSnapshot: (id: string, limit = 100, signal?: AbortSignal) =>
    requestJson<ConversationSnapshotResponse>(
      `/v1/console/conversations/${encodeURIComponent(id)}/snapshot?limit=${encodeURIComponent(String(limit))}`,
      { signal },
    ),

  bindConversationDesk: (id: string, desk: string) =>
    requestJson<{ id: string; desk: string; kind: string }>(
      `/v1/console/conversations/${encodeURIComponent(id)}/bind-desk`,
      { method: "POST", body: JSON.stringify({ desk }) },
    ),

  listConversationItems: (
    id: string,
    options: number | { limit?: number; order?: "asc" | "desc"; after?: string; signal?: AbortSignal } = 100,
  ) => {
    const opts = typeof options === "number" ? { limit: options } : options;
    const qs = new URLSearchParams();
    qs.set("order", opts.order ?? "asc");
    qs.set("limit", String(opts.limit ?? 100));
    if (opts.after) qs.set("after", opts.after);
    return requestJson<{
      data: WireConversationItem[];
      has_more: boolean;
      first_id?: string | null;
      last_id?: string | null;
    }>(`/v1/conversations/${encodeURIComponent(id)}/items?${qs.toString()}`, { signal: opts.signal });
  },

  startNewSession: (id: string) =>
    requestJson<{ sessionId: string }>(`/v1/console/conversations/${encodeURIComponent(id)}/new-session`, {
      method: "POST",
    }),

  forkConversation: (id: string, responseId: string) =>
    requestJson<{ id: string; title: string; desk: string; responseCount: number; latestResponseId: string | null }>(
      `/v1/console/conversations/${encodeURIComponent(id)}/fork`,
      { method: "POST", body: JSON.stringify({ responseId }) },
    ),

  rewindConversation: (id: string, responseId: string) =>
    requestJson<{
      id: string;
      sessionId: string;
      keptResponseCount: number;
      removedResponseCount: number;
      restoredInputText: string;
    }>(`/v1/console/conversations/${encodeURIComponent(id)}/rewind`, {
      method: "POST",
      body: JSON.stringify({ responseId }),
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

  getContext: (id: string) => requestJson<ContextReport>(`/v1/console/conversations/${encodeURIComponent(id)}/context`),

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
      let code: string | null = null;
      let message = `无法读取文件（HTTP ${response.status}）`;
      try {
        const text = await response.text();
        const parsed = text ? JSON.parse(text) : undefined;
        const errObj =
          parsed && typeof parsed === "object" && "error" in parsed
            ? (parsed as { error?: { message?: string; code?: string | null } }).error
            : undefined;
        if (errObj?.code) code = errObj.code;
        if (errObj?.message) message = errObj.message;
      } catch {
        // Keep generic HTTP message when body is not JSON.
      }
      throw new ApiError(response.status, code, message);
    }
    return {
      text: await response.text(),
      contentType: response.headers.get("content-type") ?? "text/plain",
    };
  },

  // === Tasks ===
  listTasks: (
    desk: string,
    params: { status?: "active" | "archived" | "all"; mode?: TaskMode; limit?: number; offset?: number } = {},
    signal?: AbortSignal,
  ) => {
    const qs = new URLSearchParams();
    if (params.status) qs.set("status", params.status);
    if (params.mode) qs.set("mode", params.mode);
    if (params.limit !== undefined) qs.set("limit", String(params.limit));
    if (params.offset !== undefined) qs.set("offset", String(params.offset));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson<TaskListResponse>(`/v1/console/desks/${encodeURIComponent(desk)}/tasks${suffix}`, { signal });
  },

  getTaskDetail: (desk: string, id: string) =>
    requestJson<TaskDetailResponse>(`/v1/console/desks/${encodeURIComponent(desk)}/tasks/${encodeURIComponent(id)}`),

  getTaskLog: (desk: string, id: string, params: { beforeSeq?: number; limit?: number; kinds?: string[] } = {}) => {
    const qs = new URLSearchParams();
    if (params.beforeSeq !== undefined) qs.set("beforeSeq", String(params.beforeSeq));
    if (params.limit !== undefined) qs.set("limit", String(params.limit));
    if (params.kinds && params.kinds.length > 0) qs.set("kinds", params.kinds.join(","));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson<TaskLogPageResponse>(
      `/v1/console/desks/${encodeURIComponent(desk)}/tasks/${encodeURIComponent(id)}/log${suffix}`,
    );
  },

  getTaskDiff: (
    desk: string,
    id: string,
    params: { source?: string; rev?: string; file?: string; context?: number } = {},
    signal?: AbortSignal,
  ) => {
    const qs = new URLSearchParams();
    if (params.source) qs.set("source", params.source);
    if (params.rev) qs.set("rev", params.rev);
    if (params.file) qs.set("file", params.file);
    if (params.context !== undefined) qs.set("context", String(params.context));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson<DiffResultResponse>(
      `/v1/console/desks/${encodeURIComponent(desk)}/tasks/${encodeURIComponent(id)}/diff${suffix}`,
      { signal },
    );
  },

  messageTask: (desk: string, id: string, payload: { text: string; conversationId?: string; adopt?: boolean }) =>
    requestJson<{
      taskId: string;
      outcome: TaskMessageOutcomeKind;
      adopted?: boolean;
      conversationId?: string;
      channelId?: string;
    }>(`/v1/console/desks/${encodeURIComponent(desk)}/tasks/${encodeURIComponent(id)}/message`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  pauseTask: (desk: string, id: string, reason?: string) =>
    requestJson<{ taskId: string; kind: string }>(
      `/v1/console/desks/${encodeURIComponent(desk)}/tasks/${encodeURIComponent(id)}/pause`,
      { method: "POST", body: JSON.stringify(reason ? { reason } : {}) },
    ),

  resumeTask: (desk: string, id: string, grants: { addSteps?: number; addUsd?: number } = {}) =>
    requestJson<{ taskId: string; kind: string }>(
      `/v1/console/desks/${encodeURIComponent(desk)}/tasks/${encodeURIComponent(id)}/resume`,
      { method: "POST", body: JSON.stringify(grants) },
    ),

  adoptTask: (desk: string, id: string, conversationId: string) =>
    requestJson<{ taskId: string; kind: string; conversationId: string; channelId: string }>(
      `/v1/console/desks/${encodeURIComponent(desk)}/tasks/${encodeURIComponent(id)}/adopt`,
      { method: "POST", body: JSON.stringify({ conversationId }) },
    ),

  cancelTask: (desk: string, id: string, payload: { note?: string; conversationId?: string } = {}) =>
    requestJson<{
      taskId: string;
      cancelled: string[];
      retainedWorktrees?: Array<{
        runId: string;
        path: string;
        branch: string | null;
        headSha: string;
        reason: string;
      }>;
    }>(`/v1/console/desks/${encodeURIComponent(desk)}/tasks/${encodeURIComponent(id)}/cancel`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  // === Runs & Jobs ===
  listRuns: (desk: string, params: { status?: string; taskId?: string; limit?: number } = {}, signal?: AbortSignal) => {
    const qs = new URLSearchParams();
    if (params.status) qs.set("status", params.status);
    if (params.taskId) qs.set("taskId", params.taskId);
    if (params.limit !== undefined) qs.set("limit", String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson<{ desk: string; runs: RunSummary[] }>(
      `/v1/console/desks/${encodeURIComponent(desk)}/runs${suffix}`,
      { signal },
    );
  },

  getRunDetail: (desk: string, runId: string, signal?: AbortSignal) =>
    requestJson<RunDetailResponse>(`/v1/console/desks/${encodeURIComponent(desk)}/runs/${encodeURIComponent(runId)}`, {
      signal,
    }),

  readRunOutput: (
    desk: string,
    runId: string,
    params: { stream?: "output" | "stderr"; offset?: number; maxBytes?: number } = {},
    signal?: AbortSignal,
  ) => {
    const qs = new URLSearchParams();
    if (params.stream) qs.set("stream", params.stream);
    if (params.offset !== undefined) qs.set("offset", String(params.offset));
    if (params.maxBytes !== undefined) qs.set("maxBytes", String(params.maxBytes));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson<OutputSliceResponse>(
      `/v1/console/desks/${encodeURIComponent(desk)}/runs/${encodeURIComponent(runId)}/output${suffix}`,
      { signal },
    );
  },

  steerRun: (desk: string, runId: string, text: string) =>
    requestJson<{ runId: string; accepted: boolean }>(
      `/v1/console/desks/${encodeURIComponent(desk)}/runs/${encodeURIComponent(runId)}/steer`,
      { method: "POST", body: JSON.stringify({ text }) },
    ),

  cancelRun: (desk: string, runId: string) =>
    requestJson<{ runId: string; status: string }>(
      `/v1/console/desks/${encodeURIComponent(desk)}/runs/${encodeURIComponent(runId)}/cancel`,
      { method: "POST" },
    ),

  listJobs: (desk: string, params: { status?: string; taskId?: string } = {}, signal?: AbortSignal) => {
    const qs = new URLSearchParams();
    if (params.status) qs.set("status", params.status);
    if (params.taskId) qs.set("taskId", params.taskId);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson<{ desk: string; jobs: JobSummary[] }>(
      `/v1/console/desks/${encodeURIComponent(desk)}/jobs${suffix}`,
      { signal },
    );
  },

  readJobOutput: (
    desk: string,
    jobId: string,
    params: { offset?: number; maxBytes?: number } = {},
    signal?: AbortSignal,
  ) => {
    const qs = new URLSearchParams();
    if (params.offset !== undefined) qs.set("offset", String(params.offset));
    if (params.maxBytes !== undefined) qs.set("maxBytes", String(params.maxBytes));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson<OutputSliceResponse>(
      `/v1/console/desks/${encodeURIComponent(desk)}/jobs/${encodeURIComponent(jobId)}/output${suffix}`,
      { signal },
    );
  },

  cancelJob: (desk: string, jobId: string) =>
    requestJson<{ jobId: string; status: string }>(
      `/v1/console/desks/${encodeURIComponent(desk)}/jobs/${encodeURIComponent(jobId)}/cancel`,
      { method: "POST" },
    ),

  // === Desk Assets & Capabilities ===
  listMemory: (desk: string, params: { type?: MemoryType; q?: string } = {}) => {
    const qs = new URLSearchParams();
    if (params.type) qs.set("type", params.type);
    if (params.q) qs.set("q", params.q);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson<MemoryListResponse>(`/v1/console/desks/${encodeURIComponent(desk)}/memory${suffix}`);
  },

  getMemoryEntry: (desk: string, name: string) =>
    requestJson<MemoryDetailResponse>(
      `/v1/console/desks/${encodeURIComponent(desk)}/memory/${encodeURIComponent(name)}`,
    ),

  saveMemoryEntry: (
    desk: string,
    name: string,
    payload: { type: MemoryType; description: string; details?: string; promote?: boolean },
  ) =>
    requestJson<{ saved: true; desk: string; name: string }>(
      `/v1/console/desks/${encodeURIComponent(desk)}/memory/${encodeURIComponent(name)}`,
      { method: "PUT", body: JSON.stringify(payload) },
    ),

  retryMemoryReflect: (desk: string) =>
    requestJson<{ requeued: number }>(`/v1/console/desks/${encodeURIComponent(desk)}/memory/retry`, {
      method: "POST",
    }),

  forgetMemoryEntry: (desk: string, name: string) =>
    requestJson<{ deleted: boolean; desk: string; name: string }>(
      `/v1/console/desks/${encodeURIComponent(desk)}/memory/${encodeURIComponent(name)}`,
      { method: "DELETE" },
    ),

  listEvolutions: (desk: string, signal?: AbortSignal) =>
    requestJson<EvolutionsListResponse>(`/v1/console/desks/${encodeURIComponent(desk)}/evolutions`, { signal }),

  listJournal: (desk: string, signal?: AbortSignal) =>
    requestJson<JournalListResponse>(`/v1/console/desks/${encodeURIComponent(desk)}/journal`, { signal }),

  getJournalDay: (desk: string, date: string, signal?: AbortSignal) =>
    requestJson<JournalDayResponse>(
      `/v1/console/desks/${encodeURIComponent(desk)}/journal/${encodeURIComponent(date)}`,
      { signal },
    ),

  listEvents: (desk: string, signal?: AbortSignal) =>
    requestJson<{ desk: string; events: EventItem[] }>(`/v1/console/desks/${encodeURIComponent(desk)}/events`, {
      signal,
    }),

  getEventHistory: (desk: string, params: { name?: string; limit?: number } = {}, signal?: AbortSignal) => {
    const qs = new URLSearchParams();
    if (params.name) qs.set("name", params.name);
    if (params.limit !== undefined) qs.set("limit", String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson<{ desk: string; name?: string; records: EventHistoryRecord[] }>(
      `/v1/console/desks/${encodeURIComponent(desk)}/events/history${suffix}`,
      { signal },
    );
  },

  triggerEvent: (desk: string, name: string) =>
    requestJson<{ triggered: true; desk: string; name: string; kind: "text" | "task"; taskId?: string }>(
      `/v1/console/desks/${encodeURIComponent(desk)}/events/${encodeURIComponent(name)}/trigger`,
      { method: "POST" },
    ),

  deleteEvent: (desk: string, name: string) =>
    requestJson<{ deleted: boolean; desk: string; name: string }>(
      `/v1/console/desks/${encodeURIComponent(desk)}/events/${encodeURIComponent(name)}`,
      { method: "DELETE" },
    ),

  listSkills: (signal?: AbortSignal) => requestJson<SkillsListResponse>("/v1/console/skills", { signal }),

  getSkillDetail: (name: string, signal?: AbortSignal) =>
    requestJson<SkillDetailResponse>(`/v1/console/skills/${encodeURIComponent(name)}`, { signal }),

  listSubAgents: (signal?: AbortSignal) => requestJson<SubAgentsCatalogResponse>("/v1/console/subagents", { signal }),

  getMcpStatus: (signal?: AbortSignal) => requestJson<McpStatusResponse>("/v1/console/mcp", { signal }),

  reloadMcp: () => requestJson<McpStatusResponse>("/v1/console/mcp/reload", { method: "POST" }),

  getSettingsDoctor: (signal?: AbortSignal) => requestJson<DoctorReport>("/v1/console/settings/doctor", { signal }),

  reloadAllSessions: () => requestJson<ReloadAllResult>("/v1/console/settings/reload-all", { method: "POST" }),

  // === Workspace Browsing & Live Git Review ===
  getDeskTree: (desk: string, params: { scope?: "cwd" | "desk"; dir?: string } = {}, signal?: AbortSignal) => {
    const qs = new URLSearchParams();
    if (params.scope) qs.set("scope", params.scope);
    if (params.dir) qs.set("dir", params.dir);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson<DeskTreeResponse>(`/v1/console/desks/${encodeURIComponent(desk)}/tree${suffix}`, { signal });
  },

  getFileSuggestions: (desk: string, params: { scope?: "tracked" | "all"; q?: string } = {}, signal?: AbortSignal) => {
    const qs = new URLSearchParams();
    if (params.scope) qs.set("scope", params.scope);
    if (params.q !== undefined) qs.set("q", params.q);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson<FileSuggestionsResponse>(
      `/v1/console/desks/${encodeURIComponent(desk)}/file-suggestions${suffix}`,
      { signal },
    );
  },

  getDeskGitStatus: (desk: string, signal?: AbortSignal) =>
    requestJson<DeskGitStatusResponse>(`/v1/console/desks/${encodeURIComponent(desk)}/git/status`, { signal }),

  getDeskGitDiff: (
    desk: string,
    params: { scope?: DeskGitDiffScope; file?: string; context?: number } = {},
    signal?: AbortSignal,
  ) => {
    const qs = new URLSearchParams();
    if (params.scope) qs.set("scope", params.scope);
    if (params.file) qs.set("file", params.file);
    if (params.context !== undefined) qs.set("context", String(params.context));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson<DeskGitDiffResponse>(`/v1/console/desks/${encodeURIComponent(desk)}/git/diff${suffix}`, {
      signal,
    });
  },

  // === Private Input (Zero-Chat Secret Entry) ===
  getPrivateInput: (requestId: string, signal?: AbortSignal) =>
    requestJson<PrivateInputSummary>(`/v1/console/private-inputs/${encodeURIComponent(requestId)}`, { signal }),

  submitPrivateInput: (requestId: string, value: string) =>
    requestJson<PrivateInputSummary & { notified?: boolean }>(
      `/v1/console/private-inputs/${encodeURIComponent(requestId)}/submit`,
      { method: "POST", body: JSON.stringify({ value }) },
    ),

  cancelPrivateInput: (requestId: string) =>
    requestJson<PrivateInputSummary & { notified?: boolean }>(
      `/v1/console/private-inputs/${encodeURIComponent(requestId)}/cancel`,
      { method: "POST" },
    ),

  notifyPrivateInput: (requestId: string) =>
    requestJson<PrivateInputSummary & { notified?: boolean }>(
      `/v1/console/private-inputs/${encodeURIComponent(requestId)}/notify`,
      { method: "POST" },
    ),
};

export function buildRawFileUrl(desk: string, scope: "cwd" | "desk", relativePath: string): string {
  const cleaned = relativePath.replace(/^\/+/, "");
  const encodedPath = cleaned
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return resolveAppUrl(`/v1/console/desks/${encodeURIComponent(desk)}/raw/${scope}/${encodedPath}`);
}
