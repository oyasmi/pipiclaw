/**
 * `pipiclaw doctor [--json]`: read-only, offline one-stop health check across environment,
 * config.jsonc schema & permissions, model credentials, proxy & web search, channels & security
 * boundaries, sub-agent roles & external CLIs, and daemon lock / log storage.
 *
 * Strictly read-only: never writes files, never starts services, never calls external LLM APIs.
 */
import { accessSync, existsSync, constants as fsConstants, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, delimiter as pathDelimiter } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { type DaemonProcessProbe, inspectDaemon } from "../app/daemon-command.js";
import {
	BootstrapExitError,
	type BootstrapIO,
	type BootstrapPaths,
	DEFAULT_BOOTSTRAP_PATHS,
	findLegacyConfigFiles,
	readCliVersion,
} from "../app/home.js";
import { scanBundledRoleTemplates } from "../app/subagents-command.js";
import { ChannelConfigError, parseChannelConfig } from "../channel/config.js";
import { PipiclawSettingsManager } from "../config/settings.js";
import { loadToolsConfigWithDiagnostics, type WebSearchBackendConfig } from "../config/tools.js";
import { parseDingTalkConfig } from "../dingtalk/config.js";
import { parseScheduledEventContent } from "../events/parse.js";
import { resolveMcpServers } from "../mcp/config.js";
import { retireModelRuntime } from "../models/credential-work.js";
import { formatModelReference } from "../models/reference.js";
import { createModelRuntime, resolveInitialModel, wrapModelRegistry } from "../models/runtime.js";
import {
	BUNDLED_WEB_DIR,
	daemonLogPath,
	runtimeLogPath,
	securityLogPath,
	syncedConfigSchemaPath,
	webapiKeysPath,
	webSessionSecretPath,
} from "../paths.js";
import { loadSecurityConfigWithDiagnostics } from "../security/config.js";
import { dedupeConfigDiagnostics } from "../shared/config-diagnostic.js";
import { expandEnvTemplate } from "../shared/env-expand.js";
import { readJsoncFile } from "../shared/jsonc.js";
import { isSupportedNodeVersion, MIN_NODE_VERSION_STRING } from "../shared/node-version.js";
import { redactProxyUrl } from "../shared/proxy-bypass.js";
import { errorMessage } from "../shared/text-utils.js";
import { discoverSubAgents } from "../subagents/discovery.js";
import {
	parseWebApiConfig,
	parseWebChannelConfig,
	validateWebChannelSetup,
	type WebApiConfig,
} from "../webapi/config.js";
import { loadWebApiKeysFile } from "../webapi/keys-store.js";

export type DoctorSeverity = "ok" | "warn" | "error" | "info";

export interface DoctorCheckItem {
	severity: DoctorSeverity;
	message: string;
	hint?: string;
}

export interface DoctorSectionReport {
	id: string;
	title: string;
	items: DoctorCheckItem[];
}

export interface DoctorReport {
	version: string;
	appHomeDir: string;
	ok: boolean;
	summary: Record<DoctorSeverity, number>;
	sections: DoctorSectionReport[];
}

export interface DoctorOptions {
	paths?: BootstrapPaths;
	io?: BootstrapIO;
	env?: NodeJS.ProcessEnv;
	pathEnv?: string;
	probe?: DaemonProcessProbe;
	nodeVersion?: string;
	examplesDir?: string;
	/** Override bundled `dist/web-ui/` directory (used by unit tests). */
	webDir?: string;
}

type ParsedDoctorArgs = { kind: "run"; json: boolean } | { kind: "help" } | { kind: "error"; message: string };

const LARGE_LOG_WARN_BYTES = 50 * 1024 * 1024;

export function parseDoctorArgs(args: string[]): ParsedDoctorArgs {
	let json = false;
	for (const arg of args) {
		if (arg === "--help" || arg === "-h") return { kind: "help" };
		if (arg === "--json") {
			json = true;
		} else {
			return { kind: "error", message: `未知参数：${arg}` };
		}
	}
	return { kind: "run", json };
}

function checkNodeVersion(version: string): { ok: boolean; label: string } {
	return {
		ok: isSupportedNodeVersion(version),
		label: `v${version}`,
	};
}

function checkSecretFileMode(filePath: string): DoctorCheckItem | null {
	if (!existsSync(filePath)) return null;
	if (process.platform === "win32") return null;
	try {
		const mode = statSync(filePath).mode & 0o777;
		if ((mode & 0o077) !== 0) {
			return {
				severity: "warn",
				message: `权限过宽：${filePath}（当前 0${mode.toString(8)}，建议 0600）`,
				hint: `运行 \`chmod 600 ${filePath}\` 或启动一次服务自动收紧`,
			};
		}
	} catch {
		// Ignore stat races on ephemeral test fixtures.
	}
	return null;
}

