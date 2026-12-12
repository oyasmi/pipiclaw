/**
 * `channel.json`'s `dingtalk` section: the DingTalk transport's configuration shape and validation.
 * The outer file (which sections are on) is `channel/config.ts`'s; the app-home scaffolding only
 * writes the template.
 */
import { ChannelConfigError } from "../channel/config.js";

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
	allowFromGroup?: string[];
	stateDir?: string;
	busyMessageDefault?: BusyMessageDefaultConfig;
	cardAutoLayout?: boolean;
}

function isPlaceholderString(value: string): boolean {
	return value.trim().startsWith("your-");
}

function hasChannelPrefix(value: string): boolean {
	return value.trim().toLowerCase().startsWith("dingtalk:");
}

function normalizeAllowList(values: readonly string[] | undefined): string[] {
	if (!values) return [];
	return values.map((value) => value.trim()).filter((value) => value.length > 0);
}

interface AllowListSpec {
	field: "allowFrom" | "allowFromGroup";
	idLabel: string;
	example: string;
	prefixHint: string;
	openScope: string;
	emptyHint: string;
}

const ALLOW_FROM_SPEC: AllowListSpec = {
	field: "allowFrom",
	idLabel: "钉钉 `staffId`",
	example: '["manager1234"]',
	prefixHint: "不要包含 `dingtalk:dm:` 等频道前缀",
	openScope: "应用可见范围内所有成员",
	emptyHint: "不放行个人账号请设为 `[]`",
};

const ALLOW_FROM_GROUP_SPEC: AllowListSpec = {
	field: "allowFromGroup",
	idLabel: "钉钉群 `conversationId`",
	example: '["cidXXXX=="]',
	prefixHint: "请去掉 `dingtalk:group:` 前缀",
	openScope: "所有群聊",
	emptyHint: "不额外放行群聊请设为 `[]`",
};

function validateAllowList(
	raw: unknown,
	spec: AllowListSpec,
	issues: string[],
): { valid: boolean; normalized: string[] } {
	if (raw === undefined) {
		return { valid: true, normalized: [] };
	}
	if (!Array.isArray(raw)) {
		issues.push(
			`\`${spec.field}\` 无效：必须是${spec.idLabel}字符串数组（如 \`${spec.example}\`；${spec.emptyHint}，确需放行${spec.openScope}请显式设为 \`["*"]\`）。`,
		);
		return { valid: false, normalized: [] };
	}
	if (raw.some((value) => typeof value !== "string")) {
		issues.push(`\`${spec.field}\` 无效：数组元素必须全部是字符串（${spec.idLabel}或 \`"*"\`）。`);
		return { valid: false, normalized: [] };
	}
	if (raw.some((value) => isPlaceholderString(value))) {
		issues.push(
			`请将 \`${spec.field}\` 中的占位值替换为真实的${spec.idLabel}（如 \`${spec.example}\`）；${spec.emptyHint}，确需放行${spec.openScope}请显式设为 \`["*"]\`。`,
		);
		return { valid: false, normalized: [] };
	}
	if (raw.some((value) => hasChannelPrefix(value))) {
		issues.push(`\`${spec.field}\` 请填写原生${spec.idLabel}（如 \`${spec.example}\`），${spec.prefixHint}。`);
		return { valid: false, normalized: [] };
	}
	const normalized = normalizeAllowList(raw);
	if (raw.length > 0 && normalized.length === 0) {
		issues.push(
			`\`${spec.field}\` 不能为空白项列表；请填入有效的${spec.idLabel}，${spec.emptyHint}，确需放行${spec.openScope}请显式设为 \`["*"]\`。`,
		);
		return { valid: false, normalized: [] };
	}
	return { valid: true, normalized };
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
		issues.push('请替换 `cardTemplateId` 的占位值，或将其设为空字符串 `""` 以暂不启用 AI Card 过程卡片。');
	}

	const allowFromResult = validateAllowList((config as { allowFrom?: unknown }).allowFrom, ALLOW_FROM_SPEC, issues);
	const allowFromGroupResult = validateAllowList(
		(config as { allowFromGroup?: unknown }).allowFromGroup,
		ALLOW_FROM_GROUP_SPEC,
		issues,
	);
	if (
		allowFromResult.valid &&
		allowFromGroupResult.valid &&
		allowFromResult.normalized.length === 0 &&
		allowFromGroupResult.normalized.length === 0
	) {
		issues.push(
			'`allowFrom` 和 `allowFromGroup` 不能同时为空（当前不会放行任何私聊或群聊消息）；请至少填入你的钉钉 `staffId` 或受信群 `conversationId`，若确需向应用可见范围全员开放请显式将 `allowFrom` 设为 `["*"]`。',
		);
	}

	const busyMessageDefault = (config as { busyMessageDefault?: unknown }).busyMessageDefault;
	if (busyMessageDefault !== undefined && !isBusyMessageDefaultConfig(busyMessageDefault)) {
		issues.push('`busyMessageDefault` 无效：仅支持 "steer"、"followUp" 或 "followup"。');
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
	parsed.cardAutoLayout = (parsed as { cardAutoLayout?: boolean }).cardAutoLayout ?? true;
	parsed.allowFrom = normalizeAllowList(parsed.allowFrom);
	parsed.allowFromGroup = normalizeAllowList(parsed.allowFromGroup);

	return parsed;
}
