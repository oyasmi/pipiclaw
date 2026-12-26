/**
 * Daemon-wide singleton MCP connection pool (`McpManager`).
 *
 * Design invariants:
 * - At most one connection per configured server across all channels, desks, and TaskLane steps.
 * - Lazy connect on first discovery/call so daemon startup never blocks on external servers.
 * - Per-server serial queue prevents concurrent connect/reconnect/reload races.
 * - Read-only `listTools` retries once after reconnect on a broken connection; `callTool` NEVER
 *   auto-replays after dispatch to prevent duplicate external side effects.
 * - Local argument pre-validation catches missing/mistyped parameters before hitting the server
 *   and raises `RecoverableToolError` with a compact parameter schema so the model fixes in 1 turn.
 * - Large text outputs and binary/image artifacts spill under `<deskDir>/inbox/mcp/` with bounded
 *   retention and actionable paths (enabling direct `read` or `send_media` follow-up).
 */
import { readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { McpClient, Tool as McpProtocolTool } from "@earendil-works/pi-mcp";
import type { PipiclawMcpToolsConfig } from "../config/tools.js";
import * as log from "../log.js";
import { DEFAULT_SECURITY_CONFIG } from "../security/config.js";
import type { SecurityConfig } from "../security/types.js";
import { writeFileAtomically } from "../shared/atomic-file.js";
import { RecoverableToolError } from "../shared/recoverable-error.js";
import { createSerialQueue } from "../shared/serial-queue.js";
import { clipText, errorMessage } from "../shared/text-utils.js";
import { isPlainObject } from "../shared/type-guards.js";
import { type ResolvedMcpServer, resolveMcpServers } from "./config.js";
import { createDefaultMcpTransportFactory, type McpTransportFactory } from "./transport.js";
import type {
	McpCallInput,
	McpCallResult,
	McpContentBlock,
	McpDiscoverOutcome,
	McpDiscoverQuery,
	McpManagerPort,
	McpServerPromptSummary,
	McpServerState,
	McpServerStatus,
	McpToolInfo,
} from "./types.js";

const CONNECT_TIMEOUT_MS = 15_000;
const CALL_TIMEOUT_MS = 60_000;
const TOOL_LIST_CACHE_TTL_MS = 5 * 60_000;
const MAX_DISCOVER_RESULTS = 40;
const MAX_INBOX_MCP_FILES = 100;
const INBOX_MCP_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;

interface LiveServerSlot {
	resolved: ResolvedMcpServer;
	state: McpServerState;
	client?: McpClient;
	tools?: McpToolInfo[];
	toolsFetchedAt?: number;
	error?: string;
}

export interface McpManagerOptions {
	initialConfig: PipiclawMcpToolsConfig;
	getSecurityConfig?: () => SecurityConfig;
	env?: NodeJS.ProcessEnv;
	/** Optional override for deterministic offline tests (e.g. `PipeTransport`). */
	transportFactory?: McpTransportFactory;
	clientVersion?: string;
	connectTimeoutMs?: number;
	callTimeoutMs?: number;
}

function sanitizeSegment(input: string, max = 32): string {
	return (input.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, max) || "mcp").replace(/^\.+/, "_");
}

function extensionForMime(mimeType: string): string {
	switch (mimeType.toLowerCase()) {
		case "image/png":
			return ".png";
		case "image/jpeg":
		case "image/jpg":
			return ".jpg";
		case "image/webp":
			return ".webp";
		case "image/gif":
			return ".gif";
		default:
			return ".bin";
	}
}

async function pruneMcpInbox(dir: string, now: number): Promise<void> {
	let files: string[];
	try {
		files = await readdir(dir);
	} catch {
		return;
	}
	const entries: Array<{ name: string; mtimeMs: number }> = [];
	for (const name of files) {
		try {
			const info = await stat(join(dir, name));
			entries.push({ name, mtimeMs: info.mtimeMs });
		} catch {
			// Ignore concurrent removal.
		}
	}
	const cutoff = now - INBOX_MCP_RETENTION_MS;
	const kept: Array<{ name: string; mtimeMs: number }> = [];
	for (const entry of entries) {
		if (entry.mtimeMs < cutoff) {
			await unlink(join(dir, entry.name)).catch(() => undefined);
		} else {
			kept.push(entry);
		}
	}
	if (kept.length > MAX_INBOX_MCP_FILES) {
		kept.sort((a, b) => a.mtimeMs - b.mtimeMs);
		for (const entry of kept.slice(0, kept.length - MAX_INBOX_MCP_FILES)) {
			await unlink(join(dir, entry.name)).catch(() => undefined);
		}
	}
}

