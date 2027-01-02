import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import type { TSchema } from "typebox";
import { Check } from "typebox/value";
import type { BootstrapPaths } from "../app/home.js";
import { ChannelConfigError, parseChannelConfig } from "../channel/config.js";
import {
	DelegationConfigSchema,
	DingTalkChannelSchema,
	LoggingConfigSchema,
	McpHttpServerSchema,
	McpStdioServerSchema,
	MemoryMaintenanceConfigSchema,
	ModelConfigSchema,
	ToolsConfigSchema,
	WebChannelSchema,
	WebSearchBackendSchema,
	WebToolsConfigSchema,
} from "../config/schema.js";
import type { PipiclawSettingsManager } from "../config/settings.js";
import { loadToolsConfig, MCP_SERVER_NAME_PATTERN } from "../config/tools.js";
import { configureLogging, loggingSnapshot } from "../log.js";
import { formatMcpFailureMessage } from "../mcp/manager.js";
import type { McpManagerPort } from "../mcp/types.js";
import { serializeFileMutation } from "../shared/atomic-file.js";
import { isPlainObject } from "../shared/type-guards.js";
import { parseWebApiConfig } from "../webapi/config.js";
import type { WebConsolePort } from "../webapi/console/port.js";
import type { ConsoleSettingsPort, SaveResult, SearchChoice } from "../webapi/console/settings-types.js";
import { notFound } from "../webapi/errors.js";
import {
	displayAddress,
	EditDocument,
	type Fields,
	fields,
	invalid,
	record,
	safeName,
	string,
	strings,
	validateAddress,
} from "./console-edit.js";
import { providerActions } from "./console-providers.js";
import { collectDoctorReport } from "./doctor.js";

const searchPath = "tools.web.search";
const editable = new Map<string, TSchema>();
function group(prefix: string, properties: Record<string, TSchema>) {
	for (const [key, schema] of Object.entries(properties)) editable.set(`${prefix}.${key}`, schema);
}
group("model", ModelConfigSchema.properties);
group("delegation", DelegationConfigSchema.properties);
group("memoryMaintenance", MemoryMaintenanceConfigSchema.properties);
group("channels.dingtalk", DingTalkChannelSchema.properties);
editable.set("channels.web.autoTitle", WebChannelSchema.properties.autoTitle);
group("tools.tasks", ToolsConfigSchema.properties.tasks.properties);
group("tools.web.fetch", WebToolsConfigSchema.properties.fetch.properties);
group(searchPath, WebSearchBackendSchema.properties);
group(`${searchPath}.fallback`, WebSearchBackendSchema.properties);
editable.set("tools.mcp.enabled", ToolsConfigSchema.properties.mcp.properties.enabled);
editable.set("tools.web.enabled", WebToolsConfigSchema.properties.enabled);
editable.set("tools.web.proxy", WebToolsConfigSchema.properties.proxy);
editable.set("logging.level", LoggingConfigSchema.properties.level);
group("logging.file", LoggingConfigSchema.properties.file.properties);
function changesOf(body: Fields) {
	const changes = new Map<string, unknown>();
	function visit(data: unknown, prefix = "") {
		if (!isPlainObject(data) || prefix.split(".").length > 5) invalid(prefix || "changes");
		for (const [key, value] of Object.entries(data)) {
			if (key.includes(".")) invalid("changes");
			if (!safeName(key)) invalid("changes");
			const path = prefix ? `${prefix}.${key}` : key;
			if (path === `${searchPath}.fallback` && value === null) {
				changes.set(path, null);
				continue;
			}
			const schema = editable.get(path);
			if (schema) {
				if (!Check(schema, value)) invalid(path);
				changes.set(path, value);
			} else if (isPlainObject(value) && Object.keys(value).length) visit(value, path);
			else invalid("changes", "不支持此配置项，请检查设置。");
		}
	}
	visit(body.changes ?? {});
	if (body.unset !== undefined) {
		if (!Array.isArray(body.unset)) invalid("unset");
		for (const key of body.unset) {
			if (typeof key !== "string" || (!editable.has(key) && key !== `${searchPath}.fallback`) || changes.has(key))
				invalid("unset");
			changes.set(key, undefined);
		}
	}
	if (!changes.size) invalid("changes", "请先修改设置。");
	if (changes.has(`${searchPath}.fallback`) && changes.keys().some((k) => k.startsWith(`${searchPath}.fallback.`)))
		invalid("fallback");
	return changes;
}

