import { readFileSync } from "node:fs";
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
export function invalid(field: string, message = "请检查字段类型和取值。"): never {
	throw badRequest("invalid_setting", `${field} · ${message}`, field);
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
export function requireRevision(path: string, version: unknown) {
	if (!version || fileStamp(path) !== version)
		throw conflict("settings_changed", "配置已被修改，请重新读取后再保存。");
}

/** Work on the original JSONC text. Never serialize a redacted snapshot back to disk. */
export class EditDocument {
	readonly revision: string;
	private text: string;
	root: Fields;
	constructor(
		private path: string,
		...expected: [] | [unknown]
	) {
		this.revision = fileStamp(path);
		if (expected.length) requireRevision(path, expected[0]);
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
