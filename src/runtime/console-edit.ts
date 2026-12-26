import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { writeFileAtomicallySync } from "../shared/atomic-file.js";
import { fileStamp } from "../shared/format.js";
import { parseJsonc, patchJsoncProperty } from "../shared/jsonc.js";
import { isPlainObject } from "../shared/type-guards.js";
import { badRequest, conflict, serverError } from "../webapi/errors.js";

export type Fields = Record<string, unknown>;
export function record(value: unknown): Fields {
	return isPlainObject(value) ? value : {};
}
export function string(value: unknown) {
	return typeof value === "string" ? value : "";
}
export function strings(value: unknown) {
	return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}
const FIELD_LABELS: Record<string, string> = {
	provider: "供应商 ID",
	name: "名称",
	baseUrl: "服务地址",
	url: "服务地址",
	api: "API 协议",
	"API Key": "API Key",
	apiKey: "API Key",
	models: "模型列表",
	"models.id": "模型 ID",
	contextWindow: "上下文窗口",
	maxTokens: "最大输出长度",
	command: "启动命令",
	cwd: "工作目录",
	headers: "请求头",
	env: "环境变量",
	"tools.web.proxy": "网页代理",
	"tools.web.search.baseUrl": "主搜索实例地址",
	"tools.web.search.fallback.baseUrl": "备用搜索实例地址",
	"tools.web.search.provider": "主搜索源",
	"tools.web.search.fallback.provider": "备用搜索源",
	"fallback.provider": "备用搜索源",
	allowFrom: "允许人员名单",
	allowFromGroup: "允许群聊名单",
	channels: "渠道配置",
	"channels.webapi": "Web API 配置",
	clientId: "Client ID",
	clientSecret: "Client Secret",
	"clientId / clientSecret": "应用凭据",
	model: "模型配置",
	"model.default": "默认模型",
	"model.fallback": "备用模型",
	"model.subagent": "子智能体模型",
	MCP: "MCP 连接",
	HTTP: "HTTP 配置",
};
const MESSAGE_ONLY_FIELDS = new Set(["model", "MCP", "channels", "changes"]);
const DEFAULT_INVALID_MESSAGE = "请检查字段类型和取值。";
function fieldLabel(field: string): string {
	if (FIELD_LABELS[field]) return FIELD_LABELS[field];
	if (field.endsWith(".headers")) return "请求头";
	if (field.endsWith(".env")) return "环境变量";
	if (field.endsWith(".baseUrl")) return "实例地址";
	return field;
}
export function invalid(field: string, message = DEFAULT_INVALID_MESSAGE): never {
	const text =
		MESSAGE_ONLY_FIELDS.has(field) && message !== DEFAULT_INVALID_MESSAGE
			? message
			: `${fieldLabel(field)}：${message}`;
	throw badRequest("invalid_setting", text, field);
}
export function fields(value: unknown, allowed: readonly string[], field = "配置") {
	if (!isPlainObject(value) || Object.keys(value).some((k) => !allowed.includes(k)))
		invalid(field, "包含无法编辑的内容，请检查设置。");
	return value;
}
export function safeName(name: string) {
	return !!name && !Object.hasOwn(Object.prototype, name) && !/[\r\n\0]/.test(name);
}
export function validateAddress(value: unknown, field: string, proxy = false) {
	const url = typeof value === "string" && URL.canParse(value) ? new URL(value) : undefined;
	if (
		!url?.hostname ||
		!["http:", "https:", ...(proxy ? ["socks5:", "socks4:"] : [])].includes(url.protocol) ||
		(!proxy && (url.username || url.password))
	)
		invalid(field, "请填写有效的服务地址。");
}
export function displayAddress(value: unknown) {
	if (!value || value === "direct") return string(value);
	if (typeof value !== "string" || !URL.canParse(value)) return "";
	const url = new URL(value);
	url.username = "";
	url.password = "";
	url.hash = "";
	url.search = "";
	return url.href;
}
export const MISSING_FILE_REVISION = "missing";

export function revisionOf(path: string): string {
	return fileStamp(path) || MISSING_FILE_REVISION;
}

export function requireRevision(path: string, version: unknown) {
	if (!version || revisionOf(path) !== version)
		throw conflict("settings_changed", "配置已被修改，请重新读取后再保存。");
}

/** Work on the original JSONC text. Never serialize a redacted snapshot back to disk. */
export class EditDocument {
	readonly revision: string;
	private text: string;
	root: Fields;
	constructor(
		private path: string,
		...args: [] | [unknown] | [unknown, boolean]
	) {
		const allowMissing = args[1] === true;
		this.revision = revisionOf(path);
		if (args.length && args[0] !== undefined) requireRevision(path, args[0]);
		if (allowMissing && !existsSync(path)) {
			this.text = "{}\n";
			this.root = {};
			return;
		}
		try {
			this.text = readFileSync(path, "utf8");
		} catch {
			throw serverError(`无法读取 ${basename(path)}，请检查文件权限。`);
		}
		const { value, errors } = parseJsonc(this.text);
		if (errors.length) invalid(basename(path), `请修复第 ${errors[0].line} 行第 ${errors[0].column} 列的语法。`);
		if (!isPlainObject(value)) invalid(basename(path), "请将文件顶层修复为对象。");
		this.root = value;
	}
	set(path: (string | number)[], value: unknown) {
		if (path.some((k) => typeof k === "string" && !safeName(k))) invalid("字段名");
		const current = path.reduce<unknown>(
			(item, key) =>
				item && typeof item === "object" && Object.hasOwn(item, key) ? (item as Fields)[key] : undefined,
			this.root,
		);
		if (JSON.stringify(current) === JSON.stringify(value)) return;
		try {
			this.text = patchJsoncProperty(this.text, path, value);
		} catch {
			invalid(path.join("."), "无法修改，请检查文件结构。");
		}
		const parsed = parseJsonc(this.text);
		if (parsed.errors.length || !isPlainObject(parsed.value)) invalid(path.join("."));
		this.root = parsed.value;
	}
	map(path: string[], patch: unknown, model = false) {
		if (!isPlainObject(patch)) invalid(path.join("."));
		for (const [key, v] of Object.entries(patch)) {
			if (
				!safeName(key) ||
				!key.trim() ||
				(v !== null && (typeof v !== "string" || /[\r\n\0]/.test(v) || (model && v.trimStart().startsWith("!"))))
			)
				invalid(path.join("."), "请检查名称和值，命令式凭据请在文件中管理。");
			this.set([...path, key], v ?? undefined);
		}
	}
	commit() {
		requireRevision(this.path, this.revision);
		try {
			writeFileAtomicallySync(this.path, this.text, { mode: 0o600 });
		} catch {
			throw serverError(`保存 ${basename(this.path)} 失败，请检查文件权限和可用空间后重试。`);
		}
	}
}
