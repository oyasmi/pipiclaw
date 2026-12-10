/**
 * Low-level DingTalk HTTP: the shared axios instance, the two API hosts, and the one POST that
 * delivers every non-card robot message (plain text/markdown, images, files).
 */
import axios from "axios";
import type { GroupMention } from "../channel/transport.js";
import * as log from "../log.js";
import { errorMessage } from "../shared/text-utils.js";
import { isRecord } from "../shared/type-guards.js";
import type { DingTalkConfig } from "./config.js";

export const DINGTALK_API = "https://api.dingtalk.com";
// Media upload lives on the legacy oapi host, not the v1.0 api host. It returns a
// reusable `media_id` that the v1.0 robot send endpoints reference (photoURL /
// mediaId). The `access_token` query param is the same app access token minted by
// `/v1.0/oauth2/accessToken` — DingTalk unified the internal-app token across both
// hosts — so the one `AccessTokenProvider` is reused rather than fetching a second token.
export const DINGTALK_OAPI = "https://oapi.dingtalk.com";

// Bound every outbound DingTalk HTTP call. Without this, axios waits forever on a
// hung connection, and a stalled card-streaming request would wedge the delivery
// sync loop (never resolving flush()), leaving the whole channel permanently busy.
// A timeout turns "hang" into a normal failure that the existing fallback paths
// (bounded snapshot replay / sendPlain) already handle.
const DINGTALK_HTTP_TIMEOUT_MS = 15_000;
export const http = axios.create({ timeout: DINGTALK_HTTP_TIMEOUT_MS });

/** Where a channel's messages go: enough to pick the DM-vs-group endpoint and the recipient. */
export interface ConversationMeta {
	conversationId: string;
	conversationType: string;
	senderId: string;
	/** Temporary session webhook from inbound Stream frames; supports native group @mentions. */
	sessionWebhook?: string;
	/** Epoch ms when `sessionWebhook` expires. */
	sessionWebhookExpiredTime?: number;
}

const MARKDOWN_SYNTAX_PATTERN = /^#{1,6}\s|^\s*[-*]\s|\*\*.*\*\*|```|`[^`]+`|\[.*?\]\(.*?\)/m;
const MAX_MARKDOWN_TITLE_CHARS = 30;

/** Heuristic shared by `sendPlain` and `sendViaSessionWebhook` when the caller omits `markdown`. */
export function hasMarkdownSyntax(text: string): boolean {
	return MARKDOWN_SYNTAX_PATTERN.test(text);
}

/**
 * Derive a concise, human-readable DingTalk Markdown preview title from the first semantic line
 * (stripping Markdown markers, HTML `<a atId>` tags, and code-fence lines) so mobile chat lists
 * and push notifications show the message topic instead of a generic `[Bot]`.
 */
