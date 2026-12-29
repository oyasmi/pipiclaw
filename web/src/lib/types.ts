import type {
  ConsoleContextReport,
  ConsoleDeskSummary,
  ConsoleGlobalEvent,
  ConsoleModelOption,
  ConsoleModelsCatalog,
  ConsoleRuntimeSnapshot,
  ConsoleTurnPhase,
  ConsoleUsageReport,
  ConsoleUsageSummary,
} from "../../../src/webapi/console/wire-types";

export type {
  ConsoleContextReport as ContextReport,
  ConsoleDeskSummary as DeskSummary,
  ConsoleGlobalEvent,
  ConsoleModelOption as ModelOption,
  ConsoleModelsCatalog as ModelsCatalog,
  ConsoleRuntimeSnapshot as RuntimeSnapshot,
  ConsoleTurnPhase as TurnPhase,
  ConsoleUsageReport as UsageReport,
  ConsoleUsageSummary as UsageSummary,
};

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
  completionOrder?: number;
  turnPhase: ConsoleTurnPhase;
  unread: boolean;
  hasError: boolean;
  lastPreview: string;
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
  pipiclaw_diff?: string;
  pipiclaw_private_input?: {
    requestId: string;
    resolvedPath: string;
    purpose: string;
    status: "waiting" | "writing" | "saved" | "cancelled" | "expired" | "failed";
    expiresAt: number;
  };
  pipiclaw_level?: "error" | "warning" | "notice";
  pipiclaw_attachment?: PipiclawAttachmentInfo;
  pipiclaw_response_id?: string;
  pipiclaw_created_at?: number;
  pipiclaw_can_fork?: boolean;
}

export interface DocumentPreviewTarget {
  desk: string;
  scope: "cwd" | "desk";
  path: string;
  title: string;
  rawUrl: string;
}
