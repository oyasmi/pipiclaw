/**
 * `/v1/console/conversations/*` routes: list threads with unread/live phase, pure-UI rename/pin,
 * read-state updates, desk rebinding, `/new`, `/compact`, and `/reload`.
 */
import type { FastifyInstance } from "fastify";
import type { ContextRef } from "../../channel/channel-context.js";
import { isDeskName, normalizeDeskName } from "../../desk/paths.js";
import { isPlainObject } from "../../shared/type-guards.js";
import { badRequest, conflict, forbidden, notFound } from "../errors.js";
import { sendError } from "../http.js";
import { channelIdOf, newId } from "../ids.js";
import { conversationItems, paginate } from "../items.js";
import { isTerminal, outputTextOf, type ResponseRecord } from "../response-record.js";
import { canAccess } from "../service.js";
import type { WebApiMediaStore } from "./media-store.js";
import { assertDeskAllowed, type ConsoleRouteDeps, requireConsolePort } from "./routes-context.js";

const MAX_TITLE_CHARS = 120;
const MAX_LIST_LIMIT = 200;

function truncateSnippet(text: string, maxChars: number): string {
	const cleaned = text.trim();
	if (cleaned.length <= maxChars) return cleaned;
	return `${cleaned.slice(0, maxChars - 1).trimEnd()}…`;
}

function stripMarkdownForPreview(raw: string): string {
	return raw
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/```[^\n]*\n?/g, " ")
		.replace(/<\/?[a-zA-Z][\w:-]*(?:\s[^>]*)?>/g, " ")
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/(?:\/[\w.@+-]+){3,}/g, (match) => match.split("/").pop() || match)
		.replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+)/gm, "")
		.replace(/(\*\*|__|~~|`)/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

function firstUserSnippet(responses: readonly ResponseRecord[]): string | undefined {
	for (const record of responses) {
		for (const item of record.input_items) {
			if (item.type !== "message" || item.role !== "user") continue;
			if (Array.isArray(item.content)) {
				const text = stripMarkdownForPreview(
					item.content
						.flatMap((part) => (part.type === "input_text" && part.text.trim() ? [part.text.trim()] : []))
						.join(" "),
				);
				if (text) return truncateSnippet(text, 52);
			}
		}
	}
	return undefined;
}

function previewOfResponse(record: ResponseRecord | undefined): string {
	if (!record) return "";
	if (record.status === "failed" && record.error?.message) {
		return truncateSnippet(record.error.message.replace(/\s+/g, " "), 90);
	}
	const finalText = stripMarkdownForPreview(outputTextOf(record.output));
	if (finalText) return truncateSnippet(finalText, 90);
	for (let i = record.output.length - 1; i >= 0; i--) {
		const item = record.output[i];
		if (item?.type === "message") {
			const text = stripMarkdownForPreview(
				item.content.flatMap((part) => (part.type === "output_text" ? [part.text] : [])).join(" "),
			);
			if (text) return truncateSnippet(text, 90);
		}
	}
	return firstUserSnippet([record]) ?? "";
}

function extractUserInputText(record: ResponseRecord): { hasUserMessage: boolean; text: string } {
	let hasUserMessage = false;
	const chunks: string[] = [];
	for (const item of record.input_items) {
		if (item.type !== "message" || item.role !== "user") continue;
		hasUserMessage = true;
		if (Array.isArray(item.content)) {
			for (const part of item.content) {
				if (part.type === "input_text" && typeof part.text === "string" && part.text.length > 0) {
					chunks.push(part.text);
				}
			}
		}
	}
	return { hasUserMessage, text: chunks.join("\n") };
}

const MEDIA_URL_PATTERN = /\/v1\/console\/media\/(med_[0-9a-f]{24})/g;

function collectMediaIdsFromText(text: string, into: Set<string>): void {
	for (const match of text.matchAll(MEDIA_URL_PATTERN)) {
		if (match[1]) into.add(match[1]);
	}
}