/** Compact, human/model-readable rendering of an MCP tool's JSON Schema parameters. */
export function formatMcpToolSchema(tool: McpToolInfo): string {
	const schema = tool.inputSchema;
	const props = isPlainObject(schema.properties) ? schema.properties : {};
	const required = new Set(Array.isArray(schema.required) ? schema.required.filter((x) => typeof x === "string") : []);
	const flags: string[] = [];
	if (tool.readOnly) flags.push("readOnly");
	if (tool.destructive) flags.push("destructive");
	const header = `${tool.server}/${tool.name}${flags.length > 0 ? ` [${flags.join(", ")}]` : ""}`;
	const lines = [header, tool.description || "(no description)"];
	const propKeys = Object.keys(props);
	if (propKeys.length === 0) {
		lines.push("Parameters: none (pass arguments: {})");
	} else {
		lines.push("Parameters:");
		for (const key of propKeys) {
			const def = isPlainObject(props[key]) ? props[key] : {};
			const typeStr = Array.isArray(def.type)
				? def.type.join("|")
				: typeof def.type === "string"
					? def.type
					: Array.isArray(def.enum)
						? "enum"
						: "any";
			const enumNote = Array.isArray(def.enum) ? ` enum=${JSON.stringify(def.enum.slice(0, 10))}` : "";
			const desc =
				typeof def.description === "string" && def.description.trim()
					? ` — ${clipText(def.description, 120, { collapseWhitespace: true })}`
					: "";
			const reqTag = required.has(key) ? "required" : "optional";
			lines.push(`- ${key} (${typeStr}, ${reqTag}${enumNote})${desc}`);
		}
	}
	lines.push(`Call via: mcp_call({ server: "${tool.server}", tool: "${tool.name}", arguments: { ... } })`);
	return lines.join("\n");
}

function matchesJsonType(value: unknown, expected: string): boolean {
	switch (expected) {
		case "string":
			return typeof value === "string";
		case "number":
			return typeof value === "number" && Number.isFinite(value);
		case "integer":
			return typeof value === "number" && Number.isInteger(value);
		case "boolean":
			return typeof value === "boolean";
		case "array":
			return Array.isArray(value);
		case "object":
			return isPlainObject(value);
		case "null":
			return value === null;
		default:
			return true;
	}
}

/**
 * Lightweight, forgiving local validation against an MCP tool's top-level object schema.
 * Catches missing required keys, wrong primitive/container types, disallowed enum values, and
 * unknown keys when `additionalProperties: false` before sending a call over the wire.
 */
export function validateMcpArguments(schema: Record<string, unknown>, args: Record<string, unknown>): string[] {
	const errors: string[] = [];
	const props = isPlainObject(schema.properties) ? schema.properties : {};
	const required = Array.isArray(schema.required)
		? schema.required.filter((x): x is string => typeof x === "string")
		: [];

	for (const key of required) {
		if (!Object.hasOwn(args, key) || args[key] === undefined) {
			errors.push(`missing required argument "${key}"`);
		}
	}
	if (schema.additionalProperties === false) {
		for (const key of Object.keys(args)) {
			if (!Object.hasOwn(props, key)) {
				errors.push(`unexpected argument "${key}"`);
			}
		}
	}
	for (const [key, value] of Object.entries(args)) {
		if (value === undefined) continue;
		const def = props[key];
		if (!isPlainObject(def)) continue;
		if (typeof def.type === "string") {
			if (!matchesJsonType(value, def.type)) {
				errors.push(`argument "${key}" must be of type ${def.type}`);
			}
		} else if (Array.isArray(def.type)) {
			const allowed = def.type.filter((t): t is string => typeof t === "string");
			if (allowed.length > 0 && !allowed.some((t) => matchesJsonType(value, t))) {
				errors.push(`argument "${key}" must be one of types ${allowed.join("|")}`);
			}
		}
		if (Array.isArray(def.enum) && !def.enum.some((candidate) => candidate === value)) {
			errors.push(`argument "${key}" must be one of ${JSON.stringify(def.enum.slice(0, 10))}`);
		}
	}
	return errors;
}

