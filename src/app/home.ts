/**
 * App-home scaffolding: create `~/.pipiclaw` (or `PIPICLAW_HOME`) on first run (writing
 * `config.jsonc`, `auth.json`, `models.json`, syncing offline `state/config.schema.json`, and
 * enforcing clean-cut legacy-file integrity checks), and parse CLI args shared by entrypoints.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { DEFAULT_AGENTS, DEFAULT_SOUL } from "../agent/prompt/workspace-templates.js";
import { initializeDefaultDesk } from "../desk/default.js";
import { StartupRefusal } from "../desk/startup-error.js";
import * as log from "../log.js";
import { DEFAULT_WORKSPACE_MEMORY } from "../memory/workspace-template.js";
import {
	APP_HOME_DIR,
	APP_NAME,
	AUTH_CONFIG_PATH,
	BUNDLED_CONFIG_SCHEMA_PATH,
	CONFIG_FILENAME,
	CONFIG_PATH,
	docsUrl,
	EVENT_HISTORY_PATH,
	LEGACY_CONFIG_FILENAMES,
	MODELS_CONFIG_PATH,
	syncedConfigSchemaPath,
	WORKSPACE_DIR,
	webapiKeysPath,
	webSessionSecretPath,
} from "../paths.js";
import { readJsoncFile } from "../shared/jsonc.js";
import { errorMessage } from "../shared/text-utils.js";
import { isPlainObject } from "../shared/type-guards.js";

export interface BootstrapPaths {
	appName: string;
	appHomeDir: string;
	workspaceDir: string;
	configPath: string;
	authConfigPath: string;
	modelsConfigPath: string;
	eventHistoryPath: string;
}

export interface BootstrapIO {
	log: (...args: unknown[]) => void;
	error: (...args: unknown[]) => void;
}

export interface BootstrapResult {
	created: string[];
	configTemplateCreated: boolean;
}

const DEFAULT_ENVIRONMENT = `# 宿主机环境记录（ENVIRONMENT.md）

记录本机已安装的重要工具、运行前提与关键环境变更（按需读取，不自动注入）。

- 保持简洁客观，仅记稳定事实；不要在这里记录临时任务进度或会话摘要。
`;

// Initial `config.jsonc`: active keys stay minimal (local loopback Web Console + Unix socket,
// DingTalk off) so code owns defaults across upgrades; commented sections show common overrides
// with full IDE hover/autocomplete from the offline `./state/config.schema.json`.
export const CONFIG_TEMPLATE = `{
  "$schema": "./state/config.schema.json",

  // 模型与推理偏好（省略即自动选用已登录的主力模型；也可用 \`pipiclaw auth login\` 或 \`/model <id> --default\` 设置）
  // "model": {
  //   "default": "anthropic/claude-sonnet-4-6",
  //   "thinking": "medium",
  //   "fallback": null,
  //   "subagent": null
  // },

  // 渠道接入（至少开启一个；默认开启本机回环 Web 工作台 http://127.0.0.1:8787 免密直连及本机 Unix Socket）
  "channels": {
    "dingtalk": {
      "enabled": false,
      "clientId": "your-dingtalk-client-id",
      "clientSecret": "your-dingtalk-client-secret",
      "cardTemplateId": "",
      "allowFrom": ["your-dingtalk-staff-id"]
    },
    "webapi": {
      "enabled": true,
      "socket": true,
      "tcp": "127.0.0.1:8787"
    },
    "web": {
      "enabled": true
    }
  }

  // 按需取消注释覆写以下分段（全部省略即使用代码内置默认值）：
  // "tools": { "web": { "enabled": true, "proxy": null }, "tasks": { "enabled": true } },
  // "security": { "networkGuard": { "enabled": false } },
  // "delegation": { "notices": "settled" },
  // "memoryMaintenance": { "enabled": true },
  // "logging": { "level": "info", "file": { "enabled": true } }
}
`;

const MODELS_CONFIG_TEMPLATE = {
	providers: {},
	_examples: {
		"my-gateway": {
			baseUrl: "https://gateway.example.com/v1",
			api: "openai-completions",
			apiKey: "$MY_GATEWAY_API_KEY",
			models: [{ id: "my-chat-model" }],
		},
	},
	_notes: [
		"内置供应商（Anthropic/OpenAI/Gemini/DeepSeek/Kimi/MiniMax/Moonshot/Qwen Token Plan/Z.AI 等）可直接用 `pipiclaw auth login` 或环境变量接入，无需编辑本文件。",
		"仅在接入中转网关、自建服务、本地 Ollama/vLLM，或覆写内置供应商地址/请求头时，将 _examples 中的条目复制到 providers 下。",
		'apiKey 支持字面量密钥、"$ENV_VAR" 环境变量插值（必须带 $ 前缀），或 "!command" 命令输出。',
		"配置后可在 config.jsonc 中补充 model.default（格式 provider/model）指定默认模型。",
	],
};

export const DEFAULT_BOOTSTRAP_PATHS: BootstrapPaths = {
	appName: APP_NAME,
	appHomeDir: APP_HOME_DIR,
	workspaceDir: WORKSPACE_DIR,
	configPath: CONFIG_PATH,
	authConfigPath: AUTH_CONFIG_PATH,
	modelsConfigPath: MODELS_CONFIG_PATH,
	eventHistoryPath: EVENT_HISTORY_PATH,
};

export class BootstrapExitError extends Error {
	readonly code: number;

	constructor(code: number, message?: string) {
		super(message ?? `Bootstrap requested exit with code ${code}`);
		this.code = code;
		this.name = "BootstrapExitError";
	}
}

export function isBootstrapExitError(error: unknown): error is BootstrapExitError {
	return error instanceof BootstrapExitError;
}

export function readCliVersion(): string {
	try {
		const raw = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf-8")) as {
			version?: unknown;
		};
		return typeof raw.version === "string" && raw.version.trim() ? raw.version : "0.0.0";
	} catch {
		return "0.0.0";
	}
}

/** Return pre-unified legacy config filenames still present in `appHomeDir`. */
export function findLegacyConfigFiles(appHomeDir: string): string[] {
	return LEGACY_CONFIG_FILENAMES.filter((name) => existsSync(join(appHomeDir, name)));
}