function collectReferencedMediaIds(records: readonly ResponseRecord[]): Set<string> {
	const ids = new Set<string>();
	for (const record of records) {
		for (const item of record.input_items) {
			if (item.type !== "message" || !Array.isArray(item.content)) continue;
			for (const part of item.content) {
				if (part.type === "input_image" && typeof part.image_url === "string") {
					collectMediaIdsFromText(part.image_url, ids);
				} else if (part.type === "input_text" && typeof part.text === "string") {
					collectMediaIdsFromText(part.text, ids);
				}
			}
		}
		for (const item of record.output) {
			const raw = item as unknown as Record<string, unknown>;
			if (isPlainObject(raw.pipiclaw_attachment)) {
				if (typeof raw.pipiclaw_attachment.id === "string") {
					ids.add(raw.pipiclaw_attachment.id);
				}
				if (typeof raw.pipiclaw_attachment.url === "string") {
					collectMediaIdsFromText(raw.pipiclaw_attachment.url, ids);
				}
			}
			if (item.type === "message" && Array.isArray(item.content)) {
				for (const part of item.content) {
					if (part.type === "output_text" && typeof part.text === "string") {
						collectMediaIdsFromText(part.text, ids);
					}
				}
			}
		}
	}
	return ids;
}

async function cloneResponsesForFork(
	records: readonly ResponseRecord[],
	options: {
		targetConversationId: string;
		owner: string;
		sourceSessionFile: string;
		targetSessionFile: string;
		entryIds: ReadonlySet<string>;
		mediaStore?: WebApiMediaStore;
	},
): Promise<ResponseRecord[]> {
	const mediaMap = new Map<string, string>();
	const cloneMediaId = async (mediaId: string): Promise<string> => {
		const cached = mediaMap.get(mediaId);
		if (cached) return cached;
		if (!options.mediaStore) return mediaId;
		const cloned = await options.mediaStore.cloneMediaForConversation(
			mediaId,
			options.targetConversationId,
			options.owner,
		);
		const nextId = cloned?.id ?? mediaId;
		mediaMap.set(mediaId, nextId);
		return nextId;
	};

	const rewriteMediaUrlsInText = async (text: string): Promise<string> => {
		const ids = new Set<string>();
		for (const match of text.matchAll(MEDIA_URL_PATTERN)) {
			if (match[1]) ids.add(match[1]);
		}
		if (ids.size === 0) return text;
		let result = text;
		for (const id of ids) {
			const nextId = await cloneMediaId(id);
			if (nextId !== id) {
				result = result.replaceAll(`/v1/console/media/${id}`, `/v1/console/media/${nextId}`);
			}
		}
		return result;
	};

	const cloned: ResponseRecord[] = [];
	let prevId: string | null = null;
	for (const original of records) {
		const copy = structuredClone(original);
		copy.id = newId("resp");
		copy.conversation_id = options.targetConversationId;
		copy.owner = options.owner;
		copy.previous_response_id = prevId;
		if (
			copy.context_ref &&
			copy.context_ref.sessionFile === options.sourceSessionFile &&
			options.entryIds.has(copy.context_ref.leafId)
		) {
			copy.context_ref = { sessionFile: options.targetSessionFile, leafId: copy.context_ref.leafId };
		} else {
			delete copy.context_ref;
		}

		for (const item of copy.input_items) {
			if (item.type !== "message" || !Array.isArray(item.content)) continue;
			for (const part of item.content) {
				if (part.type === "input_image" && typeof part.image_url === "string") {
					part.image_url = await rewriteMediaUrlsInText(part.image_url);
				}
			}
		}

		for (const item of copy.output) {
			const record = item as unknown as Record<string, unknown>;
			if (isPlainObject(record.pipiclaw_attachment) && typeof record.pipiclaw_attachment.id === "string") {
				const nextId = await cloneMediaId(record.pipiclaw_attachment.id);
				record.pipiclaw_attachment.id = nextId;
				record.pipiclaw_attachment.url = `/v1/console/media/${nextId}`;
			}
			if (item.type === "message" && Array.isArray(item.content)) {
				for (const part of item.content) {
					if (part.type === "output_text" && typeof part.text === "string") {
						part.text = await rewriteMediaUrlsInText(part.text);
					}
				}
			}
		}

		prevId = copy.id;
		cloned.push(copy);
	}
	return cloned;
}