/**
 * Format a safe, credential-free Chinese error summary for MCP connect/discover failures.
 * Walks `.cause` reading only structured metadata (`status`, `code`, `name`) — never `.message` or `.body`.
 */
export function formatMcpFailureMessage(
	transport: "http" | "stdio",
	error: unknown,
	action: "connect" | "discover",
): string {
	const prefix = action === "connect" ? "连接失败" : "未能获取工具";
	const seen = new Set<unknown>();
	let cur: unknown = error;
	for (let depth = 0; depth < 4 && cur != null && typeof cur === "object" && !seen.has(cur); depth++) {
		seen.add(cur);
		const record = cur as { status?: unknown; code?: unknown; name?: unknown; cause?: unknown };
		if (
			typeof record.status === "number" &&
			Number.isInteger(record.status) &&
			record.status >= 400 &&
			record.status <= 599
		) {
			if (record.status === 401 || record.status === 403) {
				return `${prefix}（HTTP ${record.status}），请检查请求头中的认证凭据。`;
			}
			return `${prefix}（HTTP ${record.status}），请检查服务地址、请求头与网络连通性。`;
		}
		if (typeof record.code === "string") {
			if (record.code === "ECONNREFUSED") return `${prefix}（连接被拒绝），请检查服务地址与端口。`;
			if (record.code === "ENOTFOUND") return `${prefix}（域名无法解析），请检查服务地址与网络设置。`;
			if (record.code === "ETIMEDOUT") return `${prefix}（连接超时），请检查网络连通性。`;
			if (record.code === "ENOENT" && transport === "stdio") {
				return `${prefix}（未找到可执行命令），请检查启动命令与 PATH。`;
			}
		}
		if (cur instanceof Error && (cur.name === "TimeoutError" || cur.name === "AbortError")) {
			return `${prefix}（连接超时），请检查服务响应与网络连通性。`;
		}
		cur = record.cause;
	}
	return transport === "http"
		? `${prefix}，请检查服务地址、请求头与网络连通性。`
		: `${prefix}，请检查启动命令、参数、工作目录与环境变量。`;
}

export class McpManager implements McpManagerPort {
	private readonly slots = new Map<string, LiveServerSlot>();
	private readonly queue = createSerialQueue<string>();
	private readonly reloadQueue = createSerialQueue<"reload">();
	private readonly transportFactory: McpTransportFactory;
	private readonly env: NodeJS.ProcessEnv;
	private readonly clientVersion: string;
	private readonly connectTimeoutMs: number;
	private readonly callTimeoutMs: number;
	private saveSeq = 0;
	private closed = false;

	constructor(options: McpManagerOptions) {
		this.env = options.env ?? process.env;
		this.clientVersion = options.clientVersion ?? "0.9.8";
		this.connectTimeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
		this.callTimeoutMs = options.callTimeoutMs ?? CALL_TIMEOUT_MS;
		const getSec = options.getSecurityConfig ?? (() => DEFAULT_SECURITY_CONFIG);
		this.transportFactory = options.transportFactory ?? createDefaultMcpTransportFactory(getSec);
		this.syncInitialConfig(options.initialConfig);
	}

	private syncInitialConfig(config: PipiclawMcpToolsConfig): void {
		for (const resolved of resolveMcpServers(config, this.env)) {
			this.slots.set(resolved.name, {
				resolved,
				state: resolved.enabled ? "idle" : "closed",
				...(resolved.configError ? { error: resolved.configError } : {}),
			});
		}
	}

	private isSlotUsable(slot: LiveServerSlot): boolean {
		return (
			slot.resolved.enabled && slot.resolved.missingEnvVars.length === 0 && slot.resolved.configError === undefined
		);
	}

	hasEnabledServers(): boolean {
		for (const slot of this.slots.values()) {
			if (this.isSlotUsable(slot)) return true;
		}
		return false;
	}

	listEnabledServerSummaries(): McpServerPromptSummary[] {
		const summaries: McpServerPromptSummary[] = [];
		for (const slot of this.slots.values()) {
			if (!this.isSlotUsable(slot)) continue;
			summaries.push({
				name: slot.resolved.name,
				transport: slot.resolved.transport,
				...(slot.resolved.description ? { description: slot.resolved.description } : {}),
			});
		}
		return summaries.sort((a, b) => a.name.localeCompare(b.name));
	}