function writeTextFileIfMissing(
	path: string,
	content: string,
	label: string,
	created: string[],
	mode?: number,
): boolean {
	if (existsSync(path)) {
		return false;
	}
	writeFileSync(path, content, mode !== undefined ? { encoding: "utf-8", mode } : "utf-8");
	created.push(label);
	return true;
}

function writeJsonFileIfMissing(
	path: string,
	value: unknown,
	label: string,
	created: string[],
	mode?: number,
): boolean {
	return writeTextFileIfMissing(path, `${JSON.stringify(value, null, 2)}\n`, label, created, mode);
}

// App-level config files that may hold secrets (DingTalk client secret, provider API keys,
// Web API key hashes). Created owner-only and tightened on startup when looser bits exist.
const SECRET_FILE_MODE = 0o600;

function hardenExistingSecretFile(path: string): void {
	if (!existsSync(path)) {
		return;
	}
	try {
		const mode = statSync(path).mode & 0o777;
		if ((mode & 0o077) !== 0) {
			chmodSync(path, SECRET_FILE_MODE);
			log.logInfo(`Tightened permissions on ${path} to 0600`);
		}
	} catch (err) {
		log.logWarn("runtime.permissions.tighten_failed", "Config file permission tightening failed", {
			reason: errorMessage(err),
			fields: { path },
		});
	}
}

/** Sync the bundled `schemas/config.schema.json` into `<appHomeDir>/state/config.schema.json`. */
function syncOfflineConfigSchema(appHomeDir: string): void {
	if (!existsSync(BUNDLED_CONFIG_SCHEMA_PATH)) return;
	const target = syncedConfigSchemaPath(appHomeDir);
	try {
		const bundled = readFileSync(BUNDLED_CONFIG_SCHEMA_PATH, "utf-8");
		if (existsSync(target) && readFileSync(target, "utf-8") === bundled) return;
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, bundled, "utf-8");
	} catch (err) {
		log.logWarn("runtime.schema.sync_failed", "Offline config schema sync failed", {
			reason: errorMessage(err),
			fields: { target },
		});
	}
}

