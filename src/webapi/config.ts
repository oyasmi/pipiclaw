/**
 * `channel.json`'s `webapi` section: validation and normalization. The rules
 * that keep the defaults safe live here: TLS is optional (a reverse proxy or a trusted LAN may carry plain HTTP), a key is a
 * hash and a name and the desks it may use, and there is always something to listen on.
 */
import { isAbsolute } from "node:path";
import { ChannelConfigError } from "../channel/config.js";
import { isDeskName } from "../desk/paths.js";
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
const SHA256_HEX = /^[0-9a-f]{64}$/;
const WEBAPI_SECTION_KEYS = new Set(["enabled", "socket", "tcp", "tls", "keys"]);
const WEBAPI_TLS_KEYS = new Set(["cert", "key"]);
const WEBAPI_KEY_ENTRY_KEYS = new Set(["name", "sha256", "desks"]);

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

export function parseWebApiConfig(section: unknown): WebApiConfig {
	const issues: string[] = [];
	const raw = isPlainObject(section) ? section : {};
	for (const key of Object.keys(raw)) {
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

	const keys: WebApiKey[] = [];
	if (raw.keys !== undefined && !Array.isArray(raw.keys)) {
		issues.push("webapi: `keys` 必须是数组。");
	}
	const seen = new Set<string>();
	for (const [index, entry] of (Array.isArray(raw.keys) ? raw.keys : []).entries()) {
		const where = `webapi: keys[${index}]`;
		if (!isPlainObject(entry)) {
			issues.push(`${where} 必须是 JSON 对象。`);
			continue;
		}
		for (const key of Object.keys(entry)) {
			if (!WEBAPI_KEY_ENTRY_KEYS.has(key)) {
				issues.push(`${where} 包含未知配置项 \`${key}\`。`);
			}
		}
		const { name, sha256, desks } = entry;
		if (typeof name !== "string" || !KEY_NAME_PATTERN.test(name)) {
			issues.push(`${where}.name 必须匹配 ${KEY_NAME_PATTERN}。`);
		} else if (name === RESERVED_KEY_NAME) {
			issues.push(`${where}.name \`${name}\` 为本机 socket 保留名称，不可用于 TCP key。`);
		} else if (seen.has(name)) {
			issues.push(`${where}.name \`${name}\` 重复定义。`);
		}
		if (typeof sha256 !== "string" || !SHA256_HEX.test(sha256)) {
			issues.push(`${where}.sha256 必须是 64 位小写十六进制字符（请使用 \`pipiclaw webapi key add\` 生成）。`);
		}
		if (
			!Array.isArray(desks) ||
			desks.length === 0 ||
			!desks.every((desk) => typeof desk === "string" && isDeskName(desk))
		) {
			issues.push(`${where}.desks 必须至少包含一个合法的工位名称（如 ["default"]）。`);
		}
		if (typeof name === "string" && typeof sha256 === "string" && Array.isArray(desks)) {
			seen.add(name);
			keys.push({ name, sha256, desks: desks as string[] });
		}
	}

	if (issues.length > 0) throw new ChannelConfigError(issues);
	return { socket: socket as boolean, ...(tcp ? { tcp } : {}), ...(tls ? { tls } : {}), keys };
}
