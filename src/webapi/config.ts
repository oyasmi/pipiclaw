/**
 * `config.jsonc`'s `channels.webapi` section: validation and normalization.
 *
 * Bearer key hashes live separately in `state/webapi/keys.json` (see `keys-store.ts`) so
 * `pipiclaw webapi key add|remove` never rewrites human-authored `config.jsonc`.
 */
import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { ChannelConfigError } from "../channel/config.js";
import { WebApiChannelSchema, WebApiTlsSchema, WebChannelSchema } from "../config/schema.js";
import { isPlainObject } from "../shared/type-guards.js";

export interface WebApiKey {
	name: string;
	/** Lower-case hex SHA-256 of the key; the key itself is never stored. */
	sha256: string;
	/** The desks this key may use; the first is the default for a conversation it starts. */
	desks: string[];
}

export interface WebApiTcp {
	host: string;
	port: number;
	loopback: boolean;
}

export interface WebApiConfig {
	socket: boolean;
	tcp?: WebApiTcp;
	tls?: { cert: string; key: string };
	keys: WebApiKey[];
}

export const KEY_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** `local` is the owner name of the local socket's principal; a TCP key must not share it. */
export const RESERVED_KEY_NAME = "local";
const WEBAPI_SECTION_KEYS = new Set(Object.keys(WebApiChannelSchema.properties));
const WEBAPI_TLS_KEYS = new Set(Object.keys(WebApiTlsSchema.properties));
const WEB_CHANNEL_SECTION_KEYS = new Set(Object.keys(WebChannelSchema.properties));

export interface WebChannelConfig {
	enabled: boolean;
	autoTitle?: boolean;
}

/** Validate an enabled `channels.web` section (`additionalProperties: false`). */
export function parseWebChannelConfig(section: unknown): WebChannelConfig {
	const issues: string[] = [];
	const raw = isPlainObject(section) ? section : {};
	for (const key of Object.keys(raw)) {
		if (!WEB_CHANNEL_SECTION_KEYS.has(key)) {
			issues.push(`web: 未知配置项 \`${key}\`（请检查字段拼写，合法字段见配置参考文档）。`);
		}
	}
	if (typeof raw.enabled !== "boolean") {
		issues.push("web: `enabled` 必须是布尔值（true 或 false）。");
	}
	if (raw.autoTitle !== undefined && typeof raw.autoTitle !== "boolean") {
		issues.push("web: `autoTitle` 必须是布尔值（true 或 false）。");
	}
	if (issues.length > 0) throw new ChannelConfigError(issues);
	return {
		enabled: raw.enabled as boolean,
		...(typeof raw.autoTitle === "boolean" ? { autoTitle: raw.autoTitle } : {}),
	};
}

/**
 * Joint validation for `channels.web.enabled: true` shared by startup (`transports.ts`) and
 * offline checks (`doctor.ts`). Returns actionable issues (empty when ready).
 */
export function validateWebChannelSetup(options: {
	webapiEnabled: boolean;
	webapi?: WebApiConfig;
	staticDir: string;
}): string[] {
	const issues: string[] = [];
	if (!options.webapiEnabled) {
		issues.push("web: 开启 `channels.web` 必须同时启用 `channels.webapi`（`channels.webapi.enabled: true`）。");
	} else if (options.webapi && !options.webapi.tcp) {
		issues.push(
			'web: 开启 `channels.web` 需要为 `channels.webapi.tcp` 配置监听地址（例如 "127.0.0.1:8787"），浏览器无法直接连接 Unix Socket。',
		);
	}
	const indexPath = join(options.staticDir, "index.html");
	if (!existsSync(indexPath)) {
		issues.push(
			`web: Web Console 静态资源未构建（缺少 ${indexPath}），请先运行 \`npm run build:web\` 构建前端产物。`,
		);
	}
	return issues;
}

/** `127.0.0.0/8`, `::1` and `localhost` — the addresses only this machine can reach. */
export function isLoopbackHost(host: string): boolean {
	const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
	if (bare.toLowerCase() === "localhost") return true;
	if (bare === "::1") return true;
	const octets = bare.split(".");
	return (
		octets.length === 4 &&
		octets.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255) &&
		octets[0] === "127"
	);
}

/** `host:port`, with an IPv6 host in brackets. */
export function parseTcpAddress(value: string): WebApiTcp | undefined {
	const match = /^(\[[^\]]+\]|[^:\]]+):(\d{1,5})$/.exec(value.trim());
	if (!match) return undefined;
	const port = Number(match[2]);
	if (port < 1 || port > 65535) return undefined;
	const host = match[1];
	return { host: host.startsWith("[") ? host.slice(1, -1) : host, port, loopback: isLoopbackHost(host) };
}

export function parseWebApiConfig(section: unknown, keys: readonly WebApiKey[] = []): WebApiConfig {
	const issues: string[] = [];
	const raw = isPlainObject(section) ? section : {};
	for (const key of Object.keys(raw)) {
		if (key === "keys") {
			issues.push(
				"webapi: `keys` 已迁至 `state/webapi/keys.json`，请从 config.jsonc 移除该字段并使用 `pipiclaw webapi key add|list|remove` 管理密钥。",
			);
			continue;
		}
		if (!WEBAPI_SECTION_KEYS.has(key)) {
			issues.push(`webapi: 未知配置项 \`${key}\`（请检查字段拼写，合法字段见配置参考文档）。`);
		}
	}
	const socket = raw.socket === undefined ? true : raw.socket;
	if (typeof socket !== "boolean") issues.push("webapi: `socket` 必须是布尔值（true 或 false）。");

	let tcp: WebApiTcp | undefined;
	if (raw.tcp !== undefined && raw.tcp !== null && raw.tcp !== "") {
		tcp = typeof raw.tcp === "string" ? parseTcpAddress(raw.tcp) : undefined;
		if (!tcp)
			issues.push(
				"webapi: `tcp` 格式必须是 `host:port`（如 `127.0.0.1:8787`，IPv6 需加方括号如 `[::1]:8787`），或设为 null 关闭 TCP 监听。",
			);
	}

	let tls: WebApiConfig["tls"];
	if (raw.tls !== undefined && raw.tls !== null) {
		if (isPlainObject(raw.tls)) {
			for (const key of Object.keys(raw.tls)) {
				if (!WEBAPI_TLS_KEYS.has(key)) {
					issues.push(`webapi: tls 包含未知配置项 \`${key}\`。`);
				}
			}
		}
		const cert = isPlainObject(raw.tls) ? raw.tls.cert : undefined;
		const key = isPlainObject(raw.tls) ? raw.tls.key : undefined;
		if (cert === "" && key === "") {
			tls = undefined;
		} else if (typeof cert === "string" && typeof key === "string" && isAbsolute(cert) && isAbsolute(key)) {
			tls = { cert, key };
		} else {
			issues.push("webapi: `tls` 需要填写绝对路径的 `cert` 与 `key`（不启用 TLS 请设为 null）。");
		}
	}

	if (socket === false && !tcp && issues.length === 0) {
		issues.push("webapi: 未开启任何监听地址——请将 `socket` 设为 true，或为 `tcp` 配置 `host:port`。");
	}

	if (issues.length > 0) throw new ChannelConfigError(issues);
	return { socket: socket as boolean, ...(tcp ? { tcp } : {}), ...(tls ? { tls } : {}), keys: [...keys] };
}
