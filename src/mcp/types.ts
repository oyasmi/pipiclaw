/**
 * Public contracts for the L5 daemon-wide MCP client (`src/mcp/`).
 *
 * Types-only leaf so `tools/`, `agent/`, `commands/router.ts`, and `runtime/` can depend on
 * `McpManagerPort` without pulling in protocol runtime code when no MCP servers are enabled.
 */
import type { PipiclawMcpToolsConfig } from "../config/tools.js";

export type McpServerState = "idle" | "connecting" | "connected" | "disconnected" | "failed" | "closed";

export interface McpToolInfo {
	server: string;
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
	readOnly?: boolean;
	destructive?: boolean;
}

export interface McpServerPromptSummary {
	name: string;
	description?: string;
	transport: "stdio" | "http";
}

export interface McpServerStatus {
	name: string;
	transport: "stdio" | "http";
	enabled: boolean;
	description?: string;
	state: McpServerState;
	toolCount?: number;
	error?: string;
	missingEnvVars?: string[];
	/** Redacted display target (command or URL without credentials) for `/mcp` and `doctor`. */
	target: string;
}

export interface McpDiscoverQuery {
	server?: string;
	query?: string;
	tool?: string;
	signal?: AbortSignal;
}

export type McpDiscoverOutcome =
	| {
			kind: "schema";
			tool: McpToolInfo;
	  }
	| {
			kind: "list";
			cached?: boolean;
			tools: McpToolInfo[];
			totalMatched: number;
			unavailable: Array<{ server: string; reason: string }>;
	  };

export type McpContentBlock = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

export interface McpCallInput {
	server: string;
	tool: string;
	arguments?: Record<string, unknown>;
	deskDir?: string;
	signal?: AbortSignal;
}

export interface McpCallResult {
	content: McpContentBlock[];
	isError: boolean;
	savedFiles: string[];
	truncated: boolean;
}

export interface McpManagerPort {
	hasEnabledServers(): boolean;
	listEnabledServerSummaries(): McpServerPromptSummary[];
	getServerStatuses(): McpServerStatus[];
	resolveDirectCallHint?(toolName: string): { server: string; tool?: string } | undefined;
	discover(input: McpDiscoverQuery): Promise<McpDiscoverOutcome>;
	callTool(input: McpCallInput): Promise<McpCallResult>;
	reload(config: PipiclawMcpToolsConfig): Promise<void>;
	closeAll(timeoutMs?: number): Promise<void>;
}