	getServerStatuses(): McpServerStatus[] {
		return [...this.slots.values()]
			.sort((a, b) => a.resolved.name.localeCompare(b.resolved.name))
			.map((slot) => ({
				name: slot.resolved.name,
				transport: slot.resolved.transport,
				enabled: slot.resolved.enabled,
				...(slot.resolved.description ? { description: slot.resolved.description } : {}),
				state: slot.state,
				...(slot.tools ? { toolCount: slot.tools.length } : {}),
				...(slot.error ? { error: slot.error } : {}),
				...(slot.resolved.missingEnvVars.length > 0 ? { missingEnvVars: [...slot.resolved.missingEnvVars] } : {}),
				target: slot.resolved.target,
			}));
	}

	/** Pure in-memory lookup mapping a hallucinated direct tool call to an enabled MCP server/tool. */
	resolveDirectCallHint(toolName: string): { server: string; tool?: string } | undefined {
		const raw = toolName.trim();
		if (!raw) return undefined;
		const usable: LiveServerSlot[] = [];
		for (const slot of this.slots.values()) {
			if (this.isSlotUsable(slot)) usable.push(slot);
		}
		if (usable.length === 0) return undefined;

		const normalizeServer = (name: string) => name.toLowerCase().replace(/-/g, "_");
		const findSlot = (candidate: string): LiveServerSlot | undefined => {
			const lower = candidate.toLowerCase();
			const norm = normalizeServer(candidate);
			return (
				usable.find((slot) => slot.resolved.name.toLowerCase() === lower) ??
				usable.find((slot) => normalizeServer(slot.resolved.name) === norm)
			);
		};
		const resolveToolName = (slot: LiveServerSlot, candidate: string): string => {
			const lower = candidate.toLowerCase();
			return slot.tools?.find((t) => t.name.toLowerCase() === lower)?.name ?? candidate;
		};

		// 1. `mcp__<server>__<tool>`
		if (raw.startsWith("mcp__")) {
			const rest = raw.slice("mcp__".length);
			const sep = rest.indexOf("__");
			if (sep > 0 && sep + 2 < rest.length) {
				const slot = findSlot(rest.slice(0, sep));
				if (slot) return { server: slot.resolved.name, tool: resolveToolName(slot, rest.slice(sep + 2)) };
			}
		}

		// 2. `<server>/<tool>`, `<server>__<tool>`, or `<server>.<tool>`
		for (const delimiter of ["/", "__", "."] as const) {
			const sep = raw.indexOf(delimiter);
			if (sep > 0 && sep + delimiter.length < raw.length) {
				const slot = findSlot(raw.slice(0, sep));
				if (slot) {
					return {
						server: slot.resolved.name,
						tool: resolveToolName(slot, raw.slice(sep + delimiter.length)),
					};
				}
			}
		}

		// 3. Unique cached tool name match across usable servers
		const lowerRaw = raw.toLowerCase();
		const cachedMatches: Array<{ server: string; tool: string }> = [];
		for (const slot of usable) {
			const hit = slot.tools?.find((t) => t.name.toLowerCase() === lowerRaw);
			if (hit) cachedMatches.push({ server: slot.resolved.name, tool: hit.name });
		}
		if (cachedMatches.length === 1) return cachedMatches[0];

		// 4. Bare server name
		const serverSlot = findSlot(raw);
		if (serverSlot) return { server: serverSlot.resolved.name };

		return undefined;
	}