export function bootstrapAppHome(paths: BootstrapPaths = DEFAULT_BOOTSTRAP_PATHS): BootstrapResult {
	const created: string[] = [];

	// Clean-cut integrity check: never silently overwrite an unmigrated legacy home with a fresh
	// default `config.jsonc` that would ignore the operator's existing DingTalk/security settings.
	if (!existsSync(paths.configPath)) {
		const legacyFiles = findLegacyConfigFiles(paths.appHomeDir);
		if (legacyFiles.length > 0) {
			throw new StartupRefusal(
				[
					`检测到 ${paths.appHomeDir} 存在旧版配置文件（${legacyFiles.join("、")}），但尚未创建统一配置文件 ${paths.configPath}。`,
					"当前版本已将 channel.json / settings.json / tools.json / security.json 合并为单一 `config.jsonc`（并将 Web API 密钥迁至 `state/webapi/keys.json`），不再自动读取旧格式文件。",
					`请按迁移指南（可直接交给 AI Agent 执行）合并创建 ${paths.configPath} 后重新启动（${docsUrl("migrations/config-jsonc-agent-guide.md")}）；若为废弃旧目录，清理旧文件后再启动即可自动初始化。`,
				].join("\n"),
			);
		}
	}

	if (!existsSync(paths.appHomeDir)) {
		mkdirSync(paths.appHomeDir, { recursive: true });
		created.push("app home");
	}
	if (!existsSync(paths.workspaceDir)) {
		mkdirSync(paths.workspaceDir, { recursive: true });
		created.push("workspace/");
	}

	// Validate current state before supplementing any shared files or capabilities.
	if (initializeDefaultDesk(paths)) created.push("workspace/desk-default/");

	// Only shared capabilities live at the root; work state belongs to desk-<name>/.
	for (const dir of ["skills", "sub-agents"]) {
		const dirPath = join(paths.workspaceDir, dir);
		if (!existsSync(dirPath)) {
			mkdirSync(dirPath, { recursive: true });
			created.push(`workspace/${dir}/`);
		}
	}

	writeTextFileIfMissing(join(paths.workspaceDir, "SOUL.md"), DEFAULT_SOUL, "workspace/SOUL.md", created);
	writeTextFileIfMissing(join(paths.workspaceDir, "AGENTS.md"), DEFAULT_AGENTS, "workspace/AGENTS.md", created);
	writeTextFileIfMissing(
		join(paths.workspaceDir, "MEMORY.md"),
		DEFAULT_WORKSPACE_MEMORY,
		"workspace/MEMORY.md",
		created,
	);
	writeTextFileIfMissing(
		join(paths.workspaceDir, "ENVIRONMENT.md"),
		DEFAULT_ENVIRONMENT,
		"workspace/ENVIRONMENT.md",
		created,
	);

	syncOfflineConfigSchema(paths.appHomeDir);

	const configTemplateCreated = writeTextFileIfMissing(
		paths.configPath,
		CONFIG_TEMPLATE,
		CONFIG_FILENAME,
		created,
		SECRET_FILE_MODE,
	);
	writeJsonFileIfMissing(paths.authConfigPath, {}, "auth.json", created, SECRET_FILE_MODE);
	writeJsonFileIfMissing(paths.modelsConfigPath, MODELS_CONFIG_TEMPLATE, "models.json", created, SECRET_FILE_MODE);

	// Tighten any pre-existing config or key file that predates owner-only creation.
	for (const secretPath of [
		paths.configPath,
		paths.authConfigPath,
		paths.modelsConfigPath,
		webapiKeysPath(paths.appHomeDir),
		webSessionSecretPath(paths.appHomeDir),
	]) {
		hardenExistingSecretFile(secretPath);
	}

	return {
		created,
		configTemplateCreated,
	};
}

export function printBootstrapSummary(
	result: BootstrapResult,
	io: BootstrapIO = console,
	paths: BootstrapPaths = DEFAULT_BOOTSTRAP_PATHS,
): void {
	if (result.created.length === 0) {
		return;
	}

	io.log(`已初始化 ${paths.appName} 配置目录（${paths.appHomeDir}）：`);
	io.log(`  - 已创建 ${result.created.length} 项初始配置与工作区模板（含 config.jsonc 与 default 工位）`);
	io.log(`  - 配置文件权限已自动收紧为 0600；说明见配置文档`);
	io.log("");
}

/** Returns true when `channels.webapi.tls` specifies non-empty `cert` and `key` strings. */
function hasConfiguredWebApiTls(tls: unknown): boolean {
	if (!isPlainObject(tls)) return false;
	return (
		typeof tls.cert === "string" &&
		tls.cert.trim().length > 0 &&
		typeof tls.key === "string" &&
		tls.key.trim().length > 0
	);
}

/** Best-effort display of configured listeners for foreground and daemon CLI output. */
export function readChannelSummary(configPath: string) {
	const read = readJsoncFile(configPath);
	if (!read.exists || !read.ok || !isPlainObject(read.value) || !isPlainObject(read.value.channels)) return undefined;
	const { webapi, web, dingtalk } = read.value.channels;
	const dingTalkEnabled = isPlainObject(dingtalk) && dingtalk.enabled === true;
	if (!isPlainObject(webapi) || webapi.enabled !== true) return { dingTalkEnabled };
	const tcp = typeof webapi.tcp === "string" ? webapi.tcp.trim() : "";
	const tls = hasConfiguredWebApiTls(webapi.tls);
	return {
		dingTalkEnabled,
		webapi: {
			socket: webapi.socket !== false,
			tcp,
			tls,
			baseUrl: tcp ? `${tls ? "https" : "http"}://${tcp}` : undefined,
			consoleEnabled: isPlainObject(web) && web.enabled === true,
		},
	};
}