function searchBackendIssue(backend: WebSearchBackendConfig, label: string, env: NodeJS.ProcessEnv): string | null {
	if (backend.provider === "bing" || backend.provider === "duckduckgo") return null;
	if (backend.provider === "searxng") {
		if (!backend.baseUrl) return `${label} 选用 searxng 但未配置 baseUrl`;
		try {
			const parsed = new URL(backend.baseUrl);
			if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
				return `${label} 的 searxng baseUrl 仅支持 http/https`;
			}
			if (parsed.username || parsed.password) {
				return `${label} 的 searxng baseUrl 禁止包含内嵌账密`;
			}
		} catch {
			return `${label} 的 searxng baseUrl 不是合法 URL`;
		}
		if (backend.headers) {
			for (const [key, rawValue] of Object.entries(backend.headers)) {
				const expanded = expandEnvTemplate(rawValue, env);
				if (!expanded.ok) {
					return `${label}（searxng）请求头 ${key} 引用的环境变量未设置：${expanded.missingEnvVars.join("、")}`;
				}
			}
		}
		return null;
	}
	const envVar =
		backend.provider === "parallel"
			? "PARALLEL_API_KEY"
			: backend.provider === "exa"
				? "EXA_API_KEY"
				: backend.provider === "tavily"
					? "TAVILY_API_KEY"
					: "JINA_API_KEY";
	if (backend.apiKey) {
		const expanded = expandEnvTemplate(backend.apiKey, env);
		if (!expanded.ok) {
			return `${label}（${backend.provider}）引用的环境变量未设置：${expanded.missingEnvVars.join("、")}`;
		}
		return null;
	}
	if (!env[envVar]?.trim()) {
		return `${label} 选用 ${backend.provider}，但未配置 apiKey 且环境变量 ${envVar} 未设置`;
	}
	return null;
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function isCommandAvailable(command: string, pathEnv: string | undefined): boolean {
	if (!command) return false;
	const checkFile = (candidate: string): boolean => {
		try {
			accessSync(candidate, fsConstants.X_OK);
			return true;
		} catch {
			return false;
		}
	};
	if (isAbsolute(command) || command.includes("/")) return checkFile(command);
	if (!pathEnv) return false;
	for (const dir of pathEnv.split(pathDelimiter)) {
		if (!dir) continue;
		if (checkFile(join(dir, command))) return true;
	}
	return false;
}

function inspectTriggersOffline(workspaceDir: string, env: NodeJS.ProcessEnv): { count: number; warnings: string[] } {
	if (!existsSync(workspaceDir)) return { count: 0, warnings: [] };
	let entries: string[];
	try {
		entries = readdirSync(workspaceDir);
	} catch {
		return { count: 0, warnings: [] };
	}
	let count = 0;
	const warnings: string[] = [];
	for (const entry of entries) {
		if (!entry.startsWith("desk-")) continue;
		const desk = entry.slice("desk-".length);
		const eventsDir = join(workspaceDir, entry, "events");
		if (!existsSync(eventsDir)) continue;
		let files: string[];
		try {
			files = readdirSync(eventsDir).filter((f) => f.endsWith(".json"));
		} catch {
			continue;
		}
		for (const file of files) {
			let event: ReturnType<typeof parseScheduledEventContent>;
			try {
				event = parseScheduledEventContent(readFileSync(join(eventsDir, file), "utf-8"), file);
			} catch {
				continue;
			}
			if (event.type !== "trigger") continue;
			count += 1;
			const trigger = event.trigger;
			if (trigger.auth === "hmac-sha256" && trigger.secretEnv && !env[trigger.secretEnv]?.trim()) {
				warnings.push(
					`入站触发器 \`${desk}/${file.slice(0, -5)}\` 的 HMAC 密钥环境变量 ${trigger.secretEnv} 未设置`,
				);
			}
		}
	}
	return { count, warnings };
}

