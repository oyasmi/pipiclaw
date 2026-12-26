/**
 * Persists user-uploaded `input_image` attachments into `WebApiMediaStore` so conversation
 * history items carry reloadable `/v1/console/media/med_...` URLs without embedding multi-MB
 * base64 payloads inside `responses.jsonl`.
 */
import { extensionForMimeType } from "../channel/attachments.js";
import type { InboundAttachment } from "../channel/ingress.js";
import * as log from "../log.js";
import { sniffImageMimeType } from "../shared/image-prepare.js";
import { errorMessage } from "../shared/text-utils.js";
import type { WebApiMediaStore } from "./console/media-store.js";
import type { InputItem } from "./response-record.js";

export async function persistInputImageItems(
	mediaStore: WebApiMediaStore,
	options: {
		conversationId: string;
		owner: string;
		attachments: readonly InboundAttachment[];
		items: readonly InputItem[];
	},
): Promise<InputItem[]> {
	const imageAttachments = options.attachments.filter((att) => att.kind === "image");
	if (imageAttachments.length === 0) return [...options.items];

	const urls: Array<string | undefined> = [];
	for (const att of imageAttachments) {
		try {
			const ext = extensionForMimeType(sniffImageMimeType(att.data));
			const meta = await mediaStore.saveBuffer({
				data: att.data,
				conversationId: options.conversationId,
				owner: options.owner,
				kind: "image",
				fileName: `upload-${att.index}.${ext}`,
			});
			urls.push(`/v1/console/media/${meta.id}`);
		} catch (error) {
			log.logWarn("webapi.input_image.persist_failed", "Inbound Web API image persist failed", {
				reason: errorMessage(error),
				fields: { conversationId: options.conversationId },
			});
			urls.push(undefined);
		}
	}

	let imgIdx = 0;
	return options.items.map((item) => {
		if (item.role !== "user" || !Array.isArray(item.content)) return item;
		let changed = false;
		const nextContent = item.content.map((part) => {
			if (part.type !== "input_image") return part;
			const url = urls[imgIdx++];
			if (!url) return part;
			changed = true;
			return { ...part, image_url: url };
		});
		return changed ? { ...item, content: nextContent } : item;
	});
}
