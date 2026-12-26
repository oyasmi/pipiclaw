export interface PrincipalInfo {
  name: string;
  desks: string[] | null;
  local?: boolean;
}

export interface SessionProbeResponse {
  authenticated: boolean;
  principal?: PrincipalInfo;
  version: string;
  capabilities: {
    dingtalkEnabled: boolean;
    webEnabled: boolean;
  };
}

export interface DeskSummary {
  name: string;
  deskDir: string;
  cwd: string;
  customCwd?: string;
  archived: boolean;
  archivedAt?: string;
  availability: "available" | "missing" | "invalid";
  reason?: string;
  boundChannels: number;
  activeTasks: number;
  waitingDecisionTasks: number;
  runningRuns: number;
  runningJobs: number;
}

export type TurnPhase = "idle" | "dispatching" | "preparing" | "streaming" | "finishing";

export interface ConversationSummary {
  id: string;
  channelId: string;
  title: string;
  customTitle: boolean;
  desk: string;
  pinned: boolean;
  createdAt: number;
  updatedAt: number;
  responseCount: number;
  latestResponseId: string | null;
  turnPhase: TurnPhase;
  unread: boolean;
  hasError: boolean;
  lastPreview: string;
}

export interface ModelOption {
  ref: string;
  provider: string;
  id: string;
  name: string;
  reasoning: boolean;
  vision: boolean;
  contextWindow: number;
  configured: boolean;
}

export interface ModelsCatalog {
  defaultModel: string | null;
  automaticModel?: string | null;
  defaultThinking: string;
  availableThinkingLevels: string[];
  models: ModelOption[];
}

export interface RuntimeSnapshot {
  channelId: string;
  desk: string;
  deskDir: string;
  cwd: string;
  model: string;
  modelConfigured: boolean;
  thinkingLevel: string;
  availableThinkingLevels: string[];
  contextTokens?: number;
  contextWindow: number;
  fallback?: { primary: string; cooldownUntilMs: number };
  turnPhase: TurnPhase;
  stopRequested: boolean;
  isCompacting: boolean;
  activeRunner: boolean;
  cacheHitRate?: number;
  background: {
    activeTasks: number;
    waitingDecisionTasks: number;
    runningRuns: number;
    runningJobs: number;
  };
}

export interface ContextReport {
  markdown: string;
  totalUnits: number;
  runtimeAuthoredUnits: number;
  estimatedTokens: number;
  toolSchemaUnits: number;
  toolSchemaTargetUnits: number;
  toolCount: number;
  tools: string[];
  skills: Array<{ name: string; description: string }>;
  sections: Array<{
    id: string;
    source: string;
    cacheClass: string;
    injectedUnits: number;
    truncated: boolean;
  }>;
  lastTurn?: {
    durableMemoryUnits: number;
    taskDigestUnits: number;
    channelCapsuleUnits: number;
    userMessageChars: number;
  };
  sessionUsage?: {
    input: number;
    cacheRead: number;
    cacheWrite: number;
    cacheHitRate?: number;
  };
}

export interface UsageSummary {
  totalCost: number;
  totalTokens: number;
  entryCount: number;
  byKind: Record<string, number>;
  byModel: Record<string, number>;
  byChannel: Record<string, number>;
  byTask: Record<string, number>;
  unknownUsageCount: number;
  unknownCostCount: number;
}

export interface UsageReport {
  mode: "default" | "7d" | "month";
  desk?: string;
  channelId?: string;
  windows: Array<{
    title: string;
    since: string;
    until: string;
    desk: UsageSummary;
    conversation?: UsageSummary;
    global?: UsageSummary;
  }>;
}

export interface CommandSubSpec {
  name: string;
  args?: string;
  description: string;
  example?: string;
}

export interface CommandSpec {
  name: string;
  argumentHint?: string;
  description: string;
  examples?: string[];
  availableWhileBusy?: boolean;
  subcommands?: CommandSubSpec[];
}

export interface CommandsCatalog {
  builtIn: CommandSpec[];
  session: CommandSpec[];
}

export interface PipiclawAttachmentInfo {
  id: string;
  fileName: string;
  kind: "image" | "file";
  mimeType: string;
  bytes: number;
  url: string;
  relativeSourcePath?: string;
}

export interface WireMessagePart {
  type: string;
  text?: string;
  image_url?: string;
  filename?: string;
}

export interface WireConversationItem {
  id: string;
  type: "message" | "reasoning" | "mcp_call";
  role?: "user" | "assistant" | "system" | "developer";
  status?: string;
  phase?: "commentary" | "final_answer";
  content?: WireMessagePart[];
  summary?: Array<{ type: string; text: string }>;
  name?: string;
  arguments?: string;
  output?: string | null;
  error?: { type?: string; content?: string } | null;
  pipiclaw_failure?: string;
  pipiclaw_level?: "error" | "warning" | "notice";
  pipiclaw_attachment?: PipiclawAttachmentInfo;
}

export interface DocumentPreviewTarget {
  desk: string;
  scope: "cwd" | "desk";
  path: string;
  title: string;
  rawUrl: string;
}

export type ConsoleGlobalEvent =
  | { type: "conversation.updated"; conversationId: string; desk?: string; reason: string }
  | { type: "desk.updated"; desk: string; reason: string }
  | {
      type: "task.updated";
      desk: string;
      taskId: string;
      state?: string;
      waitingKind?: string;
      paused?: boolean;
      archived?: boolean;
      reason: string;
    }
  | {
      type: "run.updated";
      desk: string;
      runId: string;
      taskId?: string;
      status?: string;
      stalled?: boolean;
      progressStep?: number;
      reason?: string;
    }
  | { type: "job.updated"; desk: string; jobId: string; taskId?: string; status?: string; reason?: string }
  | { type: "assets.updated"; desk?: string; kind: "memory" | "journal" | "events" | "skills" | "mcp" }
  | { type: "runtime.notice"; desk?: string; level: "info" | "warn" | "error"; message: string };