export async function collectDoctorReport(options: DoctorOptions = {}): Promise<DoctorReport> {
	const paths = options.paths ?? DEFAULT_BOOTSTRAP_PATHS;
	const env = options.env ?? process.env;
	const pathEnv = options.pathEnv ?? env.PATH;
	const nodeVer = checkNodeVersion(options.nodeVersion ?? process.versions.node);
	const sections: DoctorSectionReport[] = [];

	// 1. Environment
	const envItems: DoctorCheckItem[] = [
		nodeVer.ok
			? { severity: "ok", message: `Node.js ${nodeVer.label}（满足 >= ${MIN_NODE_VERSION_STRING}）` }
			: {
					severity: "error",
					message: `Node.js ${nodeVer.label} 版本过低（要求 >= ${MIN_NODE_VERSION_STRING}）`,
					hint: "请升级 Node.js 后重试",
				},
		existsSync(paths.appHomeDir)
			? { severity: "ok", message: `配置目录：${paths.appHomeDir}（${process.platform}/${process.arch}）` }
			: {
					severity: "info",
					message: `配置目录尚未初始化：${paths.appHomeDir}`,
					hint: `首次运行 \`${paths.appName} tui\` 或 \`${paths.appName} start\` 将自动创建`,
				},
	];
	sections.push({ id: "environment", title: "运行环境", items: envItems });

	// 2. Configuration & permissions
	const configItems: DoctorCheckItem[] = [];
	const configExists = existsSync(paths.configPath);
	const legacyFiles = findLegacyConfigFiles(paths.appHomeDir);
	if (!configExists && legacyFiles.length > 0) {
		configItems.push({
			severity: "error",
			message: `检测到旧版配置文件（${legacyFiles.join("、")}），但缺失统一配置文件 ${paths.configPath}`,
			hint: "当前版本仅读取 config.jsonc（并将 Web API 密钥迁至 state/webapi/keys.json），请手工合并后重试",
		});
	} else if (configExists && legacyFiles.length > 0) {
		configItems.push({
			severity: "warn",
			message: `存在未清理的旧版配置文件：${legacyFiles.join("、")}（已不再被运行时读取）`,
			hint: "确认已完整迁移到 config.jsonc 后可删除旧文件",
		});
	}

	const settingsManager = new PipiclawSettingsManager(paths.appHomeDir);
	const toolsLoaded = loadToolsConfigWithDiagnostics(paths.appHomeDir, env);
	const securityLoaded = loadSecurityConfigWithDiagnostics(paths.appHomeDir);

	if (!configExists && legacyFiles.length === 0) {
		configItems.push({
			severity: "info",
			message: `尚未创建 ${paths.configPath}（将按内置默认值运行）`,
		});
	} else if (configExists) {
		const diagnostics = dedupeConfigDiagnostics([
			...settingsManager.getDiagnostics(),
			...toolsLoaded.diagnostics,
			...securityLoaded.diagnostics,
		]);
		if (diagnostics.length === 0) {
			configItems.push({ severity: "ok", message: `config.jsonc 语法与字段校验通过（${paths.configPath}）` });
		} else {
			for (const diag of diagnostics) {
				configItems.push({
					severity: diag.severity === "error" ? "error" : "warn",
					message: `config.jsonc：${diag.message}`,
				});
			}
		}
	}

	const keysPath = webapiKeysPath(paths.appHomeDir);
	let permissionWarnings = 0;
	for (const secretPath of [paths.configPath, paths.authConfigPath, paths.modelsConfigPath, keysPath]) {
		const permIssue = checkSecretFileMode(secretPath);
		if (permIssue) {
			permissionWarnings += 1;
			configItems.push(permIssue);
		}
	}
	if (permissionWarnings === 0 && (configExists || existsSync(paths.authConfigPath))) {
		configItems.push({ severity: "ok", message: "敏感配置文件权限正常（仅当前用户可读 0600）" });
	}
	if (configExists && !existsSync(syncedConfigSchemaPath(paths.appHomeDir))) {
		configItems.push({
			severity: "info",
			message: "离线 JSON Schema 尚未同步到 state/config.schema.json",
			hint: `启动一次服务或运行 \`${paths.appName} auth status\` 将自动同步，解锁编辑器自动补全`,
		});
	}
	sections.push({ id: "config", title: "配置与权限", items: configItems });

	// 3. Models & credentials
	const modelItems: DoctorCheckItem[] = [];
	let availableModels: Model<Api>[] = [];
	let codexLoggedIn = false;
	try {
		const runtime = await createModelRuntime({
			authConfigPath: paths.authConfigPath,
			modelsConfigPath: paths.modelsConfigPath,
		});
		try {
			const modelsError = runtime.getError();
			if (modelsError) {
				modelItems.push({
					severity: "error",
					message: `models.json 加载失败：${modelsError}`,
					hint: `检查 ${paths.modelsConfigPath} 语法与 provider/models 字段`,
				});
			}

			const credentials = await runtime.listCredentials();
			for (const cred of credentials) {
				if (cred.providerId === "openai-codex") codexLoggedIn = true;
				const status = runtime.getProviderAuthStatus(cred.providerId);
				if (status.source === "stored" && !status.configured) {
					modelItems.push({
						severity: "warn",
						message: `凭据解析失败：${cred.providerId}（auth.json 中存储的密钥/命令未解析成功）`,
						hint: "检查环境变量是否导出或 !command 命令是否可执行，也可运行 `pipiclaw auth status` 查看",
					});
				}
			}

			const registry = wrapModelRegistry(runtime);
			availableModels = registry.getAvailable();
			if (availableModels.length === 0) {
				modelItems.push({
					severity: "error",
					message: "未检测到任何可用的大模型凭据",
					hint: `运行 \`${paths.appName} auth login\`、导出供应商 API Key 环境变量，或配置 ${paths.modelsConfigPath}`,
				});
			} else {
				const active = resolveInitialModel(registry, settingsManager, runtime);
				modelItems.push({
					severity: "ok",
					message: `已就绪 ${availableModels.length} 个可用模型；当前默认模型：${active ? formatModelReference(active) : "无"}`,
				});
			}

			const availableRefs = new Set(availableModels.map((model) => formatModelReference(model)));
			for (const [label, ref] of [
				["model.default", settingsManager.getDefaultModelReference()],
				["model.fallback", settingsManager.getFallbackModelReference()],
				["model.subagent", settingsManager.getSubAgentModelReference()],
			] as const) {
				if (!ref) continue;
				if (!availableRefs.has(ref)) {
					modelItems.push({
						severity: "warn",
						message: `${label} 指向 \`${ref}\`，但该模型当前不在可用目录中`,
						hint: "检查模型 ID 拼写或是否已登录对应供应商（运行 `pipiclaw auth status`）",
					});
				}
			}

			if (availableModels.length > 0 && !settingsManager.getFallbackModelReference()) {
				modelItems.push({
					severity: "info",
					message: "未配置备用回退模型（model.fallback）",
					hint: "多供应商用户可在 config.jsonc 设置 `model.fallback`（或通过 `pipiclaw auth login` 登录第二个供应商一键配置）",
				});
			}
		} finally {
			await retireModelRuntime(runtime);
		}
	} catch (error) {
		modelItems.push({
			severity: "error",
			message: `模型运行时初始化失败：${errorMessage(error)}`,
		});
	}
	sections.push({ id: "models", title: "模型与凭据", items: modelItems });

	// 4. Proxy & web tools
	const networkItems: DoctorCheckItem[] = [];
	const pipiclawProxy = env.PIPICLAW_PROXY?.trim();
	const stdProxy =
		env.HTTPS_PROXY?.trim() || env.https_proxy?.trim() || env.HTTP_PROXY?.trim() || env.http_proxy?.trim();
	if (pipiclawProxy) {
		try {
			const parsed = new URL(pipiclawProxy);
			if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
				networkItems.push({
					severity: "warn",
					message: `PIPICLAW_PROXY 使用了不支持的协议 ${parsed.protocol}（仅支持 http:// 与 https://）`,
					hint: "大模型请求将回退直连；如需 SOCKS5 仅代理网页工具，请改用 config.jsonc 的 tools.web.proxy",
				});
			} else {
				networkItems.push({
					severity: "ok",
					message: `代理已启用：PIPICLAW_PROXY=${parsed.origin}（统一代理大模型与网页工具，钉钉保持直连）`,
				});
			}
		} catch {
			networkItems.push({
				severity: "warn",
				message: `PIPICLAW_PROXY 不是合法 URL：${redactProxyUrl(pipiclawProxy)}`,
			});
		}
		if (codexLoggedIn && !stdProxy) {
			networkItems.push({
				severity: "warn",
				message:
					"已登录 openai-codex 但仅设置了 PIPICLAW_PROXY（Codex 底层 WebSocket 仅识别 HTTPS_PROXY / HTTP_PROXY）",
				hint: "若 Codex 连接超时，请额外导出 HTTPS_PROXY",
			});
		}
	} else if (stdProxy) {
		networkItems.push({
			severity: "info",
			message: `使用标准代理环境变量（HTTP(S)_PROXY）；注意这同时会代理钉钉 HTTP 请求`,
			hint: "如需仅代理大模型与网页工具、保持钉钉直连，建议改用 PIPICLAW_PROXY",
		});
	} else {
		networkItems.push({ severity: "ok", message: "未配置环境变量代理（直连模式）" });
	}

	const webCfg = toolsLoaded.config.tools.web;
	if (!webCfg.enabled) {
		networkItems.push({
			severity: "info",
			message: "联网工具已关闭（tools.web.enabled: false；内置 web-scout 同步隐藏）",
		});
	} else {
		const fallbackDesc = webCfg.search.fallbacks.length
			? `，备源：${webCfg.search.fallbacks.map((fb) => fb.provider).join(" → ")}`
			: "";
		const proxyDesc =
			webCfg.proxy === "direct"
				? "，网页代理：强制直连"
				: webCfg.proxy
					? `，网页专用代理：${redactProxyUrl(webCfg.proxy)}`
					: "";
		networkItems.push({
			severity: "ok",
			message: `联网工具已启用（主搜索源：${webCfg.search.provider}${fallbackDesc}${proxyDesc}）`,
		});
		const primaryIssue = searchBackendIssue(webCfg.search, "主搜索源", env);
		if (primaryIssue) networkItems.push({ severity: "warn", message: primaryIssue });
		for (const [index, fb] of webCfg.search.fallbacks.entries()) {
			const label = webCfg.search.fallbacks.length > 1 ? `备搜索源 #${index + 1}` : "备搜索源";
			const fallbackIssue = searchBackendIssue(fb, label, env);
			if (fallbackIssue) networkItems.push({ severity: "warn", message: fallbackIssue });
		}
	}
	sections.push({ id: "network", title: "代理与联网", items: networkItems });

	// 5. Channels & security boundaries
	const channelItems: DoctorCheckItem[] = [];
	let webapiEnabled = false;
	const rawConfigRead = readJsoncFile(paths.configPath);
	if (rawConfigRead.exists && rawConfigRead.ok) {
		try {
			const enabledChannels = parseChannelConfig(readFileSync(paths.configPath, "utf-8"));
			const names = Object.keys(enabledChannels);
			if (names.length === 0) {
				channelItems.push({
					severity: "error",
					message: "config.jsonc 中未启用任何渠道（channels.dingtalk 与 channels.webapi 均未开启）",
					hint: "至少启用一个渠道（默认建议保持 channels.webapi.enabled: true）",
				});
			}
			if (enabledChannels.dingtalk !== undefined) {
				try {
					const dt = parseDingTalkConfig(enabledChannels.dingtalk);
					const openAllUsers = dt.allowFrom?.includes("*");
					const openAllGroups = dt.allowFromGroup?.includes("*");
					if (openAllUsers || openAllGroups) {
						channelItems.push({
							severity: "warn",
							message: `钉钉渠道已启用，但白名单包含通配符 "*"（${openAllUsers ? "allowFrom" : "allowFromGroup"}）`,
							hint: "被放行成员可驱动本机文件与命令工具；个人使用建议收窄为具体 staffId 或群 conversationId",
						});
					} else {
						channelItems.push({
							severity: "ok",
							message: `钉钉渠道配置有效（allowFrom ${dt.allowFrom?.length ?? 0} 项，allowFromGroup ${dt.allowFromGroup?.length ?? 0} 项）`,
						});
					}
				} catch (error) {
					if (error instanceof ChannelConfigError) {
						for (const issue of error.issues) channelItems.push({ severity: "error", message: issue });
					} else {
						channelItems.push({ severity: "error", message: `钉钉配置校验异常：${errorMessage(error)}` });
					}
				}
			}
			let parsedWebApi: WebApiConfig | undefined;
			if (enabledChannels.webapi !== undefined) {
				webapiEnabled = true;
				const loadedKeys = loadWebApiKeysFile(keysPath);
				for (const issue of loadedKeys.issues) {
					channelItems.push({ severity: "error", message: issue });
				}
				try {
					const webapi = parseWebApiConfig(enabledChannels.webapi, loadedKeys.keys);
					parsedWebApi = webapi;
					const formatTcpListen = (tcp: { host: string; port: number }): string =>
						`${tcp.host.includes(":") ? `[${tcp.host}]` : tcp.host}:${tcp.port}`;
					const listeners = [
						...(webapi.socket ? ["本机 Socket"] : []),
						...(webapi.tcp ? [`TCP ${formatTcpListen(webapi.tcp)}${webapi.tls ? " (TLS)" : ""}`] : []),
					];
					channelItems.push({
						severity: "ok",
						message: `Web API 已启用（${listeners.join(" + ")}，已配置 ${webapi.keys.length} 把密钥）`,
					});
					if (webapi.tcp && !webapi.tcp.loopback && !webapi.tls) {
						channelItems.push({
							severity: "warn",
							message: `Web API 监听非回环地址 ${formatTcpListen(webapi.tcp)} 且未启用 TLS${enabledChannels.web !== undefined ? "（Web Console 浏览器 Cookie 将无法设置 Secure 属性）" : ""}`,
							hint: "建议配置 channels.webapi.tls 或前置 HTTPS 反向代理",
						});
					}
					if (webapi.tcp && webapi.keys.length === 0) {
						const keyName = enabledChannels.web !== undefined ? "web" : "dev";
						channelItems.push({
							severity: webapi.tcp.loopback ? "info" : "warn",
							message: webapi.tcp.loopback
								? "Web API 已开启本机回环 TCP，state/webapi/keys.json 中尚无任何密钥（本机直连 127.0.0.1 可免密钥直接使用；仅远程代理或工位隔离需要密钥）"
								: "Web API 已开启非回环 TCP 监听，但 state/webapi/keys.json 中尚无任何密钥（本机直连 127.0.0.1 免密钥，但局域网/远程与反向代理访问均会返回 401）",
							hint: `如需远程访问或按工位授权，运行 \`${paths.appName} webapi key add ${keyName}\` 签发密钥`,
						});
					}
				} catch (error) {
					if (error instanceof ChannelConfigError) {
						for (const issue of error.issues) channelItems.push({ severity: "error", message: issue });
					} else {
						channelItems.push({ severity: "error", message: `Web API 配置校验异常：${errorMessage(error)}` });
					}
				}
			}
			if (enabledChannels.web !== undefined) {
				try {
					parseWebChannelConfig(enabledChannels.web);
					const webIssues = validateWebChannelSetup({
						webapiEnabled,
						webapi: parsedWebApi,
						staticDir: options.webDir ?? BUNDLED_WEB_DIR,
					});
					if (webIssues.length > 0) {
						for (const issue of webIssues) channelItems.push({ severity: "error", message: issue });
					} else if (parsedWebApi?.tcp) {
						const scheme = parsedWebApi.tls ? "https" : "http";
						const tcpListen = `${parsedWebApi.tcp.host.includes(":") ? `[${parsedWebApi.tcp.host}]` : parsedWebApi.tcp.host}:${parsedWebApi.tcp.port}`;
						channelItems.push({
							severity: "ok",
							message: `Web Console 已启用（监听 ${scheme}://${tcpListen}/）`,
						});
					}
				} catch (error) {
					if (error instanceof ChannelConfigError) {
						for (const issue of error.issues) channelItems.push({ severity: "error", message: issue });
					} else {
						channelItems.push({ severity: "error", message: `Web Console 配置校验异常：${errorMessage(error)}` });
					}
				}
			}
			const sessionSecretMode = checkSecretFileMode(webSessionSecretPath(paths.appHomeDir));
			if (sessionSecretMode) channelItems.push(sessionSecretMode);
		} catch (error) {
			if (error instanceof ChannelConfigError) {
				for (const issue of error.issues) channelItems.push({ severity: "error", message: issue });
			} else {
				channelItems.push({ severity: "error", message: `渠道段校验异常：${errorMessage(error)}` });
			}
		}
	}

	const triggerCheck = inspectTriggersOffline(paths.workspaceDir, env);
	if (triggerCheck.count > 0) {
		if (!webapiEnabled) {
			channelItems.push({
				severity: "warn",
				message: `检测到 ${triggerCheck.count} 个入站事件触发器，但 channels.webapi 未启用（外部 HTTP 端点不可用）`,
				hint: "在 config.jsonc 中启用 channels.webapi 以接收 POST /v1/triggers/:desk/:name",
			});
		} else {
			channelItems.push({
				severity: "ok",
				message: `已配置 ${triggerCheck.count} 个入站事件触发器（POST /v1/triggers/:desk/:name）`,
			});
		}
		for (const warning of triggerCheck.warnings) {
			channelItems.push({ severity: "warn", message: warning });
		}
	}

	const sec = securityLoaded.config;
	if (!sec.enabled) {
		channelItems.push({
			severity: "warn",
			message: "安全守卫总开关已关闭（security.enabled: false），命令、路径与网络守卫全部停用",
			hint: "仅建议在隔离容器环境中关闭",
		});
	} else {
		const netNote = sec.networkGuard.enabled
			? pipiclawProxy || stdProxy || (webCfg.proxy && webCfg.proxy !== "direct")
				? "开启（代理共存模式）"
				: "开启"
			: "关闭（默认）";
		channelItems.push({
			severity: "ok",
			message: `内置守卫：命令=${sec.commandGuard.enabled ? "开" : "关"} · 路径=${sec.pathGuard.enabled ? "开" : "关"} · 网络=${netNote}`,
		});
	}
	sections.push({ id: "channels_security", title: "渠道与安全", items: channelItems });

	// 6. Sub-agents & external CLIs
	const subagentItems: DoctorCheckItem[] = [];
	const discovery = discoverSubAgents(paths.workspaceDir, availableModels, { webEnabled: webCfg.enabled });
	const builtinNames = discovery.agents.filter((agent) => agent.builtin).map((agent) => agent.name);
	const workspaceAgents = discovery.agents.filter((agent) => !agent.builtin);
	const unavailableExternal = workspaceAgents.filter((agent) => agent.unavailable);
	subagentItems.push({
		severity: "ok",
		message: `生效角色：内置默认 ${builtinNames.length} 个（${builtinNames.join("、") || "无"}），工作区自定义 ${workspaceAgents.length} 个`,
	});
	for (const warning of discovery.warnings) {
		subagentItems.push({ severity: "warn", message: `角色定义告警：${warning}` });
	}
	for (const agent of unavailableExternal) {
		subagentItems.push({
			severity: "warn",
			message: `外部角色 \`${agent.name}\` 当前不可用：${agent.unavailable}`,
		});
	}
	const templates = scanBundledRoleTemplates({
		examplesDir: options.examplesDir,
		workspaceDir: paths.workspaceDir,
		pathEnv,
	}).filter((item) => item.runtime === "external" && item.installedOnPath && !item.alreadyInWorkspace);
	if (templates.length > 0) {
		const uniqueCliBins = [...new Set(templates.map((item) => item.executable).filter(Boolean))];
		subagentItems.push({
			severity: "info",
			message: `本机 PATH 探测到尚未启用的外部 Coding CLI：${uniqueCliBins.join("、")}（共 ${templates.length} 份模板）`,
			hint: `运行 \`${paths.appName} subagents init\` 可审阅权限并按需启用`,
		});
	}
	const resolvedMcp = resolveMcpServers(toolsLoaded.config.tools.mcp, env);
	if (resolvedMcp.length > 0) {
		const enabledMcp = resolvedMcp.filter((server) => server.enabled);
		if (!toolsLoaded.config.tools.mcp.enabled) {
			subagentItems.push({
				severity: "info",
				message: `MCP 工具总开关已关闭（tools.mcp.enabled: false；已定义 ${resolvedMcp.length} 个服务）`,
			});
		} else {
			subagentItems.push({
				severity: "ok",
				message: `MCP 服务：已启用 ${enabledMcp.length} / 共 ${resolvedMcp.length} 个（按需懒连接，零启动开销）`,
			});
			for (const server of enabledMcp) {
				if (server.missingEnvVars.length > 0) {
					subagentItems.push({
						severity: "warn",
						message: `MCP 服务 \`${server.name}\` 缺少环境变量：${server.missingEnvVars.join("、")}`,
					});
				}
				if (server.configError) {
					subagentItems.push({
						severity: "warn",
						message: `MCP 服务 \`${server.name}\` 配置无效：${server.configError}`,
					});
				}
				if (server.entry.transport === "stdio" && !isCommandAvailable(server.entry.command, pathEnv)) {
					subagentItems.push({
						severity: "warn",
						message: `MCP 服务 \`${server.name}\` 的启动命令 \`${server.entry.command}\` 未在 PATH 中找到`,
					});
				}
			}
		}
	}
	sections.push({ id: "subagents", title: "委派角色", items: subagentItems });

	// 7. Daemon lock & log storage
	const daemonItems: DoctorCheckItem[] = [];
	const daemonState = await inspectDaemon(paths.appHomeDir, options.probe);
	if (daemonState.state === "running") {
		daemonItems.push({
			severity: "ok",
			message: `常驻服务运行中（PID ${daemonState.holder.pid}，启动于 ${daemonState.holder.acquiredAt}）`,
		});
	} else if (daemonState.state === "stopped") {
		daemonItems.push({
			severity: "info",
			message: "常驻服务未运行",
			hint: `运行 \`${paths.appName} start\` 后台启动，或 \`${paths.appName} tui\` 临时内嵌对话`,
		});
	} else if (daemonState.state === "embedded") {
		daemonItems.push({
			severity: "info",
			message: `当前由终端 TUI 内嵌运行时持有锁（PID ${daemonState.holder.pid}）`,
		});
	} else if (daemonState.state === "stale") {
		daemonItems.push({
			severity: "warn",
			message: `检测到残留陈旧守护锁（PID ${daemonState.holder.pid}，原因：${daemonState.reason}）`,
			hint: `下次运行 \`${paths.appName} start\` 或 \`${paths.appName} stop\` 将自动清理`,
		});
	} else {
		daemonItems.push({
			severity: "warn",
			message: `守护锁状态异常（${daemonState.state}）`,
			hint: `检查 ${paths.appHomeDir}/state/daemon.lock`,
		});
	}

	const logEntries = [
		["runtime.jsonl", runtimeLogPath(paths.appHomeDir)],
		["security.jsonl", securityLogPath(paths.appHomeDir)],
		["daemon.log", daemonLogPath(paths.appHomeDir)],
	] as const;
	const existingLogs: string[] = [];
	for (const [label, filePath] of logEntries) {
		if (!existsSync(filePath)) continue;
		const size = statSync(filePath).size;
		existingLogs.push(`${label} ${formatBytes(size)}`);
		if (size > LARGE_LOG_WARN_BYTES) {
			daemonItems.push({
				severity: "warn",
				message: `日志文件偏大：${filePath}（${formatBytes(size)}）`,
			});
		}
	}
	if (existingLogs.length > 0) {
		daemonItems.push({ severity: "ok", message: `日志文件：${existingLogs.join(" · ")}` });
	}
	sections.push({ id: "daemon", title: "守护进程与日志", items: daemonItems });

	const summary: Record<DoctorSeverity, number> = { ok: 0, warn: 0, error: 0, info: 0 };
	for (const section of sections) {
		for (const item of section.items) {
			summary[item.severity] += 1;
		}
	}

	return {
		version: readCliVersion(),
		appHomeDir: paths.appHomeDir,
		ok: summary.error === 0,
		summary,
		sections,
	};
}

