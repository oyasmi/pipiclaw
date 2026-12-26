/**
 * `/v1/console/conversations/*` routes: list threads with unread/live phase, pure-UI rename/pin,
 * read-state updates, desk rebinding, `/new`, `/compact`, and `/reload`.
 */
import type { FastifyInstance } from "fastify";
import { isDeskName, normalizeDeskName } from "../../desk/paths.js";
import { isPlainObject } from "../../shared/type-guards.js";
import { badRequest, conflict, forbidden, notFound } from "../errors.js";
import { sendError } from "../http.js";
import { channelIdOf } from "../ids.js";
import { outputTextOf, type ResponseRecord } from "../response-record.js";
import { canAccess } from "../service.js";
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
		.replace(/```[^\n]*\n?/g, " ")
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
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

export function registerConsoleConversationRoutes(app: FastifyInstance, deps: ConsoleRouteDeps): void {
	app.get<{ Querystring: { desk?: string; q?: string; limit?: string } }>(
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
				const unread = deps.readState
					? deps.readState.isUnread(
							request.principal.name,
							conversation.id,
							latest ? { id: latest.id, createdAt: latest.completed_at ?? latest.created_at } : undefined,
						)
					: false;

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

			return { conversations: rows.slice(0, limit) };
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
			const through =
				typeof body?.throughResponseId === "string" && body.throughResponseId.trim()
					? body.throughResponseId.trim()
					: deps.service.store.latestResponseId(conversation.id);
			changed = (await deps.readState?.markRead(request.principal.name, conversation.id, through)) ?? false;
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
		return { id: conversation.id, unread: action === "unread" };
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