export function deriveMarkdownTitle(text: string, fallback = "Bot"): string {
	for (const rawLine of text.split(/\r?\n/)) {
		const trimmed = rawLine.trim();
		if (!trimmed || trimmed.startsWith("```") || /^[-*_]{3,}$/.test(trimmed)) continue;
		const cleaned = trimmed
			.replace(/^#{1,6}\s+/, "")
			.replace(/^>\s*/, "")
			.replace(/^(?:[-*+]|\d+\.)\s+/, "")
			.replace(/<a\s+atId="[^"]*">([^<]*)<\/a>/g, "$1")
			.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
			.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
			.replace(/[*_`~]+/g, "")
			.replace(/\s+/g, " ")
			.trim();
		if (!cleaned) continue;
		return cleaned.length > MAX_MARKDOWN_TITLE_CHARS ? `${cleaned.slice(0, MAX_MARKDOWN_TITLE_CHARS)}…` : cleaned;
	}
	return fallback;
}

/**
 * Format text for DingTalk `sessionWebhook` @mentions: replace `@name` with `@userId` (rendered as
 * a highlighted `@name` by DingTalk clients) and prepend any unreferenced `@userId` so Markdown
 * mentions still highlight cleanly without duplicating `@name @name`.
 */
export function formatSessionWebhookMentionText(text: string, mentions: readonly GroupMention[]): string {
	let result = text;
	const missingPrefixes: string[] = [];
	for (const mention of mentions) {
		const idToken = `@${mention.userId}`;
		if (result.includes(idToken)) continue;
		const displayName = mention.name?.trim();
		if (displayName && result.includes(`@${displayName}`)) {
			result = result.replaceAll(`@${displayName}`, idToken);
			continue;
		}
		missingPrefixes.push(idToken);
	}
	if (missingPrefixes.length === 0) return result;
	const separator = result.includes("\n") ? "\n" : " ";
	return `${missingPrefixes.join(" ")}${separator}${result}`;
}

function escapeHtmlAttr(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeHtmlText(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Format text for DingTalk AI Card group @mentions using `<a atId="userId">displayName</a>`,
 * paired with `imGroupOpenDeliverModel.atUserIds`.
 */
export function formatCardMentionText(text: string, mentions: readonly GroupMention[]): string {
	let result = text;
	const missingPrefixes: string[] = [];
	for (const mention of mentions) {
		const escapedId = escapeHtmlAttr(mention.userId);
		const displayName = mention.name?.trim() || mention.userId;
		const tag = `<a atId="${escapedId}">${escapeHtmlText(displayName)}</a>`;
		if (result.includes(`atId="${escapedId}"`)) continue;
		const idToken = `@${mention.userId}`;
		if (result.includes(idToken)) {
			result = result.replaceAll(idToken, tag);
			continue;
		}
		const rawName = mention.name?.trim();
		if (rawName && result.includes(`@${rawName}`)) {
			result = result.replaceAll(`@${rawName}`, tag);
			continue;
		}
		missingPrefixes.push(tag);
	}
	if (missingPrefixes.length === 0) return result;
	const separator = result.includes("\n") ? "\n" : " ";
	return `${missingPrefixes.join(" ")}${separator}${result}`;
}

/**
 * Format text for plain group message fallback when neither sessionWebhook nor card delivery
 * succeeded: keep human-readable `@name` and avoid leaking raw `staffId` tokens.
 */
export function formatPlainFallbackMentionText(text: string, mentions: readonly GroupMention[]): string {
	let result = text;
	const missingPrefixes: string[] = [];
	for (const mention of mentions) {
		const displayName = mention.name?.trim();
		if (!displayName) continue;
		const nameToken = `@${displayName}`;
		const idToken = `@${mention.userId}`;
		if (result.includes(idToken)) {
			result = result.replaceAll(idToken, nameToken);
			continue;
		}
		if (result.includes(nameToken)) continue;
		missingPrefixes.push(nameToken);
	}
	if (missingPrefixes.length === 0) return result;
	const separator = result.includes("\n") ? "\n" : " ";
	return `${missingPrefixes.join(" ")}${separator}${result}`;
}

function redactWebhookError(message: string): string {
	return message.replace(/https?:\/\/\S+/g, "<redacted-url>");
}

/**
 * POST a group message with real @mentions via DingTalk's inbound `sessionWebhook`.
 * Checks both HTTP status and DingTalk's oapi `errcode` (oapi can return HTTP 200 on failure).
 * Never logs the webhook URL.
 */
export async function sendViaSessionWebhook(
	sessionWebhook: string,
	text: string,
	opts: { title?: string; markdown?: boolean; mentions: readonly GroupMention[] },
): Promise<boolean> {
	const formatted = formatSessionWebhookMentionText(text, opts.mentions);
	const useMarkdown = opts.markdown ?? (opts.title !== undefined || hasMarkdownSyntax(formatted));
	const title = opts.title?.trim() || deriveMarkdownTitle(text);
	const at = {
		atUserIds: opts.mentions.map((mention) => mention.userId),
		isAtAll: false,
	};
	const body: Record<string, unknown> = useMarkdown
		? { msgtype: "markdown", markdown: { title, text: formatted }, at }
		: { msgtype: "text", text: { content: formatted }, at };

	try {
		const response = await http.post(sessionWebhook, body, {
			headers: { "Content-Type": "application/json" },
		});
		if (isRecord(response.data) && typeof response.data.errcode === "number" && response.data.errcode !== 0) {
			log.logWarn("dingtalk.session_webhook.failed", "Session webhook send failed", {
				reason: redactWebhookError(String(response.data.errmsg ?? response.data.errcode)),
				fields: { errcode: response.data.errcode },
			});
			return false;
		}
		return true;
	} catch (err) {
		if (axios.isAxiosError(err) && err.response) {
			log.logWarn("dingtalk.session_webhook.failed", "Session webhook send failed", {
				reason: redactWebhookError(JSON.stringify(err.response.data)),
				fields: { status: err.response.status },
			});
		} else {
			log.logWarn("dingtalk.session_webhook.failed", "Session webhook send failed", {
				reason: redactWebhookError(errorMessage(err)),
			});
		}
		return false;
	}
}

/**
 * POST a robot message with an arbitrary msgKey/msgParam, routing DM vs group
 * to the correct endpoint. The single outbound path for every non-card message:
 * plain text/markdown, images, and files.
 */
export async function sendRobotMessage(
	deps: { config: DingTalkConfig; getAccessToken: () => Promise<string | null> },
	meta: ConversationMeta,
	msgKey: string,
	msgParam: string,
): Promise<boolean> {
	const token = await deps.getAccessToken();
	if (!token) return false;

	const robotCode = deps.config.robotCode || deps.config.clientId;
	const isGroup = meta.conversationType === "2";
	const url = isGroup
		? `${DINGTALK_API}/v1.0/robot/groupMessages/send`
		: `${DINGTALK_API}/v1.0/robot/oToMessages/batchSend`;

	const body: Record<string, unknown> = { robotCode, msgKey, msgParam };
	if (isGroup) {
		body.openConversationId = meta.conversationId;
	} else {
		body.userIds = [meta.senderId];
	}

	try {
		await http.post(url, body, {
			headers: {
				"x-acs-dingtalk-access-token": token,
				"Content-Type": "application/json",
			},
		});
		return true;
	} catch (err) {
		if (axios.isAxiosError(err) && err.response) {
			log.logWarn("dingtalk.send.failed", "Message send failed", {
				reason: JSON.stringify(err.response.data),
				fields: { msgKey, status: err.response.status },
			});
		} else {
			log.logWarn("dingtalk.send.failed", "Message send failed", {
				reason: errorMessage(err),
				fields: { msgKey },
			});
		}
		return false;
	}
}
