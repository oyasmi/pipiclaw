/**
 * `/v1/console/models`, `/v1/console/conversations/:id/{runtime,context}`, and `/v1/console/usage`.
 */
import type { FastifyInstance } from "fastify";
import { isPlainObject } from "../../shared/type-guards.js";
import { badRequest, notFound } from "../errors.js";
import { sendError } from "../http.js";
import { channelIdOf } from "../ids.js";
import {
	assertDeskAllowed,
	assertSettingsAccess,
	type ConsoleRouteDeps,
	requireAllowedDesk,
	requireConsolePort,
} from "./routes-context.js";

export function registerConsoleRuntimeRoutes(app: FastifyInstance, deps: ConsoleRouteDeps): void {
	app.get("/v1/console/models", async () => {
		const port = requireConsolePort(deps);
		return port.listAvailableModels();
	});

	app.get<{ Params: { id: string } }>("/v1/console/conversations/:id/runtime", async (request) => {
		const port = requireConsolePort(deps);
		const conversation = deps.service.conversationFor(request.principal, request.params.id);
		request.auditConversationId = conversation.id;
		const snapshot = await port.getConversationRuntime(channelIdOf(conversation.id), request.principal.desks);
		return {
			...snapshot,
			queuedResponses: deps.service.queuedResponsesOf(conversation.id),
		};
	});

	app.post<{ Params: { id: string } }>("/v1/console/conversations/:id/runtime", async (request, reply) => {
		const port = requireConsolePort(deps);
		const conversation = deps.service.conversationFor(request.principal, request.params.id);
		request.auditConversationId = conversation.id;

		const body = isPlainObject(request.body) ? request.body : undefined;
		if (!body) {
			return sendError(reply, badRequest("invalid_json", "Expected a JSON object body."));
		}
		const model = typeof body.model === "string" ? body.model.trim() || undefined : undefined;
		const thinking = typeof body.thinking === "string" ? body.thinking.trim() || undefined : undefined;
		const setDefault = body.setDefault === true;
		if (setDefault) assertSettingsAccess(request.principal);
		if (body.model !== undefined && typeof body.model !== "string") {
			return sendError(reply, badRequest("invalid_value", "`model` must be a string.", "model"));
		}
		if (body.thinking !== undefined && typeof body.thinking !== "string") {
			return sendError(reply, badRequest("invalid_value", "`thinking` must be a string.", "thinking"));
		}
		if (body.setDefault !== undefined && typeof body.setDefault !== "boolean") {
			return sendError(reply, badRequest("invalid_value", "`setDefault` must be a boolean.", "setDefault"));
		}
		if (!model && !thinking && !setDefault) {
			return sendError(
				reply,
				badRequest("missing_required_parameter", "Provide `model`, `thinking`, or `setDefault`."),
			);
		}

		const updated = await port.updateConversationRuntime(
			channelIdOf(conversation.id),
			{ model, thinking, setDefault },
			request.principal.desks,
		);
		deps.eventsHub?.publish({
			type: "conversation.updated",
			conversationId: conversation.id,
			desk: updated.desk,
			owner: conversation.owner,
			reason: "runtime",
		});
		return updated;
	});

	app.get<{ Params: { id: string } }>("/v1/console/conversations/:id/context", async (request) => {
		const port = requireConsolePort(deps);
		const conversation = deps.service.conversationFor(request.principal, request.params.id);
		request.auditConversationId = conversation.id;
		return port.getConversationContext(channelIdOf(conversation.id), request.principal.desks);
	});

	app.get<{ Querystring: { desk?: string; conversationId?: string; mode?: string } }>(
		"/v1/console/usage",
		async (request, reply) => {
			const port = requireConsolePort(deps);
			const rawMode = (request.query.mode ?? "default").trim().toLowerCase();
			const mode = rawMode === "7d" || rawMode === "month" ? rawMode : rawMode === "default" ? "default" : undefined;
			if (!mode) {
				return sendError(reply, badRequest("invalid_value", '`mode` must be "default", "7d", or "month".', "mode"));
			}
			let desk = request.query.desk?.trim()
				? requireAllowedDesk(request.principal, request.query.desk.trim())
				: undefined;
			if (desk && !port.resolveDeskPaths(desk)) {
				return sendError(reply, notFound(`Desk ${desk}`));
			}
			let channelId: string | undefined;
			if (request.query.conversationId?.trim()) {
				const conversation = deps.service.conversationFor(request.principal, request.query.conversationId.trim());
				channelId = channelIdOf(conversation.id);
				desk ??= port.resolveChannelDesk(channelId)?.desk;
			}
			const effectiveDesk = desk ?? request.principal.desks?.[0] ?? "default";
			assertDeskAllowed(request.principal, effectiveDesk);
			const includeGlobal = request.principal.local || !request.principal.desks;
			return port.getUsage({ desk: effectiveDesk, channelId, mode, includeGlobal });
		},
	);
}
