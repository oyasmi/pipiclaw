/**
 * `config.jsonc`'s `channels` section: one sub-section per transport, each with its own
 * `enabled` switch. This file only decides *which* channels are on; what is inside a section is
 * that transport's own business, and a section that is off is never looked at beyond its switch,
 * so credentials can stay in the file while a transport is disabled.
 */
import { createHash, randomBytes } from "node:crypto";
import { docsUrl } from "../paths.js";
import { parseJsoncStrict } from "../shared/jsonc.js";
import { errorMessage } from "../shared/text-utils.js";
import { isPlainObject } from "../shared/type-guards.js";

export const CHANNEL_SECTION_NAMES = ["dingtalk", "webapi", "web"] as const;
export type ChannelSectionName = (typeof CHANNEL_SECTION_NAMES)[number];

/** The raw content of every channel section that is switched on. */
export type EnabledChannelSections = Partial<Record<ChannelSectionName, unknown>>;

export const hashWebApiKey = (key: string): string => createHash("sha256").update(key).digest("hex");

/** A new Web API bearer key: `pk_` and 256 random bits. Shown once; only its SHA-256 hash is persisted. */
export function generateWebApiKey(): string {
	return `pk_${randomBytes(32).toString("base64url")}`;
}

/** `config.jsonc`'s `channels` section (or one of its transports) cannot be used; `issues` say what to fix. */
export class ChannelConfigError extends Error {
	constructor(readonly issues: string[]) {
		super(issues.join("\n"));
		this.name = "ChannelConfigError";
	}
}

export function parseChannelConfig(text: string): EnabledChannelSections {
	let parsed: unknown;
	try {
		parsed = parseJsoncStrict(text);
	} catch (error) {
		throw new ChannelConfigError([`JSONC 格式无效：${errorMessage(error)}`]);
	}
	if (!isPlainObject(parsed)) {
		throw new ChannelConfigError(["顶层必须是包含 `channels` 段的 JSONC 对象。"]);
	}

	const issues: string[] = [];
	for (const legacyTopKey of CHANNEL_SECTION_NAMES) {
		if (Object.hasOwn(parsed, legacyTopKey)) {
			issues.push(
				`\`${legacyTopKey}\` 请移入 \`channels.${legacyTopKey}\` 段中（config.jsonc 统一将渠道配置放在 \`channels\` 下，见 ${docsUrl("configuration.md")}）。`,
			);
		}
	}

	const rawChannels = parsed.channels;
	if (rawChannels === undefined) {
		if (issues.length > 0) throw new ChannelConfigError(issues);
		return {};
	}
	if (!isPlainObject(rawChannels)) {
		issues.push("`channels` 必须是包含 `dingtalk`、`webapi` 和/或 `web` 的对象。");
		throw new ChannelConfigError(issues);
	}

	for (const key of Object.keys(rawChannels)) {
		if (!(CHANNEL_SECTION_NAMES as readonly string[]).includes(key)) {
			issues.push(
				`未知的渠道分段 \`channels.${key}\`（仅支持 ${CHANNEL_SECTION_NAMES.map((name) => `\`${name}\``).join("、")}，见 ${docsUrl("configuration.md")}）。`,
			);
		}
	}

	const enabled: EnabledChannelSections = {};
	for (const name of CHANNEL_SECTION_NAMES) {
		const section = rawChannels[name];
		if (section === undefined) continue;
		if (!isPlainObject(section)) {
			issues.push(`\`channels.${name}\` 必须是 JSON 对象。`);
			continue;
		}
		if (typeof section.enabled !== "boolean") {
			issues.push(`\`channels.${name}.enabled\` 必须是布尔值（true 或 false）。`);
			continue;
		}
		if (section.enabled) enabled[name] = section;
	}

	if (issues.length > 0) throw new ChannelConfigError(issues);
	return enabled;
}