	private async connectSlotUnlocked(slot: LiveServerSlot): Promise<McpClient> {
		if (this.closed) throw new Error("MCP manager is shutting down.");
		if (!slot.resolved.enabled) throw new RecoverableToolError(`MCP server "${slot.resolved.name}" is disabled.`);
		if (slot.resolved.missingEnvVars.length > 0) {
			throw new Error(
				`MCP server "${slot.resolved.name}" is missing required environment variable(s): ${slot.resolved.missingEnvVars.join(", ")}.`,
			);
		}
		if (slot.resolved.configError) {
			throw new Error(`MCP server "${slot.resolved.name}" configuration error: ${slot.resolved.configError}`);
		}
		if (slot.client && slot.client.connectionState === "connected") {
			return slot.client;
		}

		slot.state = "connecting";
		slot.error = undefined;
		const { McpClient: PiMcpClient } = await import("@earendil-works/pi-mcp");
		const client = new PiMcpClient({
			name: "pipiclaw",
			version: this.clientVersion,
			connectTimeoutMs: this.connectTimeoutMs,
			requestTimeoutMs: this.callTimeoutMs,
		});
		client.onNotification("notifications/tools/list_changed", () => {
			slot.tools = undefined;
			slot.toolsFetchedAt = undefined;
		});
		client.onClose(() => {
			if (slot.client === client) {
				slot.client = undefined;
				slot.tools = undefined;
				slot.toolsFetchedAt = undefined;
				if (slot.state !== "closed") slot.state = "disconnected";
			}
		});
		client.onError((err) => {
			log.logWarn("mcp.server.error", "MCP server error", {
				reason: err instanceof Error ? err.name : "MCP transport error",
				fields: { server: slot.resolved.name },
			});
		});

		try {
			const transport = await this.transportFactory(slot.resolved);
			if (this.closed) {
				slot.state = "closed";
				await transport.close?.().catch(() => undefined);
				throw new Error("MCP manager is shutting down.");
			}
			await client.connect(transport);
			if (this.closed) {
				slot.state = "closed";
				await client.close().catch(() => undefined);
				throw new Error("MCP manager is shutting down.");
			}
			slot.client = client;
			slot.state = "connected";
			slot.error = undefined;
			log.logInfoEvent("mcp.server.connected", "MCP server connected", {
				fields: { server: slot.resolved.name, transport: slot.resolved.transport },
			});
			return client;
		} catch (error) {
			slot.state = this.closed ? "closed" : "failed";
			slot.error = this.closed ? undefined : formatMcpFailureMessage(slot.resolved.transport, error, "connect");
			await client.close().catch(() => undefined);
			throw error;
		}
	}

	private async listServerTools(
		slot: LiveServerSlot,
		signal?: AbortSignal,
	): Promise<{ tools: McpToolInfo[]; cached: boolean }> {
		return this.queue.run(slot.resolved.name, async () => {
			const now = Date.now();
			if (slot.tools && slot.toolsFetchedAt && now - slot.toolsFetchedAt < TOOL_LIST_CACHE_TTL_MS) {
				return { tools: slot.tools, cached: true };
			}
			const { normalizeMcpInputSchema } = await import("@earendil-works/pi-mcp");
			let hadConnectedTransport = Boolean(slot.client && slot.client.connectionState === "connected");
			const fetchOnce = async (): Promise<McpToolInfo[]> => {
				const client = await this.connectSlotUnlocked(slot);
				hadConnectedTransport = true;
				const rawTools: McpProtocolTool[] = await client.listTools({
					signal,
					timeoutMs: this.connectTimeoutMs,
				});
				return rawTools.map((tool) => ({
					server: slot.resolved.name,
					name: tool.name,
					description: tool.description?.trim() ?? "",
					inputSchema: normalizeMcpInputSchema((tool.inputSchema ?? {}) as Record<string, unknown>),
					...(tool.annotations?.readOnlyHint !== undefined ? { readOnly: tool.annotations.readOnlyHint } : {}),
					...(tool.annotations?.destructiveHint !== undefined
						? { destructive: tool.annotations.destructiveHint }
						: {}),
				}));
			};
			try {
				const tools = await fetchOnce();
				slot.tools = tools;
				slot.toolsFetchedAt = Date.now();
				return { tools, cached: false };
			} catch (firstError) {
				// Read-only discovery may reconnect and retry once only after a live transport dropped.
				if (signal?.aborted || this.closed || !hadConnectedTransport) throw firstError;
				if (slot.client) {
					await slot.client.close().catch(() => undefined);
					slot.client = undefined;
				}
				const tools = await fetchOnce();
				slot.tools = tools;
				slot.toolsFetchedAt = Date.now();
				return { tools, cached: false };
			}
		});
	}