export function printStartupReadySummary(
	io: BootstrapIO,
	paths: BootstrapPaths,
	transportNames: readonly string[],
	modelStatus?: { ready: boolean; activeModelRef: string },
): void {
	const hasWebApi = transportNames.includes("webapi");
	const webapi = hasWebApi ? readChannelSummary(paths.configPath)?.webapi : undefined;

	io.log("");
	io.log(`🚀 ${paths.appName} 服务已启动（配置目录：${paths.appHomeDir}）`);
	if (hasWebApi) {
		const listeners: string[] = [];
		if (webapi?.baseUrl) listeners.push(`监听 ${webapi.baseUrl}/v1`);
		if (webapi?.socket) listeners.push("本机 Socket");
		io.log(`  - Web API：已启用${listeners.length ? `（${listeners.join(" + ")}）` : ""}`);
		if (webapi?.consoleEnabled && webapi.baseUrl) {
			io.log(`  - Web 工作台：${webapi.baseUrl}/（浏览器直接打开即可使用）`);
		} else {
			io.log(
				`  - Web 工作台：未启用（在 ${paths.configPath} 中开启 channels.web.enabled 并配置 channels.webapi.tcp 即可启用）`,
			);
		}
	}
	if (transportNames.includes("dingtalk")) {
		io.log("  - 钉钉渠道：已启用（可在钉钉私聊或群内 @机器人 对话）");
	} else {
		io.log(`  - 钉钉渠道：未启用（如需接入，编辑 ${paths.configPath} 中 channels.dingtalk 段即可）`);
	}
	if (modelStatus) {
		io.log(
			modelStatus.ready
				? `  - 默认模型：${modelStatus.activeModelRef}（已就绪）`
				: `  - 模型状态：⚠️ 尚未检测到凭据（请执行 \`${paths.appName} auth login\` 或配置 ${paths.modelsConfigPath}）`,
		);
	}
	if (webapi?.socket) io.log(`  - 立即对话：打开新终端运行 \`${paths.appName} tui\`（在项目目录下可加 \`--cwd .\`）`);
	io.log("");
}

/**
 * The one place that lists `pipiclaw`'s top-level subcommands. `parseArgs`'s own `--help` uses it;
 * `main.ts`'s unknown-subcommand branch calls this too so the two cannot drift apart.
 */
export function formatCliCommandsHelp(appName: string): string[] {
	return [
		`  ${appName} [run] [options]            前台启动常驻服务（适合 systemd / pm2 托管）`,
		`  ${appName} start|stop|restart|status  后台启停、重启与查看常驻服务状态`,
		`  ${appName} tui [options] [prompt]     在终端与助手交互对话（自动连接常驻服务或内嵌运行）`,
		`  ${appName} doctor [--json]            一站式只读体检（配置、模型、代理、渠道、外部 CLI 与锁状态）`,
		`  ${appName} auth status|login|logout   管理模型供应商登录凭据（订阅 OAuth / API Key）`,
		`  ${appName} subagents list|init        查看与按需启用外部 Coding CLI 委派角色`,
		`  ${appName} webapi key add|list|remove 管理 Web API 访问密钥（存于 state/webapi/keys.json）`,
	];
}

export function parseArgs(
	argv: string[],
	paths: BootstrapPaths = DEFAULT_BOOTSTRAP_PATHS,
	io: BootstrapIO = console,
): void {
	const args = argv.slice(2);

	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (index === 0 && arg === "run") {
			// Explicit name for the default daemon mode (`pipiclaw run` == `pipiclaw`).
			continue;
		}
		if (arg === "--help" || arg === "-h") {
			io.log("用法：");
			for (const line of formatCliCommandsHelp(paths.appName)) io.log(line);
			io.log("");
			io.log("选项：");
			io.log("  --version                   输出当前版本号并退出");
			io.log("  --help, -h                  显示帮助信息并退出");
			io.log("");
			io.log(`配置文件：${paths.configPath}`);
			io.log(`工作空间：${paths.workspaceDir}`);
			throw new BootstrapExitError(0);
		} else if (arg === "--version") {
			io.log(readCliVersion());
			throw new BootstrapExitError(0);
		} else {
			io.error(`未知参数：${arg}`);
			io.error(`运行 \`${paths.appName} --help\` 查看用法。`);
			throw new BootstrapExitError(1);
		}
	}
}
