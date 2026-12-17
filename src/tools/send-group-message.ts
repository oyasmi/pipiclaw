import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import type { GroupMention, GroupMessenger, KnownGroupChannel } from "../channel/transport.js";
import { RecoverableToolError } from "../shared/recoverable-error.js";

/** Upper bound on a single group message so oversized logs are not dumped into a group chat. */
const MAX_GROUP_MESSAGE_CHARS = 4_000;
const MAX_GROUP_MENTIONS = 20;

const mentionSchema = Type.Object({
	userId: Type.String({ description: "DingTalk staffId/userId." }),
	name: Type.Optional(Type.String({ description: "Display name." })),
});

const sendGroupMessageSchema = Type.Object({
	text: Type.String({ description: "Plain text or Markdown." }),
	channelId: Type.Optional(Type.String({ description: "Known group channel ID. Omit to post to the current group." })),
	mentions: Type.Optional(Type.Array(mentionSchema)),
	title: Type.Optional(Type.String({ description: "Markdown preview title." })),
});

export interface SendGroupMessageToolOptions {
	groupMessenger: GroupMessenger;
	/** Current session's channel ID; used as default target when `channelId` is omitted in a group chat. */
	channelId: string;
	/** True inside a `TaskLane` step (where final text logs to the task, never replying with `[SILENT]`). */
	isTaskSession?: boolean;
}

function formatGroupLabel(group: KnownGroupChannel): string {
	return group.name ? `"${group.name}" (${group.channelId})` : group.channelId;
}

function formatKnownGroupsList(groups: readonly KnownGroupChannel[]): string {
	return groups.map((group) => `- ${group.channelId}${group.name ? ` (${group.name})` : ""}`).join("\n");
}

const RESERVED_MENTION_ALL_RE = /^@?all$/i;

function normalizeMentions(raw: readonly GroupMention[] | undefined): GroupMention[] {
	if (!raw || raw.length === 0) return [];
	const seen = new Set<string>();
	const result: GroupMention[] = [];
	for (const item of raw) {
		const userId = item.userId.trim();
		if (!userId) continue;
		if (RESERVED_MENTION_ALL_RE.test(userId)) {
			throw new RecoverableToolError(
				"@all / @所有人 is not supported by send_group_message. Omit @all or mention specific members by userId and retry.",
			);
		}
		if (userId.startsWith("$:")) {
			throw new RecoverableToolError(
				`Invalid mention userId "${userId}": encrypted DingTalk IDs cannot be @mentioned. Use a real staffId/userId or omit this mention.`,
			);
		}
		if (seen.has(userId)) continue;
		seen.add(userId);
		const name = item.name?.trim();
		result.push(name ? { userId, name } : { userId });
	}
	return result;
}

function formatMentionSummary(mentions: readonly GroupMention[]): string {
	return mentions.map((mention) => `@${mention.name || mention.userId}`).join(", ");
}

/**
 * Post a message to a known group chat with optional real `@mentions` (spec 077).
 * Available across DMs, group chats, TUI sessions, scheduled events, and background tasks
 * whenever a group-capable transport (e.g. DingTalk) is enabled. Never exposes `@all`.
 */
export function createSendGroupMessageTool(
	options: SendGroupMessageToolOptions,
): AgentTool<typeof sendGroupMessageSchema> {
	return {
		name: "send_group_message",
		label: "send_group_message",
		description:
			"Post to an authorized group with optional real @mentions. See outbound-group.md for targeting and fallback.",
		parameters: sendGroupMessageSchema,
		execute: async (
			_toolCallId: string,
			params: { text: string; channelId?: string; mentions?: GroupMention[]; title?: string },
		): Promise<{ content: { type: "text"; text: string }[]; details: undefined }> => {
			const text = params.text.trim();
			if (!text) {
				throw new RecoverableToolError("Message text cannot be empty. Provide the text to send and retry.");
			}
			if (text.length > MAX_GROUP_MESSAGE_CHARS) {
				throw new RecoverableToolError(
					`Message text is ${text.length} chars, over the ${MAX_GROUP_MESSAGE_CHARS}-char group message limit. Summarize it and retry.`,
				);
			}

			const mentions = normalizeMentions(params.mentions);
			if (mentions.length > MAX_GROUP_MENTIONS) {
				throw new RecoverableToolError(
					`Too many mentions (${mentions.length}); at most ${MAX_GROUP_MENTIONS} members can be @mentioned in one message. Narrow the list and retry.`,
				);
			}

			const knownGroups = options.groupMessenger.listGroups();
			const requestedChannelId = params.channelId?.trim();
			const targetChannelId = requestedChannelId || options.channelId;
			const targetGroup = knownGroups.find((group) => group.channelId === targetChannelId);

			if (!targetGroup) {
				if (knownGroups.length === 0) {
					throw new RecoverableToolError(
						"No DingTalk group is known yet. Ask the user to @mention the bot once in the target group so Pipiclaw can record it.",
					);
				}
				const reason = requestedChannelId
					? `Unknown group channel "${requestedChannelId}".`
					: "Current channel is not a known group.";
				throw new RecoverableToolError(
					`${reason} Check the authorized destination against the available groups below. Ask the user if ambiguous:\n${formatKnownGroupsList(knownGroups)}`,
				);
			}

			const title = params.title?.trim() || undefined;
			const result = await options.groupMessenger.send(targetChannelId, {
				text,
				...(title ? { title } : {}),
				...(mentions.length > 0 ? { mentions } : {}),
			});

			if (!result.ok) {
				throw new RecoverableToolError(
					`${result.error ?? "Failed to send the group message."} Check delivery before retrying. If uncertain, report the unknown status.`,
				);
			}

			const label = formatGroupLabel(targetGroup);
			const sameChannelNote =
				!options.isTaskSession && targetChannelId === options.channelId
					? " This message was already posted to the current group; reply with [SILENT] if no extra chat reply is needed."
					: "";

			if (mentions.length > 0 && result.mentionsDelivered === false) {
				return {
					content: [
						{
							type: "text",
							text:
								`Sent message to group ${label} as a plain group message, but real @mentions (${formatMentionSummary(mentions)}) ` +
								`could not be triggered because both session webhook and card delivery failed. ` +
								"Let the user know the message was posted without real @ notification.",
						},
					],
					details: undefined,
				};
			}

			const via = result.delivery ? ` via ${result.delivery}` : "";
			const mentionPart = mentions.length > 0 ? ` (${formatMentionSummary(mentions)})` : "";
			return {
				content: [
					{
						type: "text",
						text: `Sent message to group ${label}${via}${mentionPart}.${sameChannelNote}`,
					},
				],
				details: undefined,
			};
		},
	};
}