function remapContextRefs(
	records: readonly ResponseRecord[],
	sourceSessionFile: string | undefined,
	targetSessionFile: string | undefined,
	entryIds: ReadonlySet<string> | undefined,
): ResponseRecord[] {
	return records.map((record) => {
		const copy = structuredClone(record);
		if (
			copy.context_ref &&
			sourceSessionFile &&
			targetSessionFile &&
			entryIds &&
			copy.context_ref.sessionFile === sourceSessionFile &&
			entryIds.has(copy.context_ref.leafId)
		) {
			copy.context_ref = { sessionFile: targetSessionFile, leafId: copy.context_ref.leafId };
		}
		return copy;
	});
}

export function registerConsoleConversationRoutes(app: FastifyInstance, deps: ConsoleRouteDeps): void {
	app.get<{ Querystring: { desk?: string; q?: string; limit?: string; offset?: string } }>(
		"/v1/console/conversations",
		async (request, reply) => {
			const port = deps.consolePort;
			const rawDeskFilter = request.query.desk?.trim();
			let deskFilter: string | undefined;
			if (rawDeskFilter) {
				const normalized = normalizeDeskName(rawDeskFilter);
				if (!isDeskName(normalized)) {
					return sendError(
						reply,
						badRequest("invalid_desk_name", `Invalid desk name "${rawDeskFilter}".`, "desk"),
					);
				}
				deskFilter = normalized;
			}
			const queryText = request.query.q?.trim().toLowerCase() || undefined;
			let limit = 100;
			if (request.query.limit !== undefined && request.query.limit.trim() !== "") {
				const parsedLimit = Number(request.query.limit);
				if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > MAX_LIST_LIMIT) {
					return sendError(
						reply,
						badRequest("invalid_value", `\`limit\` must be an integer between 1 and ${MAX_LIST_LIMIT}.`, "limit"),
					);
				}
				limit = parsedLimit;
			}
			let offset = 0;
			if (request.query.offset !== undefined && request.query.offset.trim() !== "") {
				const parsedOffset = Number(request.query.offset);
				if (!Number.isInteger(parsedOffset) || parsedOffset < 0) {
					return sendError(
						reply,
						badRequest("invalid_value", "`offset` must be a non-negative integer.", "offset"),
					);
				}
				offset = parsedOffset;
			}

			const allowedDesks = request.principal.local ? undefined : request.principal.desks;
			const rows = [];

			for (const conversation of deps.service.store.listConversations()) {
				if (!canAccess(request.principal, conversation.owner)) continue;
				const channelId = channelIdOf(conversation.id);
				const responses = deps.service.responsesOf(conversation.id);
				const latest = responses.at(-1);
				const resolved = port?.resolveChannelDesk(channelId);
				const fallbackDesk = allowedDesks?.[0] ?? "default";
				const desk = resolved?.desk ?? latest?.desk ?? conversation.metadata?.desk ?? fallbackDesk;
				if (allowedDesks && !allowedDesks.includes(desk)) continue;
				if (deskFilter && desk !== deskFilter) continue;

				const customTitle = conversation.metadata?.title?.trim();
				const title = customTitle || firstUserSnippet(responses) || "新对话";
				const pinned = conversation.metadata?.pinned === "true";
				const updatedAt = latest ? (latest.completed_at ?? latest.created_at) : conversation.created_at;
				const lastPreview = previewOfResponse(latest);

				if (queryText) {
					const haystack = `${title}\n${lastPreview}\n${conversation.id}\n${desk}`.toLowerCase();
					if (!haystack.includes(queryText)) continue;
				}

				const runnerPhase = port?.getTurnPhase(channelId) ?? "idle";
				const turnPhase =
					runnerPhase !== "idle"
						? runnerPhase
						: latest && (latest.status === "queued" || latest.status === "in_progress")
							? "streaming"
							: "idle";
				const completionOrder = deps.readState?.completionOrderOf(conversation.id) ?? 0;
				const unread = deps.readState ? deps.readState.isUnread(request.principal.name, conversation.id) : false;

				rows.push({
					id: conversation.id,
					channelId,
					title,
					customTitle: Boolean(customTitle),
					desk,
					pinned,
					createdAt: conversation.created_at,
					updatedAt,
					responseCount: responses.length,
					latestResponseId: latest?.id ?? null,
					completionOrder,
					turnPhase,
					unread,
					hasError: latest?.status === "failed",
					lastPreview,
				});
			}

			rows.sort((a, b) => {
				if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
				return b.updatedAt - a.updatedAt;
			});

			const total = rows.length;
			const page = rows.slice(offset, offset + limit);
			return {
				...(deps.readState ? { readCatalogId: deps.readState.getCatalogId() } : {}),
				conversations: page,
				total,
				hasMore: offset + page.length < total,
			};
		},
	);

	app.get<{ Params: { id: string }; Querystring: { limit?: string } }>(
		"/v1/console/conversations/:id/snapshot",
		async (request, reply) => {
			const conversation = deps.service.conversationFor(request.principal, request.params.id);
			request.auditConversationId = conversation.id;
			let limit = 100;
			if (request.query.limit !== undefined && request.query.limit.trim() !== "") {
				const parsed = Number(request.query.limit);
				if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
					return sendError(
						reply,
						badRequest("invalid_value", "`limit` must be an integer between 1 and 200.", "limit"),
					);
				}
				limit = parsed;
			}
			// Atomically capture cursor + items + live/queued projections in one synchronous turn.
			const cursor = deps.service.conversationStream.getCursor(conversation.id);
			const responses = deps.service.responsesOf(conversation.id);
			const page = paginate(conversationItems(responses), { limit, order: "desc" });
			const activeResponseIds = [...deps.service.conversationStream.activeResponseIds(conversation.id)];
			const queuedResponses = deps.service.queuedResponsesOf(conversation.id);
			return {
				conversationId: conversation.id,
				streamEpoch: cursor.streamEpoch,
				streamSeq: cursor.streamSeq,
				items: page.data,
				hasMore: page.has_more,
				oldestCursor: page.last_id,
				activeResponseIds,
				queuedResponses,
			};
		},
	);

	app.patch<{ Params: { id: string } }>("/v1/console/conversations/:id", async (request, reply) => {
		const conversation = deps.service.conversationFor(request.principal, request.params.id);
		request.auditConversationId = conversation.id;
		const body = isPlainObject(request.body) ? request.body : undefined;
		if (!body) {
			return sendError(reply, badRequest("invalid_json", "Expected a JSON object body."));
		}

		const nextMetadata: Record<string, string> = { ...(conversation.metadata ?? {}) };
		if (Object.hasOwn(body, "title")) {
			if (body.title === null || body.title === "") {
				delete nextMetadata.title;
			} else if (typeof body.title === "string") {
				nextMetadata.title = body.title.trim().slice(0, MAX_TITLE_CHARS);
				if (!nextMetadata.title) delete nextMetadata.title;
			} else {
				return sendError(reply, badRequest("invalid_value", "`title` must be a string or null.", "title"));
			}
		}
		if (Object.hasOwn(body, "pinned")) {
			if (typeof body.pinned !== "boolean") {
				return sendError(reply, badRequest("invalid_value", "`pinned` must be a boolean.", "pinned"));
			}
			if (body.pinned) nextMetadata.pinned = "true";
			else delete nextMetadata.pinned;
		}

		const prevMetadata = conversation.metadata ?? {};
		const unchanged =
			Object.keys(prevMetadata).length === Object.keys(nextMetadata).length &&
			Object.entries(nextMetadata).every(([k, v]) => prevMetadata[k] === v);
		if (unchanged) {
			return {
				id: conversation.id,
				title: prevMetadata.title ?? null,
				pinned: prevMetadata.pinned === "true",
				metadata: prevMetadata,
			};
		}

		const updated = await deps.service.store.updateConversationMetadata(
			conversation.id,
			Object.keys(nextMetadata).length > 0 ? nextMetadata : null,
		);
		deps.eventsHub?.publish({
			type: "conversation.updated",
			conversationId: conversation.id,
			desk: deps.consolePort?.resolveChannelDesk(channelIdOf(conversation.id))?.desk,
			owner: conversation.owner,
			reason: "metadata",
		});
		return {
			id: updated.id,
			title: updated.metadata?.title ?? null,
			pinned: updated.metadata?.pinned === "true",
			metadata: updated.metadata ?? {},
		};
	});

	app.post<{ Params: { id: string } }>("/v1/console/conversations/:id/read", async (request, reply) => {
		const conversation = deps.service.conversationFor(request.principal, request.params.id);
		request.auditConversationId = conversation.id;
		const body = isPlainObject(request.body) ? request.body : undefined;
		const action = body?.action;
		if (action !== "read" && action !== "unread") {
			return sendError(reply, badRequest("invalid_value", '`action` must be `"read"` or `"unread"`.', "action"));
		}
		let changed = false;
		if (action === "read") {
			const hasCursor = body?.catalogId !== undefined || body?.throughOrder !== undefined;
			const catalogId = typeof body?.catalogId === "string" ? body.catalogId : undefined;
			const throughOrder = typeof body?.throughOrder === "number" ? body.throughOrder : undefined;
			changed =
				(await deps.readState?.markRead(
					request.principal.name,
					conversation.id,
					hasCursor ? { catalogId, throughOrder } : undefined,
				)) ?? false;
		} else {
			changed = (await deps.readState?.markUnread(request.principal.name, conversation.id)) ?? false;
		}
		if (changed) {
			deps.eventsHub?.publish({
				type: "conversation.updated",
				conversationId: conversation.id,
				desk: deps.consolePort?.resolveChannelDesk(channelIdOf(conversation.id))?.desk,
				owner: conversation.owner,
				reason: "read_state",
			});
		}
		const unread = deps.readState
			? deps.readState.isUnread(request.principal.name, conversation.id)
			: action === "unread";
		return {
			id: conversation.id,
			unread,
			completionOrder: deps.readState?.completionOrderOf(conversation.id) ?? 0,
			...(deps.readState ? { catalogId: deps.readState.getCatalogId() } : {}),
		};
	});

	app.post<{ Params: { id: string } }>("/v1/console/conversations/:id/bind-desk", async (request, reply) => {
		const port = requireConsolePort(deps);
		const conversation = deps.service.conversationFor(request.principal, request.params.id);
		request.auditConversationId = conversation.id;
		const body = isPlainObject(request.body) ? request.body : undefined;
		const desk = typeof body?.desk === "string" ? body.desk.trim() : "";
		if (!desk) {
			return sendError(reply, badRequest("missing_required_parameter", "`desk` is required.", "desk"));
		}
		const normalizedDesk = normalizeDeskName(desk);
		if (!isDeskName(normalizedDesk)) {
			return sendError(reply, badRequest("invalid_desk_name", `Invalid desk name "${desk}".`, "desk"));
		}
		assertDeskAllowed(request.principal, normalizedDesk);

		const outcome = await port.bindChannelDesk(channelIdOf(conversation.id), normalizedDesk, request.principal.desks);
		switch (outcome.kind) {
			case "bound":
				deps.eventsHub?.publish({
					type: "conversation.updated",
					conversationId: conversation.id,
					desk: outcome.desk,
					owner: conversation.owner,
					reason: "bind_desk",
				});
				return { id: conversation.id, desk: outcome.desk, kind: outcome.kind };
			case "same":
				return { id: conversation.id, desk: outcome.desk, kind: outcome.kind };
			case "busy":
				return sendError(reply, conflict("conversation_busy", "Cannot switch desk while a turn is running."));
			case "forbidden":
				return sendError(reply, forbidden("desk_not_allowed", `This key may not access desk "${outcome.desk}".`));
			case "unknown":
				return sendError(reply, notFound(`Desk ${outcome.desk}`));
			case "unavailable":
				return sendError(reply, conflict("desk_unavailable", `Desk "${outcome.desk}" is unavailable on disk.`));
			case "invalid":
				return sendError(reply, badRequest("invalid_desk_name", `Invalid desk name "${outcome.desk}".`, "desk"));
		}
	});

	app.post<{ Params: { id: string } }>("/v1/console/conversations/:id/new-session", async (request) => {
		const port = requireConsolePort(deps);
		const conversation = deps.service.conversationFor(request.principal, request.params.id);
		request.auditConversationId = conversation.id;
		const result = await port.startNewSession(channelIdOf(conversation.id), request.principal.desks);
		deps.eventsHub?.publish({
			type: "conversation.updated",
			conversationId: conversation.id,
			desk: port.resolveChannelDesk(channelIdOf(conversation.id))?.desk,
			owner: conversation.owner,
			reason: "new_session",
		});
		return result;
	});

	app.post<{ Params: { id: string } }>("/v1/console/conversations/:id/compact", async (request, reply) => {
		const port = requireConsolePort(deps);
		const conversation = deps.service.conversationFor(request.principal, request.params.id);
		request.auditConversationId = conversation.id;
		const body = isPlainObject(request.body) ? request.body : undefined;
		const instructions = typeof body?.instructions === "string" ? body.instructions.trim() || undefined : undefined;
		try {
			return await port.compactSession(channelIdOf(conversation.id), instructions, request.principal.desks);
		} catch (error) {
			if (error instanceof Error) {
				if (error.message.includes("busy")) {
					return sendError(reply, conflict("conversation_busy", error.message));
				}
				if (/nothing to compact|already compacted|too small/i.test(error.message)) {
					return sendError(reply, conflict("nothing_to_compact", error.message));
				}
			}
			throw error;
		}
	});

	app.post<{ Params: { id: string } }>("/v1/console/conversations/:id/fork", async (request, reply) => {
		const port = requireConsolePort(deps);
		if (!port.forkChannelSession) {
			return sendError(reply, conflict("fork_unavailable", "当前运行时不支持对话分支。"));
		}
		const conversation = deps.service.conversationFor(request.principal, request.params.id);
		request.auditConversationId = conversation.id;
		const body = isPlainObject(request.body) ? request.body : undefined;
		const responseId = typeof body?.responseId === "string" ? body.responseId.trim() : "";
		if (!responseId) {
			return sendError(reply, badRequest("missing_required_parameter", "`responseId` is required.", "responseId"));
		}

		const responses = deps.service.responsesOf(conversation.id);
		const targetIndex = responses.findIndex((record) => record.id === responseId);
		if (targetIndex < 0) {
			return sendError(reply, notFound(`Response ${responseId}`));
		}
		const targetRecord = responses[targetIndex]!;
		if (!isTerminal(targetRecord.status) || !targetRecord.context_ref) {
			return sendError(reply, conflict("fork_unavailable", "该回复尚未完成或缺少可用的会话上下文，无法创建分支。"));
		}

		const sourceChannelId = channelIdOf(conversation.id);
		const allowedDesks = request.principal.local ? undefined : request.principal.desks;
		const desk =
			port.resolveChannelDesk(sourceChannelId)?.desk ??
			targetRecord.desk ??
			conversation.metadata?.desk ??
			allowedDesks?.[0] ??
			"default";
		assertDeskAllowed(request.principal, desk);

		const baseTitle = (
			conversation.metadata?.title?.trim() ||
			firstUserSnippet(responses.slice(0, targetIndex + 1)) ||
			"新对话"
		).replace(/\s*\(分支\)$/, "");
		const forkTitle = truncateSnippet(`${baseTitle} (分支)`, MAX_TITLE_CHARS);

		const newConv = await deps.service.store.createConversation(
			request.principal.name,
			{
				title: forkTitle,
				desk,
				forked_from_conversation_id: conversation.id,
				forked_from_response_id: targetRecord.id,
			},
			undefined,
			{ client: "console" },
		);
		const targetChannelId = channelIdOf(newConv.id);
		try {
			const branched = await port.forkChannelSession({
				targetChannelId,
				desk,
				contextRef: targetRecord.context_ref,
				allowedDesks,
			});
			const clonedRecords = await cloneResponsesForFork(responses.slice(0, targetIndex + 1), {
				targetConversationId: newConv.id,
				owner: newConv.owner,
				sourceSessionFile: targetRecord.context_ref.sessionFile,
				targetSessionFile: branched.sessionFile,
				entryIds: branched.entryIds,
				mediaStore: deps.mediaStore,
			});
			await deps.service.store.replaceConversationResponses(newConv.id, clonedRecords);
			const latestClonedId = clonedRecords.at(-1)?.id;
			if (latestClonedId) {
				await deps.readState?.markRead(request.principal.name, newConv.id);
			}
			deps.eventsHub?.publish({
				type: "conversation.updated",
				conversationId: newConv.id,
				desk,
				owner: newConv.owner,
				reason: "forked",
			});
			return {
				id: newConv.id,
				title: forkTitle,
				desk,
				responseCount: clonedRecords.length,
				latestResponseId: latestClonedId ?? null,
			};
		} catch (error) {
			await deps.service.deleteConversation(request.principal, newConv.id).catch(async () => {
				await deps.service.store.deleteConversation(newConv.id).catch(() => undefined);
			});
			await deps.mediaStore?.deleteConversationMedia(newConv.id).catch(() => undefined);
			throw error;
		}
	});

	app.post<{ Params: { id: string } }>("/v1/console/conversations/:id/rewind", async (request, reply) => {
		const port = requireConsolePort(deps);
		if (!port.rewindChannelSession) {
			return sendError(reply, conflict("rewind_unavailable", "当前运行时不支持对话回退。"));
		}
		const conversation = deps.service.conversationFor(request.principal, request.params.id);
		request.auditConversationId = conversation.id;
		const body = isPlainObject(request.body) ? request.body : undefined;
		const responseId = typeof body?.responseId === "string" ? body.responseId.trim() : "";
		if (!responseId) {
			return sendError(reply, badRequest("missing_required_parameter", "`responseId` is required.", "responseId"));
		}

		const channelId = channelIdOf(conversation.id);
		const responses = deps.service.responsesOf(conversation.id);
		const hasInFlight =
			port.getTurnPhase(channelId) !== "idle" ||
			deps.service.conversationStream.activeResponseIds(conversation.id).size > 0 ||
			responses.some((record) => !isTerminal(record.status));
		if (hasInFlight) {
			return sendError(reply, conflict("conversation_busy", "当前回合正在运行，请等待完成或停止后再回退。"));
		}

		const targetIndex = responses.findIndex((record) => record.id === responseId);
		if (targetIndex < 0) {
			return sendError(reply, notFound(`Response ${responseId}`));
		}
		const targetRecord = responses[targetIndex]!;
		const extracted = extractUserInputText(targetRecord);
		if (!extracted.hasUserMessage) {
			return sendError(reply, badRequest("invalid_value", "只能回退到用户发送的对话点。", "responseId"));
		}

		const keptRaw = responses.slice(0, targetIndex);
		let targetContextRef: ContextRef | undefined;
		for (let i = keptRaw.length - 1; i >= 0; i--) {
			const candidate = keptRaw[i]?.context_ref;
			if (!candidate) continue;
			// If the rewound turn itself started in a different session file (user ran `/new` in between),
			// rewinding to right before it should land on a clean empty session rather than resurrecting pre-`/new` history.
			if (targetRecord.context_ref && targetRecord.context_ref.sessionFile !== candidate.sessionFile) {
				targetContextRef = undefined;
			} else {
				targetContextRef = candidate;
			}
			break;
		}

		const allowedDesks = request.principal.local ? undefined : request.principal.desks;
		const rewound = await port.rewindChannelSession({
			channelId,
			targetContextRef,
			requireMatchingActiveFile: !targetRecord.context_ref,
			allowedDesks,
		});

		const nextKept = remapContextRefs(keptRaw, targetContextRef?.sessionFile, rewound.sessionFile, rewound.entryIds);
		const removed = await deps.service.store.replaceConversationResponses(conversation.id, nextKept);
		deps.service.forgetResponses(removed.map((record) => record.id));
		if (removed.length > 0 && deps.mediaStore) {
			const keptMediaIds = collectReferencedMediaIds(nextKept);
			await deps.mediaStore.pruneConversationMedia(conversation.id, keptMediaIds);
		}

		const latestKeptId = nextKept.at(-1)?.id;
		if (latestKeptId) {
			await deps.readState?.markRead(request.principal.name, conversation.id);
		} else {
			await deps.readState?.deleteConversation(conversation.id);
		}

		deps.eventsHub?.publish({
			type: "conversation.updated",
			conversationId: conversation.id,
			desk: port.resolveChannelDesk(channelId)?.desk,
			owner: conversation.owner,
			reason: "rewound",
		});

		return {
			id: conversation.id,
			sessionId: rewound.sessionId,
			keptResponseCount: nextKept.length,
			removedResponseCount: removed.length,
			restoredInputText: extracted.text,
		};
	});

	app.post<{ Params: { id: string } }>("/v1/console/conversations/:id/cancel", async (request, reply) => {
		const conversation = deps.service.conversationFor(request.principal, request.params.id);
		request.auditConversationId = conversation.id;
		const body = isPlainObject(request.body) ? request.body : undefined;
		const responseId = typeof body?.responseId === "string" ? body.responseId.trim() : "";

		const cancelledResponseIds: string[] = [];
		if (responseId) {
			const live = deps.service.getLive(responseId);
			if (live && !live.record.request_scoped && live.record.conversation_id === conversation.id) {
				if (!live.record.background && !live.detachable) {
					return sendError(
						reply,
						badRequest(
							"invalid_value",
							"Only background or console-detachable conversation responses can be cancelled via this route.",
						),
					);
				}
				if (!live.terminal) {
					await deps.service.cancel(live);
					cancelledResponseIds.push(live.id);
				}
			}
			// Never fall through to cancel the active turn when a targeted responseId already dequeued or settled.
			return { id: conversation.id, cancelledResponseIds };
		}

		const active = deps.service.activeCancelableResponsesOf(conversation.id);
		// Drop queued follow-ups before stopping the in-flight turn so nothing dequeues in between.
		const ordered = [
			...active.filter((live) => live.status === "queued"),
			...active.filter((live) => live.status !== "queued"),
		];
		for (const target of ordered) {
			if (!target.terminal) {
				await deps.service.cancel(target);
				cancelledResponseIds.push(target.id);
			}
		}
		return { id: conversation.id, cancelledResponseIds };
	});

	app.post<{ Params: { id: string } }>("/v1/console/conversations/:id/reload", async (request, reply) => {
		const port = requireConsolePort(deps);
		const conversation = deps.service.conversationFor(request.principal, request.params.id);
		request.auditConversationId = conversation.id;
		try {
			return await port.reloadSession(channelIdOf(conversation.id), request.principal.desks);
		} catch (error) {
			if (error instanceof Error && error.message.includes("busy")) {
				return sendError(reply, conflict("conversation_busy", error.message));
			}
			throw error;
		}
	});
}