function search(value: unknown): SearchChoice {
	const s = record(value);
	return {
		provider: string(s.provider) || undefined,
		mode: string(s.mode) || "fast",
		baseUrl: displayAddress(s.baseUrl),
		hasKey: !!string(s.apiKey),
	};
}
function searchFields(root: Fields) {
	return record(record(record(root.tools).web).search);
}
function servers(root: Fields) {
	return record(record(record(root.tools).mcp).servers);
}
function ding(root: Fields) {
	return record(record(root.channels).dingtalk);
}
function template(value: unknown) {
	const text = string(value);
	return text.startsWith("your-") ? "" : text;
}
function cleanList(value: unknown) {
	return strings(value).filter((v) => !v.startsWith("your-"));
}
function dingtalkFingerprint(root: Fields): string {
	const d = ding(root);
	const payload = JSON.stringify({
		enabled: d.enabled === true,
		clientId: template(d.clientId),
		clientSecret: template(d.clientSecret),
		robotCode: template(d.robotCode),
		cardTemplateId: template(d.cardTemplateId),
		cardTemplateKey: string(d.cardTemplateKey) || "content",
		allowFrom: cleanList(d.allowFrom),
		allowFromGroup: cleanList(d.allowFromGroup),
		busyMessageDefault: string(d.busyMessageDefault).toLowerCase() || "steer",
	});
	return createHash("sha256").update(payload).digest("hex");
}
function validateSearch(s: Fields, path: string) {
	if (s.provider === "searxng") validateAddress(s.baseUrl, `${path}.baseUrl`);
	if (s.provider !== undefined && !Check(WebSearchBackendSchema.properties.provider, s.provider))
		invalid(`${path}.provider`);
}

async function validateChannels(doc: EditDocument) {
	const { parseDingTalkConfig } = await import("../dingtalk/config.js");
	try {
		const sections = parseChannelConfig(JSON.stringify(doc.root));
		if (sections.dingtalk) parseDingTalkConfig(sections.dingtalk);
		if (!sections.webapi && !sections.dingtalk) invalid("channels", "至少启用一个渠道。");
		if (sections.web && (!sections.webapi || !parseWebApiConfig(sections.webapi).tcp))
			invalid("channels.webapi", "开启工作台需要 TCP 监听地址。");
	} catch (e) {
		if (e instanceof ChannelConfigError) {
			const field = Object.keys(DingTalkChannelSchema.properties).find((key) => e.issues[0]?.includes(key));
			invalid(
				field ?? "channels",
				field
					? "请检查钉钉凭据、环境引用和允许名单，至少允许一名成员或一个群。"
					: "请检查 config.jsonc 中的渠道设置。",
			);
		}
		throw e;
	}
}

