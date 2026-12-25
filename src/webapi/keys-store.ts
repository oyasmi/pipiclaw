/**
 * Machine-managed storage for Web API bearer key hashes at `<appHomeDir>/state/webapi/keys.json`.
 *
 * Kept separate from `config.jsonc` so `pipiclaw webapi key add|remove` can update and hot-reload
 * keys atomically without touching human-maintained config comments or formatting.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { isDeskName } from "../desk/paths.js";
import { writeFileAtomically } from "../shared/atomic-file.js";
import { errorMessage } from "../shared/text-utils.js";
import { isPlainObject } from "../shared/type-guards.js";
import { WILDCARD_DESK } from "./auth.js";
import { KEY_NAME_PATTERN, RESERVED_KEY_NAME, type WebApiKey } from "./config.js";

const SHA256_HEX = /^[0-9a-f]{64}$/;
const WEBAPI_KEY_ENTRY_KEYS = new Set(["name", "sha256", "desks"]);

function isValidKeyDesk(desk: unknown): desk is string {
	return typeof desk === "string" && (desk === WILDCARD_DESK || isDeskName(desk));
}

export interface WebApiKeysFile {
	version: 1;
	keys: WebApiKey[];
}

export function parseWebApiKeysList(rawKeys: unknown): { keys: WebApiKey[]; issues: string[] } {
	const issues: string[] = [];
	const keys: WebApiKey[] = [];
	if (rawKeys === undefined) return { keys, issues };
	if (!Array.isArray(rawKeys)) {
		issues.push("webapi keys: `keys` 必须是数组。");
		return { keys, issues };
	}

	const seen = new Set<string>();
	for (const [index, entry] of rawKeys.entries()) {
		const where = `webapi keys[${index}]`;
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
		if (!Array.isArray(desks) || desks.length === 0 || !desks.every(isValidKeyDesk)) {
			issues.push(`${where}.desks 必须至少包含一个合法的工位名称（如 ["default"]，或 ["*"] 代表全部工位）。`);
		}
		if (
			typeof name === "string" &&
			KEY_NAME_PATTERN.test(name) &&
			name !== RESERVED_KEY_NAME &&
			!seen.has(name) &&
			typeof sha256 === "string" &&
			SHA256_HEX.test(sha256) &&
			Array.isArray(desks) &&
			desks.length > 0 &&
			desks.every(isValidKeyDesk)
		) {
			seen.add(name);
			keys.push({ name, sha256, desks: desks as string[] });
		}
	}
	return { keys, issues };
}

export function loadWebApiKeysFile(keysPath: string): { keys: WebApiKey[]; issues: string[]; exists: boolean } {
	if (!existsSync(keysPath)) {
		return { keys: [], issues: [], exists: false };
	}
	try {
		const parsed: unknown = JSON.parse(readFileSync(keysPath, "utf-8"));
		if (!isPlainObject(parsed)) {
			return { keys: [], issues: [`${keysPath} 必须是 JSON 对象。`], exists: true };
		}
		if (parsed.version !== undefined && parsed.version !== 1) {
			return { keys: [], issues: [`${keysPath} 版本不支持：${String(parsed.version)}`], exists: true };
		}
		const { keys, issues } = parseWebApiKeysList(parsed.keys);
		return { keys, issues, exists: true };
	} catch (error) {
		return { keys: [], issues: [`无法解析 ${keysPath}：${errorMessage(error)}`], exists: true };
	}
}

export async function saveWebApiKeysFile(keysPath: string, keys: readonly WebApiKey[]): Promise<void> {
	const dir = dirname(keysPath);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	try {
		chmodSync(dir, 0o700);
	} catch {
		// Best-effort on filesystems that don't support POSIX modes.
	}
	const payload: WebApiKeysFile = { version: 1, keys: [...keys] };
	await writeFileAtomically(keysPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
}
