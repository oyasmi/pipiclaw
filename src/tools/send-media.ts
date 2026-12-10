import type { AgentTool } from "@earendil-works/pi-agent-core";
import { basename, extname } from "path";
import { Type } from "typebox";
import type { GroupMessenger, KnownGroupChannel, SendMedia } from "../channel/transport.js";
import type { FileStore } from "../file-store.js";
import { DEFAULT_SECURITY_CONFIG } from "../security/config.js";
import { checkPathGuard } from "../security/path-guard-check.js";
import type { SecurityConfig, SecurityRuntimeContext } from "../security/types.js";
import { RecoverableToolError } from "../shared/recoverable-error.js";
import { formatSize } from "./truncate.js";

/** Extensions delivered as inline images; everything else goes as a file attachment. */
const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp"]);
/** Matches DingTalk's 20MB robot file cap while bounding the Buffer read into memory. */
const MAX_SEND_MEDIA_BYTES = 20 * 1024 * 1024;

const sendMediaSchema = Type.Object({
	path: Type.String({ description: "Local file path (relative to the current working directory, or absolute)" }),
	fileName: Type.Optional(
		Type.String({ description: "Display name for the recipient; defaults to the file's own name" }),
	),
	channelId: Type.Optional(
		Type.String({
			description:
				"Optional target known group channel ID (e.g. dingtalk:group:cid...) to send the attachment to a group from a DM, TUI, or task. Omit to send to the current channel.",
		}),
	),
});

export interface SendMediaToolOptions {
	/** Transport that delivers attachments to the current channel; omitted when the current channel (e.g. TUI) cannot receive files. */
	sendMedia?: SendMedia;
	/** Optional group messenger enabling cross-channel attachment delivery to known groups only. */
	groupMessenger?: GroupMessenger;
	/** The channel this tool instance is bound to — supplied by the runtime, not the model. */
	channelId: string;
	securityConfig?: SecurityConfig;
	securityContext?: SecurityRuntimeContext;
}

function formatKnownGroups(groups: readonly KnownGroupChannel[]): string {
	return groups.map((group) => `- ${group.channelId}${group.name ? ` (${group.name})` : ""}`).join("\n");
}

function formatGroupLabel(group: KnownGroupChannel): string {
	return group.name ? `group "${group.name}" (${group.channelId})` : `group ${group.channelId}`;
}

/**
 * Send a workspace file to the current channel (or a known group channel when `channelId` is
 * supplied) as a native attachment (inline image or downloadable file). Every path passes the same
 * path-guard as the file tools before any bytes leave the box, and cross-channel delivery is
 * strictly limited to known groups from `groupMessenger.listGroups()`.
 */
export function createSendMediaTool(
	fileStore: FileStore,
	options: SendMediaToolOptions,
): AgentTool<typeof sendMediaSchema> {
	const securityConfig = options.securityConfig ?? DEFAULT_SECURITY_CONFIG;
	const securityContext = options.securityContext ?? { agentWorkspaceDir: process.cwd(), cwd: process.cwd() };

	return {
		name: "send_media",
		label: "send_media",
		description:
			"Send a local file to the current channel (or a known group chat via `channelId`) as a native attachment. " +
			"Image files (jpg, png, gif, webp, bmp) are delivered inline; everything else is sent as a downloadable file. " +
			"Use this to hand the user or a group a generated report, screenshot, chart, or export — not for showing file contents to yourself (use `read` for that).",
		parameters: sendMediaSchema,
		execute: async (
			_toolCallId: string,
			{ path, fileName, channelId: rawChannelId }: { path: string; fileName?: string; channelId?: string },
			signal?: AbortSignal,
		): Promise<{ content: { type: "text"; text: string }[]; details: undefined }> => {
			const requestedChannelId = rawChannelId?.trim();
			let targetChannelId = options.channelId;
			let deliver: SendMedia | undefined = options.sendMedia;
			let targetLabel = "the channel";

			if (requestedChannelId && requestedChannelId !== options.channelId) {
				const groupSender = options.groupMessenger?.sendMedia;
				if (!groupSender || !options.groupMessenger) {
					throw new RecoverableToolError(
						"Cross-channel attachment delivery to groups is not available on this runtime. Omit `channelId` to send to the current channel.",
					);
				}
				const knownGroups = options.groupMessenger.listGroups();
				const group = knownGroups.find((entry) => entry.channelId === requestedChannelId);
				if (!group) {
					if (knownGroups.length === 0) {
						throw new RecoverableToolError(
							"No DingTalk group is known yet. Ask the user to @mention the bot once in the target group so Pipiclaw can record it.",
						);
					}
					throw new RecoverableToolError(
						`Unknown group channel "${requestedChannelId}". Pick a channelId from the known groups below and retry:\n${formatKnownGroups(knownGroups)}`,
					);
				}
				targetChannelId = group.channelId;
				deliver = groupSender;
				targetLabel = formatGroupLabel(group);
			} else if (!deliver) {
				const knownGroups = options.groupMessenger?.listGroups() ?? [];
				if (knownGroups.length > 0 && options.groupMessenger?.sendMedia) {
					throw new RecoverableToolError(
						"The current channel cannot receive attachments directly. Pass a known group `channelId` below to send to a group, or give the user the local file path:\n" +
							formatKnownGroups(knownGroups),
					);
				}
				throw new RecoverableToolError(
					"The current channel cannot receive attachments, and no DingTalk group is known yet. Give the user the local file path instead.",
				);
			}

			const target = await checkPathGuard(path, "read", securityConfig, securityContext, {
				tool: "send_media",
				channelId: targetChannelId,
			});

			const stat = await fileStore.stat(target);
			if (!stat || !stat.isFile) {
				throw new RecoverableToolError(
					`Cannot send ${path}: not a regular file. Locate the generated file and retry with its path.`,
				);
			}
			if (stat.size > MAX_SEND_MEDIA_BYTES) {
				throw new RecoverableToolError(
					`Cannot send ${path}: it is ${formatSize(stat.size)}, over the ${formatSize(MAX_SEND_MEDIA_BYTES)} send limit. ` +
						"Compress or split it first, or provide the path so the user can fetch it directly.",
				);
			}
			if (stat.size === 0) {
				throw new RecoverableToolError(
					`Cannot send ${path}: the file is empty. Generate the content before sending it.`,
				);
			}

			const { data } = await fileStore.readBytes(target, { signal });

			const name = fileName?.trim() || basename(path);
			// Route by the *real file's* extension, not the display name: `fileName` is only a label,
			// so a PNG sent with fileName "报告" must still be delivered as an image (fix plan §4).
			const kind = IMAGE_EXTENSIONS.has(extname(path).toLowerCase()) ? "image" : "file";

			const result = await deliver(targetChannelId, { data, fileName: name, kind });
			if (!result.ok) {
				throw new RecoverableToolError(
					`${result.error ?? "Failed to send the file to the channel."} ` +
						"To recover: pack unsupported extensions (.md/.json/.log/code) into a .zip or export as .txt/.pdf/.csv, " +
						"compress images over 1MB, or include the key content / local path directly in your reply.",
				);
			}

			return {
				content: [
					{
						type: "text",
						text: `Sent ${kind === "image" ? "image" : "file"} "${name}" (${(data.length / 1024).toFixed(1)}KB) to ${targetLabel}.`,
					},
				],
				details: undefined,
			};
		},
	};
}