export function createConsoleSettings(
	paths: BootstrapPaths,
	manager: PipiclawSettingsManager,
	mcp: McpManagerPort,
	port: () => WebConsolePort,
	reloadMcp?: () => Promise<unknown>,
): ConsoleSettingsPort {
	const config = paths.configPath;
	let initialDingtalkFingerprint: string | undefined;
	try {
		initialDingtalkFingerprint = dingtalkFingerprint(new EditDocument(config).root);
	} catch {
		initialDingtalkFingerprint = undefined;
	}
	async function save(doc: EditDocument, reload = false): Promise<SaveResult> {
		doc.commit();
		manager.reload();
		if (reload) {
			try {
				if (reloadMcp) await reloadMcp();
				else await port().review?.reloadMcp();
			} catch {
				return { saved: true, retry: "mcp" };
			}
		}
		return { saved: true };
	}
	return {
		...providerActions(paths),
		read() {
			const doc = new EditDocument(config);
			manager.reload();
			const settings = manager;
			const tools = loadToolsConfig(paths.appHomeDir).tools;
			const web = tools.web;
			const s = searchFields(doc.root);
			const d = ding(doc.root);
			const log = settings.getLoggingSettings();
			const mcpStatuses = mcp.getServerStatuses();
			const baseInfo = port().getInstanceInfo?.() ?? {
				startedAt: new Date().toISOString(),
				pid: process.pid,
				nodeVersion: process.version,
				platform: process.platform,
				arch: process.arch,
				appHomeDir: paths.appHomeDir,
				webapi: { tcp: null, socket: false },
				securityEnabled: true,
				deskCount: 0,
				activeRunnerCount: 0,
			};
			return {
				revision: doc.revision,
				model: {
					default: settings.getDefaultModelReference(),
					thinking: settings.getDefaultThinkingLevel() ?? "medium",
					fallback: settings.getFallbackModelReference(),
					subagent: settings.getSubAgentModelReference(),
				},
				channels: {
					dingtalk: {
						enabled: d.enabled === true,
						clientId: template(d.clientId),
						hasSecret: !!template(d.clientSecret),
						robotCode: template(d.robotCode),
						cardTemplateId: template(d.cardTemplateId),
						cardTemplateKey: string(d.cardTemplateKey) || "content",
						busyMessageDefault: string(d.busyMessageDefault).toLowerCase() || "steer",
						allowFrom: cleanList(d.allowFrom),
						allowFromGroup: cleanList(d.allowFromGroup),
					},
					...(isPlainObject(record(doc.root.channels).web)
						? { web: { autoTitle: record(record(doc.root.channels).web).autoTitle !== false } }
						: {}),
				},
				tools: {
					tasks: tools.tasks,
					web: {
						enabled: web.enabled,
						fetch: web.fetch,
						proxy: displayAddress(web.proxy) || null,
						search: {
							...search(s),
							fallback: Array.isArray(s.fallback)
								? s.fallback.length > 0
									? search(s.fallback[0])
									: null
								: s.fallback == null
									? s.fallback
									: search(s.fallback),
							...(Array.isArray(s.fallback) && s.fallback.length > 1
								? { fallbackChainCount: s.fallback.length }
								: {}),
						},
					},
					mcp: {
						enabled: tools.mcp.enabled,
						servers: Object.entries(servers(doc.root)).map(([name, value]) => {
							const v = record(value);
							return {
								name,
								description: string(v.description),
								enabled: v.enabled !== false,
								transport: string(v.transport),
								url: displayAddress(v.url),
								command: string(v.command),
								args: strings(v.args),
								cwd: string(v.cwd),
								headers: Object.keys(record(v.headers)),
								env: Object.keys(record(v.env)),
							};
						}),
					},
				},
				logging: { level: log.level, file: { enabled: log.file.enabled } },
				delegation: settings.getDelegationSettings(),
				memoryMaintenance: settings.getMemoryMaintenanceSettings(),
				active: {
					...port().getCapabilities(),
					...(initialDingtalkFingerprint !== undefined
						? { dingtalkPendingRestart: dingtalkFingerprint(doc.root) !== initialDingtalkFingerprint }
						: {}),
					search: web.search.provider,
					fallback: web.search.fallbacks[0]?.provider ?? null,
					fallbacks: web.search.fallbacks.map((fb) => fb.provider),
					logging: loggingSnapshot(),
					instance: {
						...baseInfo,
						mcp: {
							enabled: tools.mcp.enabled,
							total: mcpStatuses.length,
							enabledCount: mcpStatuses.filter((item) => item.enabled).length,
							connected: mcpStatuses.filter((item) => item.enabled && item.state === "connected").length,
							failed: mcpStatuses.filter((item) => item.enabled && item.state === "failed").length,
							missingEnv: mcpStatuses.filter((item) => item.enabled && Boolean(item.missingEnvVars?.length))
								.length,
						},
					},
				},
			};
		},
		update(input) {
			return serializeFileMutation(config, async () => {
				const body = fields(input, ["revision", "changes", "unset"]);
				const edits = changesOf(body);
				const doc = new EditDocument(config, body.revision);
				const keys = [...edits.keys()];
				const has = (prefix: string) => keys.some((k) => k.startsWith(prefix));
				if (has("model.")) {
					const catalog = await port().listAvailableModels();
					for (const key of ["model.default", "model.fallback", "model.subagent"]) {
						const value = edits.get(key);
						if (value != null && !catalog.models.some((m) => m.ref === value))
							invalid(key, "模型不可用，请先配置供应商。");
					}
				}
				const existingFallback = searchFields(doc.root).fallback;
				const fallbackPrefix = `${searchPath}.fallback.`;
				const isMultiFallbackArray = Array.isArray(existingFallback) && existingFallback.length > 1;
				if (isMultiFallbackArray) {
					const firstFallback = record(existingFallback[0]);
					const fallbackEditKeys = [...edits.keys()].filter((k) => k.startsWith(fallbackPrefix));
					const allUnchanged =
						fallbackEditKeys.length > 0 &&
						fallbackEditKeys.every((k) => {
							const fieldKey = k.slice(fallbackPrefix.length);
							return JSON.stringify(firstFallback[fieldKey]) === JSON.stringify(edits.get(k));
						});
					if (allUnchanged) {
						for (const k of fallbackEditKeys) edits.delete(k);
					}
				}
				const activeKeys = [...edits.keys()];
				const hasActive = (prefix: string) => activeKeys.some((k) => k.startsWith(prefix));
				const editFallbackIndex0 =
					Array.isArray(existingFallback) && existingFallback.length > 0 && hasActive(fallbackPrefix);
				if (
					hasActive(fallbackPrefix) &&
					(existingFallback === null || (Array.isArray(existingFallback) && existingFallback.length === 0))
				) {
					doc.set([...searchPath.split("."), "fallback"], {});
				}
				for (const prefix of [searchPath, `${searchPath}.fallback`]) {
					const isFallback = prefix === `${searchPath}.fallback`;
					const path: (string | number)[] =
						isFallback && editFallbackIndex0 ? [...searchPath.split("."), "fallback", 0] : prefix.split(".");
					const previous = isFallback
						? Array.isArray(searchFields(doc.root).fallback)
							? record((searchFields(doc.root).fallback as unknown[])[0])
							: record(searchFields(doc.root).fallback)
						: searchFields(doc.root);
					if (edits.has(`${prefix}.provider`) && edits.get(`${prefix}.provider`) !== previous.provider) {
						for (const key of ["apiKey", "mode", "baseUrl", "headers"]) doc.set([...path, key], undefined);
					}
				}
				for (const [path, value] of edits) {
					if (path === "tools.web.proxy" && value != null && value !== "direct")
						validateAddress(value, path, true);
					if (path.endsWith(".baseUrl") && value) validateAddress(value, path);
					const segments: (string | number)[] =
						editFallbackIndex0 && path.startsWith(fallbackPrefix)
							? [...searchPath.split("."), "fallback", 0, ...path.slice(fallbackPrefix.length).split(".")]
							: path.split(".");
					doc.set(segments, value);
				}
				const s = searchFields(doc.root);
				if (activeKeys.some((k) => k.startsWith(`${searchPath}.`) && !k.startsWith(`${searchPath}.fallback`)))
					validateSearch(s, searchPath);
				if (hasActive(`${searchPath}.fallback`) && s.fallback != null) {
					const targetFallback = Array.isArray(s.fallback) ? record(s.fallback[0]) : record(s.fallback);
					if (!targetFallback.provider) invalid("fallback.provider");
					validateSearch(targetFallback, `${searchPath}.fallback`);
				}
				if (hasActive("channels.")) {
					const d = ding(doc.root);
					if (d.enabled)
						for (const key of ["allowFrom", "allowFromGroup"]) {
							const list = strings(d[key]);
							if (list.some((x) => x.startsWith("your-")) && !edits.has(`channels.dingtalk.${key}`))
								doc.set(["channels", "dingtalk", key], cleanList(list));
						}
					await validateChannels(doc);
				}
				const saved = await save(doc, hasActive("tools.mcp."));
				if (hasActive("logging.level")) {
					const snap = loggingSnapshot();
					if (!snap.levelOverride) {
						const nextLogging = manager.getLoggingSettings();
						configureLogging({
							...nextLogging,
							file: { ...nextLogging.file, enabled: snap.fileEnabled },
						});
					}
				}
				return saved;
			});
		},
		async verify(input) {
			const body = fields(input, ["clientId", "clientSecret", "revision"]);
			const d = ding(new EditDocument(config, body.revision).root);
			const { parseDingTalkConfig } = await import("../dingtalk/config.js");
			const { AccessTokenProvider } = await import("../dingtalk/access-token.js");
			let credentials: ReturnType<typeof parseDingTalkConfig>;
			try {
				credentials = parseDingTalkConfig({
					enabled: true,
					clientId: body.clientId,
					clientSecret: body.clientSecret ?? d.clientSecret,
					allowFrom: ["verify"],
				});
			} catch {
				invalid("clientId / clientSecret", "请检查应用凭据和环境变量。");
			}
			return { verified: !!(await new AccessTokenProvider(credentials).get()) };
		},
		writeMcp(name, input, remove) {
			return serializeFileMutation(config, async () => {
				if (!safeName(name) || (!remove && !MCP_SERVER_NAME_PATTERN.test(name)))
					invalid("name", "名称需以小写字母或数字开头，限 32 位，可含 - 和 _。");
				const body = fields(input, ["revision", "changes", "create"]);
				if (body.create !== undefined && typeof body.create !== "boolean") invalid("create");
				const doc = new EditDocument(config, body.revision);
				const base = ["tools", "mcp", "servers", name];
				const old = servers(doc.root)[name];
				if (old !== undefined && body.create) invalid("name", "服务名称已存在。");
				if (remove) {
					if (old === undefined) throw notFound("MCP server");
					doc.set(base, undefined);
				} else {
					const patch = fields(body.changes, [
						"transport",
						"description",
						"enabled",
						"command",
						"cwd",
						"args",
						"url",
						"headers",
						"env",
					]);
					const type = patch.transport ?? record(old).transport;
					if (type !== "http" && type !== "stdio") invalid("transport");
					if (isPlainObject(old) && type !== old.transport) {
						for (const k of ["command", "args", "cwd", "env", "url", "headers"]) doc.set([...base, k], undefined);
					}
					if (old !== undefined && !isPlainObject(old)) doc.set(base, {});
					for (const [key, v] of Object.entries(patch)) {
						if (key === "headers" || key === "env") doc.map([...base, key], v);
						else doc.set([...base, key], v);
					}
					const item = servers(doc.root)[name];
					if (type === "http") {
						if (!Check(McpHttpServerSchema, item)) invalid("HTTP", "请检查服务地址与请求头。");
						validateAddress(record(item).url, "url");
					} else {
						if (!Check(McpStdioServerSchema, item) || !string(record(item).command).trim())
							invalid("command", "请检查启动命令、参数与环境变量。");
						const cwd = string(record(item).cwd);
						if (cwd && !isAbsolute(cwd)) invalid("cwd", "请使用绝对路径。");
					}
				}
				return save(doc, true);
			});
		},
		async check(name) {
			const entry = mcp.getServerStatuses().find((s) => s.name === name && s.enabled && !s.missingEnvVars?.length);
			if (!entry) invalid("MCP", "请先保存并启用该服务。");
			try {
				const result = await mcp.discover({ server: name });
				if (result.kind === "list") return { count: result.totalMatched, cached: !!result.cached };
			} catch (error) {
				/* Walk only structured error metadata; raw transport text may contain credentials. */
				return invalid("MCP", formatMcpFailureMessage(entry.transport, error, "discover"));
			}
			return invalid("MCP", formatMcpFailureMessage(entry.transport, undefined, "discover"));
		},
		doctor() {
			return collectDoctorReport({ paths });
		},
		async reloadAll() {
			const reloadAllSessions = port().reloadAllSessions;
			if (!reloadAllSessions) return { reloaded: 0, deferred: 0, warnings: [] };
			return reloadAllSessions();
		},
	};
}
