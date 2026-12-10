/**
 * `channel.json`'s `dingtalk` section: the DingTalk transport's configuration shape and validation.
 * The outer file (which sections are on) is `channel/config.ts`'s; the app-home scaffolding only
 * writes the template.
 */
import { ChannelConfigError } from "../channel/config.js";
import { isResponseModeConfig, normalizeResponseMode, type ResponseMode } from "./response-mode.js";

export type BusyMessageMode = "steer" | "followUp";
export type BusyMessageDefaultConfig = BusyMessageMode | "followup";

export function isBusyMessageDefaultConfig(value: unknown): value is BusyMessageDefaultConfig {
	return value === "steer" || value === "followUp" || value === "followup";
}

export function normalizeBusyMessageDefault(value: unknown): BusyMessageMode {
	if (value === undefined) {
		return "steer";
	}
	if (value === "steer") {
		return "steer";
	}
	if (value === "followUp" || value === "followup") {
		return "followUp";
	}
	throw new Error('Invalid `busyMessageDefault`: expected "steer", "followUp", or "followup".');
}

export interface DingTalkConfig {
	clientId: string;
	clientSecret: string;
	robotCode?: string;
	cardTemplateId?: string;
	cardTemplateKey?: string;
	allowFrom?: string[];
	stateDir?: string;
	busyMessageDefault?: BusyMessageDefaultConfig;
	responseMode?: ResponseMode;
	/** Optional response-mode override for DingTalk group chats; inherits `responseMode` when omitted. */
	groupResponseMode?: ResponseMode;
	cardAutoLayout?: boolean;
}

function isPlaceholderString(value: string): boolean {
	return value.trim().startsWith("your-");
}

function listChannelConfigIssues(config: Partial<DingTalkConfig>): string[] {
	const issues: string[] = [];

	if (!config.clientId) {
		issues.push("缺少必填项 `clientId`（如暂不接入钉钉，可将 `dingtalk.enabled` 设为 false）。");
	} else if (isPlaceholderString(config.clientId)) {
		issues.push(
			"请将 `clientId` 的占位值（your-*）替换为真实的钉钉应用 Client ID（如暂不接入钉钉，可将 `dingtalk.enabled` 设为 false）。",
		);
	}

	if (!config.clientSecret) {
		issues.push("缺少必填项 `clientSecret`。");
	} else if (isPlaceholderString(config.clientSecret)) {
		issues.push("请将 `clientSecret` 的占位值（your-*）替换为真实的钉钉应用 Client Secret。");
	}

	if (config.robotCode && isPlaceholderString(config.robotCode)) {
		issues.push('请替换 `robotCode` 的占位值，或将其设为空字符串 `""` 以自动复用 `clientId`。');
	}

	if (config.cardTemplateId && isPlaceholderString(config.cardTemplateId)) {
		issues.push('请替换 `cardTemplateId` 的占位值，或将其设为空字符串 `""` 以暂不启用 AI Card 流式卡片。');
	}

	const rawAllowFrom = (config as { allowFrom?: unknown }).allowFrom;
	if (rawAllowFrom !== undefined) {
		if (!Array.isArray(rawAllowFrom)) {
			issues.push(
				'`allowFrom` 无效：必须是钉钉 `staffId` 字符串数组（如 `["manager1234"]`；若确需允许应用可见范围内所有成员使用，请显式设为 `[]`）。',
			);
		} else if (rawAllowFrom.some((value) => typeof value !== "string")) {
			issues.push("`allowFrom` 无效：数组元素必须全部是字符串（钉钉 `staffId`）。");
		} else if (rawAllowFrom.some((value) => isPlaceholderString(value))) {
			issues.push(
				'请将 `allowFrom` 中的占位值替换为你的钉钉 `staffId`（如 `["manager1234"]`）；若确需允许应用可见范围内所有成员使用，请显式设为 `[]`。',
			);
		} else if (rawAllowFrom.length > 0 && rawAllowFrom.every((value) => value.trim().length === 0)) {
			issues.push(
				"`allowFrom` 不能为空白项列表（清洗后为空不会静默放行全员）；请填入有效的钉钉 `staffId`，若确需开放给应用可见范围全员请显式设为 `[]`。",
			);
		}
	}

	const busyMessageDefault = (config as { busyMessageDefault?: unknown }).busyMessageDefault;
	if (busyMessageDefault !== undefined && !isBusyMessageDefaultConfig(busyMessageDefault)) {
		issues.push('`busyMessageDefault` 无效：仅支持 "steer"、"followUp" 或 "followup"。');
	}

	const responseMode = (config as { responseMode?: unknown }).responseMode;
	if (responseMode !== undefined && !isResponseModeConfig(responseMode)) {
		issues.push(
			'`responseMode` 无效：仅支持 "full_progress_then_plain_final"、"rolling_progress_then_plain_final" 或 "final_card_only"。',
		);
	}

	const groupResponseMode = (config as { groupResponseMode?: unknown }).groupResponseMode;
	if (groupResponseMode !== undefined && !isResponseModeConfig(groupResponseMode)) {
		issues.push(
			'`groupResponseMode` 无效：仅支持 "full_progress_then_plain_final"、"rolling_progress_then_plain_final" 或 "final_card_only"。',
		);
	}

	const cardAutoLayout = (config as { cardAutoLayout?: unknown }).cardAutoLayout;
	if (cardAutoLayout !== undefined && typeof cardAutoLayout !== "boolean") {
		issues.push("`cardAutoLayout` 无效：必须是布尔值（true 或 false）。");
	}

	return issues;
}

/**
 * Validate and normalize the `dingtalk` section (already known to be switched on). Throws a
 * `ChannelConfigError` naming every problem at once.
 */
export function parseDingTalkConfig(section: unknown): DingTalkConfig {
	const { enabled: _enabled, ...fields } = section as Partial<DingTalkConfig> & { enabled?: boolean };
	const parsed = fields as DingTalkConfig;

	const issues = listChannelConfigIssues(parsed);
	if (issues.length > 0) {
		throw new ChannelConfigError(issues.map((issue) => `dingtalk: ${issue}`));
	}

	parsed.cardTemplateKey = parsed.cardTemplateKey || "content";
	parsed.robotCode = parsed.robotCode?.trim() ? parsed.robotCode : parsed.clientId;
	parsed.busyMessageDefault = normalizeBusyMessageDefault(
		(parsed as { busyMessageDefault?: unknown }).busyMessageDefault,
	);
	parsed.responseMode = normalizeResponseMode((parsed as { responseMode?: unknown }).responseMode);
	if ((parsed as { groupResponseMode?: unknown }).groupResponseMode !== undefined) {
		parsed.groupResponseMode = normalizeResponseMode((parsed as { groupResponseMode?: unknown }).groupResponseMode);
	}
	parsed.cardAutoLayout = (parsed as { cardAutoLayout?: boolean }).cardAutoLayout ?? true;
	if (Array.isArray(parsed.allowFrom)) {
		parsed.allowFrom = parsed.allowFrom.map((value) => value.trim()).filter((value) => value.length > 0);
	}

	return parsed;
}