	async discover(input: McpDiscoverQuery): Promise<McpDiscoverOutcome> {
		const targetServer = input.server?.trim();
		const targetTool = input.tool?.trim();
		const keyword = input.query?.trim().toLowerCase();

		if (targetTool && !targetServer) {
			throw new RecoverableToolError('Specify both "server" and "tool" to inspect a tool schema.');
		}
		if (targetServer) {
			const slot = this.slots.get(targetServer);
			if (!slot || !this.isSlotUsable(slot)) {
				const available = this.listEnabledServerSummaries().map((s) => s.name);
				throw new RecoverableToolError(
					`Unknown or unavailable MCP server "${targetServer}". Available enabled servers: ${available.join(", ") || "(none)"}.`,
				);
			}
			const { tools, cached } = await this.listServerTools(slot, input.signal);
			if (targetTool) {
				const found = tools.find((t) => t.name === targetTool);
				if (!found) {
					const suggestions = tools
						.map((t) => t.name)
						.slice(0, 12)
						.join(", ");
					throw new RecoverableToolError(
						`Tool "${targetTool}" not found on MCP server "${targetServer}". Available tools: ${suggestions || "(none)"}.`,
					);
				}
				return { kind: "schema", tool: found };
			}
			const filtered = keyword
				? tools.filter(
						(t) => t.name.toLowerCase().includes(keyword) || t.description.toLowerCase().includes(keyword),
					)
				: tools;
			return {
				kind: "list",
				cached,
				tools: filtered.slice(0, MAX_DISCOVER_RESULTS),
				totalMatched: filtered.length,
				unavailable: [],
			};
		}

		// Discover across all usable servers concurrently; isolate per-server failures.
		const usable = this.slots
			.values()
			.filter((slot) => this.isSlotUsable(slot))
			.toArray()
			.sort((a, b) => a.resolved.name.localeCompare(b.resolved.name));
		const allTools: McpToolInfo[] = [];
		const unavailable: Array<{ server: string; reason: string }> = [];
		await Promise.all(
			usable.map(async (slot) => {
				try {
					const { tools } = await this.listServerTools(slot, input.signal);
					allTools.push(...tools);
				} catch (error) {
					const reason =
						error instanceof RecoverableToolError
							? errorMessage(error)
							: formatMcpFailureMessage(slot.resolved.transport, error, "discover");
					unavailable.push({ server: slot.resolved.name, reason });
				}
			}),
		);
		allTools.sort((a, b) => a.server.localeCompare(b.server) || a.name.localeCompare(b.name));
		const filtered = keyword
			? allTools.filter(
					(t) =>
						t.server.toLowerCase().includes(keyword) ||
						t.name.toLowerCase().includes(keyword) ||
						t.description.toLowerCase().includes(keyword),
				)
			: allTools;
		return {
			kind: "list",
			tools: filtered.slice(0, MAX_DISCOVER_RESULTS),
			totalMatched: filtered.length,
			unavailable: unavailable.sort((a, b) => a.server.localeCompare(b.server)),
		};
	}

	async callTool(input: McpCallInput): Promise<McpCallResult> {
		const serverName = input.server.trim();
		const toolName = input.tool.trim();
		const slot = this.slots.get(serverName);
		if (!slot || !this.isSlotUsable(slot)) {
			const available = this.listEnabledServerSummaries().map((s) => s.name);
			throw new RecoverableToolError(
				`Unknown or unavailable MCP server "${serverName}". Enabled servers: ${available.join(", ") || "(none)"}. Call mcp_discover to inspect available servers.`,
			);
		}

		// Ensure catalog is loaded so we can verify tool existence and pre-validate arguments locally.
		const { tools } = await this.listServerTools(slot, input.signal);
		const toolMeta = tools.find((t) => t.name === toolName);
		if (!toolMeta) {
			throw new RecoverableToolError(
				`Tool "${toolName}" does not exist on MCP server "${serverName}". Call mcp_discover({ server: "${serverName}" }) to list valid tools.`,
			);
		}
		const args = input.arguments ?? {};
		if (!isPlainObject(args)) {
			throw new RecoverableToolError(
				`MCP tool "arguments" must be a JSON object.\n\n${formatMcpToolSchema(toolMeta)}`,
			);
		}
		const validationErrors = validateMcpArguments(toolMeta.inputSchema, args);
		if (validationErrors.length > 0) {
			throw new RecoverableToolError(
				`Invalid arguments for ${serverName}/${toolName}: ${validationErrors.join("; ")}.\n\n${formatMcpToolSchema(toolMeta)}`,
			);
		}

		// Acquire connected client under per-server serial lock, then execute the call outside the lock
		// so parallel tool calls on the same server do not serialize unnecessarily, and NEVER auto-replay
		// a dispatched call on disconnect (prevents duplicate external side effects).
		const client = await this.queue.run(serverName, () => this.connectSlotUnlocked(slot));
		const rawResult = await client.callTool(toolName, args, {
			signal: input.signal,
			timeoutMs: this.callTimeoutMs,
		});

		const { toMcpModelContent, limitMcpContent } = await import("@earendil-works/pi-mcp");
		const savedFiles: string[] = [];
		const inboxDir = input.deskDir ? join(input.deskDir, "inbox", "mcp") : undefined;
		const saveOutput = inboxDir
			? async (data: string | Uint8Array, extension: string): Promise<string> => {
					const ext = extension.startsWith(".") ? extension : `.${extension}`;
					const filename = `${sanitizeSegment(serverName)}-${sanitizeSegment(toolName)}-${Date.now()}-${++this.saveSeq}${ext}`;
					const filePath = join(inboxDir, filename);
					await writeFileAtomically(filePath, typeof data === "string" ? data : Buffer.from(data));
					savedFiles.push(filePath);
					void pruneMcpInbox(inboxDir, Date.now());
					return filePath;
				}
			: undefined;

		const modelContent = await toMcpModelContent(serverName, rawResult, { saveOutput });
		const limited = await limitMcpContent(modelContent, saveOutput);

		const finalBlocks: McpContentBlock[] = [];
		const savedImageNotes: string[] = [];
		for (const block of limited.content) {
			if (block.type === "text") {
				finalBlocks.push({ type: "text", text: block.text });
			} else if (block.type === "image") {
				finalBlocks.push({ type: "image", data: block.data, mimeType: block.mimeType });
				if (saveOutput) {
					try {
						const imgPath = await saveOutput(Buffer.from(block.data, "base64"), extensionForMime(block.mimeType));
						savedImageNotes.push(imgPath);
					} catch {
						// Best-effort image save for send_media reuse.
					}
				}
			}
		}
		if (savedImageNotes.length > 0) {
			finalBlocks.push({
				type: "text",
				text: `Saved image artifact(s): ${savedImageNotes.join(", ")} (you can share via send_media).`,
			});
		}
		if (finalBlocks.length === 0) {
			finalBlocks.push({ type: "text", text: "(empty MCP tool result)" });
		}

		return {
			content: finalBlocks,
			isError: Boolean(rawResult.isError),
			savedFiles,
			truncated: Boolean(limited.fullOutputPath),
		};
	}

