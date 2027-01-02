/**
 * Additional Web Console routes kept separate from `routes-conversations.ts` and `routes-assets.ts`
 * so each route module stays well below the file-size ceiling:
 * - `POST /v1/console/conversations` (explicit Web Console conversation creation with `client: "console"`)
 * - `POST /v1/console/conversations/:id/command` (busy-safe immediate built-in report commands)
 * - `GET /v1/console/desks/:desk/search` (SQLite FTS5 desk history + archived task search)
 * - `GET /v1/console/desks/:desk/evolutions` (`evolve` living assets browser)
 * - `GET /v1/console/subagents` (role & external CLI availability catalog)
 */
import type { FastifyInstance } from "fastify";
import { type BuiltInCommand, parseBuiltInCommand } from "../../commands/catalog.js";
import { isPlainObject } from "../../shared/type-guards.js";
import { badRequest, notFound, unavailable } from "../errors.js";
import { sendError } from "../http.js";
import { channelIdOf } from "../ids.js";
import { validateMetadataParam } from "../request-policy.js";
import { canAccess } from "../service.js";
import { listDeskEvolutions } from "./evolutions.js";
import { type ConsoleRouteDeps, requireAllowedDesk, requireConsolePort, requireReviewPort } from "./routes-context.js";

const IMMEDIATE_REPORT_COMMANDS = new Set([
	"help",
	"status",
	"usage",
	"context",
	"tasks",
	"events",
	"subagents",
	"skills",
	"mcp",
]);

function isImmediateConsoleCommand(command: BuiltInCommand): boolean {
	if (IMMEDIATE_REPORT_COMMANDS.has(command.name)) return true;
	if (command.name === "desk") {
		const args = command.args.trim().toLowerCase();
		return args === "" || args === "list" || args === "cwd";
	}
	return false;
}

export function registerConsoleSearchAndExtraRoutes(app: FastifyInstance, deps: ConsoleRouteDeps): void {
	app.post("/v1/console/conversations", async (request, reply) => {
		const body = request.body === undefined || request.body === null ? {} : request.body;
		if (!isPlainObject(body)) {
			return sendError(reply, badRequest("invalid_json", "Expected a JSON object body."));
		}
		for (const key of Object.keys(body)) {
			if (key !== "metadata") {
				return sendError(reply, badRequest("unknown_parameter", `Unknown parameter \`${key}\`.`, key));
			}
		}
		const conversation = await deps.service.store.createConversation(
			request.principal.name,
			validateMetadataParam(body.metadata),
			undefined,
			{ client: "console" },
		);
		request.auditConversationId = conversation.id;
		deps.service.notifyConversationChanged(conversation.id, "created");
		return {
			id: conversation.id,
			object: "conversation" as const,
			created_at: conversation.created_at,
			metadata: conversation.metadata ?? {},
		};
	});

	app.post<{ Params: { id: string } }>("/v1/console/conversations/:id/command", async (request, reply) => {
		const conversation = deps.service.conversationFor(request.principal, request.params.id);
		request.auditConversationId = conversation.id;
		const body = isPlainObject(request.body) ? request.body : undefined;
		if (!body || typeof body.text !== "string") {
			return sendError(reply, badRequest("missing_required_parameter", "`text` must be a string.", "text"));
		}
		const text = body.text.trim();
		if (!text) {
			return sendError(reply, badRequest("invalid_value", "`text` must not be empty.", "text"));
		}
		const parsed = parseBuiltInCommand(text);
		if (!parsed || !isImmediateConsoleCommand(parsed)) {
			return { handled: false };
		}
		const port = requireConsolePort(deps);
		if (!port.executeImmediateCommand) {
			return { handled: false };
		}
		return port.executeImmediateCommand(channelIdOf(conversation.id), parsed.rawText, request.principal.desks);
	});

	app.get<{
		Params: { desk: string };
		Querystring: { q?: string; limit?: string };
	}>("/v1/console/desks/:desk/search", async (request, reply) => {
		const desk = requireAllowedDesk(request.principal, request.params.desk);
		const query = request.query.q?.trim() ?? "";
		let limit = 20;
		if (request.query.limit !== undefined && request.query.limit.trim() !== "") {
			const parsed = Number(request.query.limit);
			if (!Number.isInteger(parsed) || parsed < 1 || parsed > 50) {
				return sendError(
					reply,
					badRequest("invalid_value", "`limit` must be an integer between 1 and 50.", "limit"),
				);
			}
			limit = parsed;
		}
		if (!query) {
			return { desk, query: "", hits: [] };
		}
		const review = requireReviewPort(deps);
		if (!review.searchDesk) {
			return sendError(reply, unavailable("Desk search is unavailable."));
		}
		const result = await review.searchDesk(desk, { query, limit });
		const hits = result.hits.map((hit) => {
			if (!hit.conversationId) return hit;
			const conv = deps.service.store.getConversation(hit.conversationId);
			if (!conv || !canAccess(request.principal, conv.owner)) {
				const { conversationId: _omitted, ...rest } = hit;
				return rest;
			}
			return hit;
		});
		return { desk: result.desk, query: result.query, hits };
	});

	app.get<{ Params: { desk: string } }>("/v1/console/desks/:desk/evolutions", async (request, reply) => {
		const port = requireConsolePort(deps);
		const desk = requireAllowedDesk(request.principal, request.params.desk);
		const deskPaths = port.resolveDeskPaths(desk);
		if (!deskPaths) return sendError(reply, notFound(`Desk ${desk}`));
		return listDeskEvolutions({
			desk,
			deskPaths,
			securityConfig: port.getSecurityConfig(),
		});
	});

	app.get("/v1/console/subagents", async (_request, reply) => {
		const review = requireReviewPort(deps);
		if (!review.listSubAgentRoles) {
			return sendError(reply, unavailable("Sub-agent role catalog is unavailable."));
		}
		return review.listSubAgentRoles();
	});
}
