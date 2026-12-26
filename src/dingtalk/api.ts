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

export interface DingTalkHttpErrorInfo {
	reason: string;
	status?: number;
	code?: string;
	responseData?: unknown;
}

/** Extract status, axios code, and readable reason from any DingTalk HTTP failure. */
export function describeDingTalkHttpError(err: unknown, options?: { redactUrls?: boolean }): DingTalkHttpErrorInfo {
	const sanitize = (text: string) => (options?.redactUrls ? redactWebhookError(text) : text);
	if (axios.isAxiosError(err)) {
		if (err.response) {
			const raw = typeof err.response.data === "string" ? err.response.data : JSON.stringify(err.response.data);
			return {
				reason: sanitize(raw || errorMessage(err)),
				status: err.response.status,
				...(err.code ? { code: err.code } : {}),
				responseData: err.response.data,
			};
		}
		return {
			reason: sanitize(errorMessage(err)),
			...(err.code ? { code: err.code } : {}),
		};
	}
	return { reason: sanitize(errorMessage(err)) };
}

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
const BLOCK_MARKDOWN_START_RE = /^\s*(?:#{1,6}\s|[-*+]\s|\d+\.\s|>\s|```|~~~)/;
const PROTECTED_SPAN_RE = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`|<a\s+atId="[^"]*">[\s\S]*?<\/a>)/g;
const EMAIL_LOCAL_CHAR_RE = /[A-Za-z0-9._%+-]/;
const ASCII_IDENT_END_RE = /[A-Za-z0-9_.-]$/;
const ASCII_IDENT_CONT_RE = /[A-Za-z0-9_./-]/;
const MAX_MARKDOWN_TITLE_CHARS = 30;

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function sliceCodePoints(text: string, maxChars: number): string {
	const chars = Array.from(text);
	return chars.length > maxChars ? `${chars.slice(0, maxChars).join("")}…` : text;
}

/** Heuristic shared by `sendPlain` and `sendViaSessionWebhook` when the caller omits `markdown`. */
export function hasMarkdownSyntax(text: string): boolean {
	return MARKDOWN_SYNTAX_PATTERN.test(text);
}

/**
 * Derive a concise, human-readable DingTalk Markdown preview title from the first semantic line
 * (stripping Markdown markers, HTML `<a atId>` tags, and code-fence lines) so mobile chat lists
 * and push notifications show the message topic instead of a generic `[Bot]`.
 */
export function deriveMarkdownTitle(text: string, fallback = "Bot", mentions?: readonly GroupMention[]): string {
	const nameById = new Map<string, string>();
	for (const mention of mentions ?? []) {
		const name = mention.name?.trim();
		if (mention.userId && name) nameById.set(mention.userId, name);
	}
	for (const rawLine of text.split(/\r?\n/)) {
		const trimmed = rawLine.trim();
		if (!trimmed || trimmed.startsWith("```") || trimmed.startsWith("~~~") || /^[-*_]{3,}$/.test(trimmed)) continue;
		let line = trimmed;
		if (nameById.size > 0) {
			line = applyMentionRules(
				line,
				[...nameById.entries()].map(([id, name]) => ({
					literal: `@${id}`,
					mentionIndex: 0,
					replacement: `@${name}`,
				})),
				new Set<number>(),
			);
		}
		const cleaned = line
			.replace(/^#{1,6}\s+/, "")
			.replace(/^>\s*/, "")
			.replace(/^(?:[-*+]|\d+\.)\s+/, "")
			.replace(/<a\s+atId="[^"]*">([^<]*)<\/a>/g, "$1")
			.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
			.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
			.replace(/[*`~]+/g, "")
			.replace(/(^|[^\w])_+|_+([^\w]|$)/g, "$1$2")
			.replace(/\s+/g, " ")
			.trim();
		if (!cleaned) continue;
		return sliceCodePoints(cleaned, MAX_MARKDOWN_TITLE_CHARS);
	}
	return fallback;
}

interface MentionRule {
	literal: string;
	mentionIndex: number;
	replacement: string;
}

/**
 * Single-pass, longest-first replacement over prose segments outside fenced code blocks, inline
 * code spans, and existing `<a atId>` tags. Refuses matches embedded inside emails (`a@b.com`),
 * scoped package names (`@dev/pkg`), or longer ASCII identifiers (`@1234` when looking for `@123`).
 */
function applyMentionRules(text: string, rules: readonly MentionRule[], matched: Set<number>): string {
	if (rules.length === 0) return text;
	const sorted = [...rules].sort((a, b) => b.literal.length - a.literal.length);
	const byLiteral = new Map<string, MentionRule>();
	for (const rule of sorted) {
		if (!byLiteral.has(rule.literal)) byLiteral.set(rule.literal, rule);
	}
	const pattern = new RegExp([...byLiteral.keys()].map((literal) => escapeRegExp(literal)).join("|"), "g");
	const parts = text.split(PROTECTED_SPAN_RE);
	for (let i = 0; i < parts.length; i += 2) {
		const segment = parts[i] ?? "";
		if (!segment) continue;
		parts[i] = segment.replace(pattern, (found, offset: number, full: string) => {
			const prev = offset > 0 ? full[offset - 1]! : "";
			if (prev && EMAIL_LOCAL_CHAR_RE.test(prev)) return found;
			const next = offset + found.length < full.length ? full[offset + found.length]! : "";
			if (next && ASCII_IDENT_END_RE.test(found) && ASCII_IDENT_CONT_RE.test(next)) return found;
			const rule = byLiteral.get(found);
			if (!rule) return found;
			matched.add(rule.mentionIndex);
			return rule.replacement;
		});
	}
	return parts.join("");
}

function prependMissingMentions(result: string, missingPrefixes: readonly string[]): string {
	if (missingPrefixes.length === 0) return result;
	const separator = result.includes("\n") || BLOCK_MARKDOWN_START_RE.test(result) ? "\n" : " ";
	return `${missingPrefixes.join(" ")}${separator}${result}`;
}

/**
 * Format text for DingTalk `sessionWebhook` @mentions: replace `@name` with `@userId` (rendered as
 * a highlighted `@name` by DingTalk clients) and prepend any unreferenced `@userId` so Markdown
 * mentions still highlight cleanly without duplicating `@name @name`.
 */
export function formatSessionWebhookMentionText(text: string, mentions: readonly GroupMention[]): string {
	const rules: MentionRule[] = [];
	for (let i = 0; i < mentions.length; i++) {
		const mention = mentions[i]!;
		const idToken = `@${mention.userId}`;
		rules.push({ literal: idToken, mentionIndex: i, replacement: idToken });
		const displayName = mention.name?.trim();
		if (displayName && displayName !== mention.userId) {
			rules.push({ literal: `@${displayName}`, mentionIndex: i, replacement: idToken });
		}
	}
	const matched = new Set<number>();
	const result = applyMentionRules(text, rules, matched);
	const missingPrefixes: string[] = [];
	for (let i = 0; i < mentions.length; i++) {
		if (!matched.has(i)) missingPrefixes.push(`@${mentions[i]!.userId}`);
	}
	return prependMissingMentions(result, missingPrefixes);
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
	const matched = new Set<number>();
	const rules: MentionRule[] = [];
	const tags: string[] = [];
	for (let i = 0; i < mentions.length; i++) {
		const mention = mentions[i]!;
		const escapedId = escapeHtmlAttr(mention.userId);
		const displayName = mention.name?.trim() || mention.userId;
		const tag = `<a atId="${escapedId}">${escapeHtmlText(displayName)}</a>`;
		tags.push(tag);
		if (text.includes(`atId="${escapedId}"`)) {
			matched.add(i);
			continue;
		}
		rules.push({ literal: `@${mention.userId}`, mentionIndex: i, replacement: tag });
		const rawName = mention.name?.trim();
		if (rawName && rawName !== mention.userId) {
			rules.push({ literal: `@${rawName}`, mentionIndex: i, replacement: tag });
		}
	}
	const result = applyMentionRules(text, rules, matched);
	const missingPrefixes: string[] = [];
	for (let i = 0; i < mentions.length; i++) {
		if (!matched.has(i)) missingPrefixes.push(tags[i]!);
	}
	return prependMissingMentions(result, missingPrefixes);
}

/**
 * Format text for plain group message fallback when neither sessionWebhook nor card delivery
 * succeeded: keep human-readable `@name` and avoid leaking raw `staffId` tokens.
 */
export function formatPlainFallbackMentionText(text: string, mentions: readonly GroupMention[]): string {
	const matched = new Set<number>();
	const rules: MentionRule[] = [];
	for (let i = 0; i < mentions.length; i++) {
		const mention = mentions[i]!;
		const displayName = mention.name?.trim();
		if (!displayName) {
			matched.add(i);
			continue;
		}
		const nameToken = `@${displayName}`;
		rules.push({ literal: `@${mention.userId}`, mentionIndex: i, replacement: nameToken });
		if (displayName !== mention.userId) {
			rules.push({ literal: nameToken, mentionIndex: i, replacement: nameToken });
		}
	}
	const result = applyMentionRules(text, rules, matched);
	const missingPrefixes: string[] = [];
	for (let i = 0; i < mentions.length; i++) {
		if (!matched.has(i)) {
			const displayName = mentions[i]!.name?.trim();
			if (displayName) missingPrefixes.push(`@${displayName}`);
		}
	}
	return prependMissingMentions(result, missingPrefixes);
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
	opts: { title?: string; markdown?: boolean; mentions: readonly GroupMention[]; onRejected?: () => void },
): Promise<boolean> {
	const formatted = formatSessionWebhookMentionText(text, opts.mentions);
	const useMarkdown = opts.markdown ?? (opts.title !== undefined || hasMarkdownSyntax(formatted));
	const title = opts.title?.trim() || deriveMarkdownTitle(text, "Bot", opts.mentions);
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
			opts.onRejected?.();
			return false;
		}
		return true;
	} catch (err) {
		const info = describeDingTalkHttpError(err, { redactUrls: true });
		log.logWarn("dingtalk.session_webhook.failed", "Session webhook send failed", {
			reason: info.reason,
			...(info.status !== undefined ? { fields: { status: info.status } } : {}),
		});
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
		const info = describeDingTalkHttpError(err);
		log.logWarn("dingtalk.send.failed", "Message send failed", {
			reason: info.reason,
			fields: info.status !== undefined ? { msgKey, status: info.status } : { msgKey },
		});
		return false;
	}
}