	async reload(nextConfig: PipiclawMcpToolsConfig): Promise<void> {
		return this.reloadQueue.run("reload", async () => {
			if (this.closed) return;
			const nextResolved = resolveMcpServers(nextConfig, this.env);
			const nextByName = new Map(nextResolved.map((item) => [item.name, item]));

			// Close removed servers first.
			for (const name of [...this.slots.keys()]) {
				if (!nextByName.has(name)) {
					await this.queue.run(name, async () => {
						const old = this.slots.get(name);
						if (!old) return;
						old.state = "closed";
						const client = old.client;
						old.client = undefined;
						this.slots.delete(name);
						await client?.close().catch(() => undefined);
					});
				}
			}

			// Update changed servers or register newly added ones; leave unchanged connections intact.
			for (const resolved of nextResolved) {
				await this.queue.run(resolved.name, async () => {
					const existing = this.slots.get(resolved.name);
					if (!existing) {
						this.slots.set(resolved.name, {
							resolved,
							state: resolved.enabled ? "idle" : "closed",
							...(resolved.configError ? { error: resolved.configError } : {}),
						});
						return;
					}
					if (existing.resolved.fingerprint === resolved.fingerprint) {
						existing.resolved = resolved; // Keep live connection untouched.
						return;
					}
					const oldClient = existing.client;
					existing.client = undefined;
					existing.tools = undefined;
					existing.toolsFetchedAt = undefined;
					existing.resolved = resolved;
					existing.state = resolved.enabled ? "idle" : "closed";
					existing.error = resolved.configError;
					await oldClient?.close().catch(() => undefined);
				});
			}
		});
	}

	async closeAll(timeoutMs = 3_000): Promise<void> {
		this.closed = true;
		const closers: Promise<void>[] = [];
		for (const slot of this.slots.values()) {
			slot.state = "closed";
			const client = slot.client;
			slot.client = undefined;
			if (client) {
				closers.push(
					client.close().catch((err) => {
						log.logWarn("mcp.server.close_failed", "MCP server close failed", {
							reason: errorMessage(err),
							fields: { server: slot.resolved.name },
						});
					}),
				);
			}
		}
		if (closers.length === 0) return;
		await Promise.race([
			Promise.allSettled(closers),
			new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, timeoutMs);
				timer.unref?.();
			}),
		]);
	}
}