const SEVERITY_ICON: Record<DoctorSeverity, string> = {
	ok: "✅",
	warn: "⚠️",
	error: "❌",
	info: "ℹ️",
};

export function renderDoctorReport(report: DoctorReport): string {
	const lines: string[] = [`Pipiclaw Doctor v${report.version}（${report.appHomeDir}）`];
	for (const section of report.sections) {
		lines.push("");
		lines.push(`[${section.title}]`);
		for (const item of section.items) {
			lines.push(`  ${SEVERITY_ICON[item.severity]} ${item.message}`);
			if (item.hint) {
				lines.push(`     → ${item.hint}`);
			}
		}
	}
	lines.push("");
	lines.push(
		report.ok
			? `体检完成：通过 ${report.summary.ok} · 警告 ${report.summary.warn} · 提示 ${report.summary.info} · 错误 0`
			: `体检发现阻塞问题：错误 ${report.summary.error} · 警告 ${report.summary.warn} · 通过 ${report.summary.ok}`,
	);
	return lines.join("\n");
}

function printDoctorHelp(appName: string, io: BootstrapIO): void {
	io.log(`用法：${appName} doctor [--json]`);
	io.log("");
	io.log(
		"一站式只读体检：检查 Node 版本、config.jsonc、权限、模型凭据、代理与联网、渠道与安全边界、委派角色及守护进程锁。",
	);
	io.log("不会修改任何文件、不会启动服务、不会发起大模型网络请求。");
	io.log("");
	io.log("选项：");
	io.log("  --json        输出机器可读 JSON 体检报告");
	io.log("  --help, -h    显示帮助信息");
}

export async function runDoctorCommand(argv: string[], options: DoctorOptions = {}): Promise<DoctorReport | undefined> {
	const paths = options.paths ?? DEFAULT_BOOTSTRAP_PATHS;
	const io = options.io ?? console;
	const parsed = parseDoctorArgs(argv.slice(3));

	if (parsed.kind === "help") {
		printDoctorHelp(paths.appName, io);
		return undefined;
	}
	if (parsed.kind === "error") {
		io.error(parsed.message);
		io.error(`运行 \`${paths.appName} doctor --help\` 查看用法。`);
		throw new BootstrapExitError(1);
	}

	const report = await collectDoctorReport(options);
	if (parsed.json) {
		io.log(JSON.stringify(report, null, 2));
	} else {
		io.log(renderDoctorReport(report));
	}
	if (!report.ok) {
		throw new BootstrapExitError(1);
	}
	return report;
}
