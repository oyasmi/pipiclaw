/**
 * `/v1/conversations`: create, retrieve, update metadata, list items. A
 * conversation is a channel; its items are what its responses said and were asked, not the model's
 * context. Deleting and editing items are not offered (404).
 */
import type { FastifyInstance } from "fastify";
import { eventsForStoredResponse } from "../conversation-stream.js";
import { badRequest, notFound } from "../errors.js";
import { type RouteContext, sendError } from "../http.js";
import { conversationItems, defaultPage, paginate, UnknownCursorError } from "../items.js";
import { MAX_PAGE_LIMIT } from "../limits.js";
import { validateMetadataParam } from "../request-policy.js";
import type { ResponseRecord } from "../response-record.js";
import type { LoggedEvent } from "../response-state.js";
import type { ConversationRecord } from "../store.js";
import { createSseWriter, openEventStream } from "../stream.js";

const SSE_KEEPALIVE_MS = 25_000;

function replayAfterCursor(
	records: readonly ResponseRecord[],
	after: string,
	activeIds: ReadonlySet<string>,
): LoggedEvent[] | undefined {
	const index = records.findIndex(
		(record) =>
			record.id === after ||
			record.output.some((item) => "id" in item && item.id === after) ||
			record.input_items.some((item) => "id" in item && item.id === after),
	);
	if (index < 0) return undefined;
	const events: LoggedEvent[] = [];
	for (const record of records.slice(index + 1)) {
		if (activeIds.has(record.id)) continue;
		events.push(...eventsForStoredResponse(record));
	}
	return events;
}

function toApiConversation(conversation: ConversationRecord) {
	return {
		id: conversation.id,
		object: "conversation" as const,
		created_at: conversation.created_at,
		metadata: conversation.metadata ?? {},
	};
}

const ITEMS_QUERY = {
	type: "object",
	additionalProperties: false,
	properties: {
		after: { type: "string" },
		limit: { type: "integer", minimum: 1, maximum: MAX_PAGE_LIMIT },
		order: { type: "string", enum: ["asc", "desc"] },
		include: { type: "array", maxItems: 0 },
	},
} as const;

const EVENTS_QUERY = {
	type: "object",
	additionalProperties: false,
	properties: {
		after: { type: "string" },
	},
} as const;

export function registerConversationRoutes(app: FastifyInstance, { service, auditHijacked }: RouteContext): void {
	app.post("/v1/conversations", async (request, reply) => {
		const body = (request.body ?? {}) as Record<string, unknown>;
		for (const key of Object.keys(body)) {
			if (key !== "metadata" && key !== "items") {
				return sendError(reply, badRequest("unknown_parameter", `Unknown parameter \`${key}\`.`, key));
			}
		}
		if (Array.isArray(body.items) ? body.items.length > 0 : body.items !== undefined && body.items !== null) {
			return sendError(
				reply,
				badRequest("unsupported_parameter", "Seeding a conversation with `items` is not supported.", "items"),
			);
		}
		const conversation = await service.store.createConversation(
			request.principal.name,
			validateMetadataParam(body.metadata),
			undefined,
			request.authMethod === "cookie" ? { client: "console" } : undefined,
		);
		request.auditConversationId = conversation.id;
		service.notifyConversationChanged(conversation.id, "created");
		return toApiConversation(conversation);
	});

	app.get<{ Params: { id: string } }>("/v1/conversations/:id", async (request, reply) => {
		try {
			const conversation = service.conversationFor(request.principal, request.params.id);
			request.auditConversationId = conversation.id;
			return toApiConversation(conversation);
		} catch (error) {
			return sendError(reply, error as never);
		}
	});

	app.post<{ Params: { id: string } }>("/v1/conversations/:id", async (request, reply) => {
		const conversation = service.conversationFor(request.principal, request.params.id);
		const body = (request.body ?? {}) as Record<string, unknown>;
		for (const key of Object.keys(body)) {
			if (key !== "metadata")
				return sendError(reply, badRequest("unknown_parameter", `Unknown parameter \`${key}\`.`, key));
		}
		if (body.metadata === undefined) {
			return sendError(reply, badRequest("missing_required_parameter", "`metadata` is required.", "metadata"));
		}
		request.auditConversationId = conversation.id;
		const updated = await service.store.updateConversationMetadata(
			conversation.id,
			validateMetadataParam(body.metadata),
		);
		service.notifyConversationChanged(conversation.id, "metadata");
		return toApiConversation(updated);
	});

	app.delete<{ Params: { id: string } }>("/v1/conversations/:id", async (request) => {
		await service.deleteConversation(request.principal, request.params.id);
		request.auditConversationId = request.params.id;
		return { id: request.params.id, object: "conversation.deleted" as const, deleted: true };
	});

	app.get<{ Params: { id: string }; Querystring: { after?: string; limit?: number; order?: "asc" | "desc" } }>(
		"/v1/conversations/:id/items",
		{ schema: { querystring: ITEMS_QUERY } },
		async (request, reply) => {
			const conversation = service.conversationFor(request.principal, request.params.id);
			request.auditConversationId = conversation.id;
			try {
				return paginate(conversationItems(service.responsesOf(conversation.id)), defaultPage(request.query));
			} catch (error) {
				if (error instanceof UnknownCursorError) {
					return sendError(reply, notFound(`Item ${error.message}`));
				}
				throw error;
			}
		},
	);

	app.get<{ Params: { id: string }; Querystring: { after?: string } }>(
		"/v1/conversations/:id/events",
		{ schema: { querystring: EVENTS_QUERY } },
		async (request, reply) => {
			const conversation = service.conversationFor(request.principal, request.params.id);
			request.auditConversationId = conversation.id;
			const activeIds = service.conversationStream.activeResponseIds(conversation.id);
			let replay: LoggedEvent[] = [];
			if (request.query.after !== undefined) {
				const found = replayAfterCursor(service.responsesOf(conversation.id), request.query.after, activeIds);
				if (!found) {
					return sendError(reply, notFound(`Cursor ${request.query.after}`));
				}
				replay = found;
			}

			const raw = reply.raw;
			let closed = false;
			let keepalive: ReturnType<typeof setInterval> | undefined;
			let unsubscribe: (() => void) | undefined;
			const cleanup = (): void => {
				if (closed) return;
				closed = true;
				if (keepalive) clearInterval(keepalive);
				keepalive = undefined;
				unsubscribe?.();
				unsubscribe = undefined;
				if (!raw.destroyed && !raw.writableEnded) raw.end();
			};
			const writer = createSseWriter(raw, cleanup);

			// Register subscription before hijacking so subscriber-limit errors still return clean 429 JSON.
			const buffered: LoggedEvent[] = [];
			let streamingLive = false;
			unsubscribe = service.conversationStream.subscribe(conversation.id, {
				onEvent: (event) => {
					if (!streamingLive) {
						buffered.push(event);
						return;
					}
					writer.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
				},
				onClose: () => cleanup(),
			});

			reply.hijack();
			openEventStream(raw);
			auditHijacked(request, 200);
			writer.attach();
			for (const event of replay) {
				writer.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
			}
			streamingLive = true;
			for (const event of buffered.splice(0)) {
				writer.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
			}
			keepalive = setInterval(() => {
				writer.write(": keepalive\n\n");
			}, SSE_KEEPALIVE_MS);
			keepalive.unref?.();
		},
	);
}
