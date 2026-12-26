/**
 * Desk assets & daemon capability routes:
 * - Memory (`/v1/console/desks/:desk/memory*`)
 * - Journal (`/v1/console/desks/:desk/journal*`)
 * - Events & Inbound Triggers (`/v1/console/desks/:desk/events*`)
 * - Skills (`/v1/console/skills*`)
 * - MCP (`/v1/console/mcp`, zero-network status + reload)
 */
import type { FastifyInstance } from "fastify";
import { normalizeEventName } from "../../events/commands.js";
import { isValidMemoryName, MEMORY_TYPE_ORDER, type MemoryType } from "../../memory/store.js";
import { badRequest, notFound } from "../errors.js";
import { sendError } from "../http.js";
import { authorityOfRequest } from "./auth-cookie.js";
import {
	assertSettingsAccess,
	type ConsoleRouteDeps,
	requireAllowedDesk,
	requireReviewPort,
} from "./routes-context.js";

const VALID_MEMORY_TYPES = new Set<string>(MEMORY_TYPE_ORDER);
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function parseLimit(raw: string | undefined, fallback: number, min: number, max: number): number | undefined {
	if (raw === undefined || raw.trim() === "") return fallback;
	const n = Number(raw);
	if (!Number.isInteger(n) || n < min || n > max) return undefined;
	return n;
}

export function registerConsoleAssetRoutes(app: FastifyInstance, deps: ConsoleRouteDeps): void {
	app.get<{
		Params: { desk: string };
		Querystring: { type?: string; q?: string };
	}>("/v1/console/desks/:desk/memory", async (request, reply) => {
		const review = requireReviewPort(deps);
		const desk = requireAllowedDesk(request.principal, request.params.desk);

		let type: MemoryType | undefined;
		if (request.query.type?.trim()) {
			const candidate = request.query.type.trim().toLowerCase();
			if (!VALID_MEMORY_TYPES.has(candidate)) {
				return sendError(
					reply,
					badRequest("invalid_value", `\`type\` must be one of: ${MEMORY_TYPE_ORDER.join(", ")}.`, "type"),
				);
			}
			type = candidate as MemoryType;
		}
		const q = request.query.q?.trim() || undefined;
		return review.listMemory(desk, { type, q });
	});

	app.get<{ Params: { desk: string; name: string } }>(
		"/v1/console/desks/:desk/memory/:name",
		async (request, reply) => {
			const review = requireReviewPort(deps);
			const desk = requireAllowedDesk(request.principal, request.params.desk);
			const { name } = request.params;
			if (!isValidMemoryName(name)) {
				return sendError(reply, badRequest("invalid_value", "Invalid memory entry `name`.", "name"));
			}
			const detail = await review.getMemoryEntry(desk, name);
			if (!detail) return sendError(reply, notFound(`Memory entry ${name}`));
			return detail;
		},
	);

	app.delete<{ Params: { desk: string; name: string } }>(
		"/v1/console/desks/:desk/memory/:name",
		async (request, reply) => {
			const review = requireReviewPort(deps);
			const desk = requireAllowedDesk(request.principal, request.params.desk);
			const { name } = request.params;
			if (!isValidMemoryName(name)) {
				return sendError(reply, badRequest("invalid_value", "Invalid memory entry `name`.", "name"));
			}
			const outcome = await review.forgetMemoryEntry(desk, name, request.principal.name);
			if (outcome.kind === "not_found") return sendError(reply, notFound(`Memory entry ${name}`));
			deps.eventsHub?.publish({ type: "assets.updated", desk, kind: "memory" });
			return { deleted: true, desk, name };
		},
	);

	app.get<{ Params: { desk: string } }>("/v1/console/desks/:desk/journal", async (request) => {
		const review = requireReviewPort(deps);
		const desk = requireAllowedDesk(request.principal, request.params.desk);
		return review.listJournal(desk);
	});

	app.get<{ Params: { desk: string; date: string } }>(
		"/v1/console/desks/:desk/journal/:date",
		async (request, reply) => {
			const review = requireReviewPort(deps);
			const desk = requireAllowedDesk(request.principal, request.params.desk);
			const { date } = request.params;
			if (!DATE_PATTERN.test(date)) {
				return sendError(reply, badRequest("invalid_value", "`date` must be in YYYY-MM-DD format.", "date"));
			}
			const day = await review.getJournalDay(desk, date);
			if (!day) return sendError(reply, notFound(`Journal ${date}`));
			return day;
		},
	);

	app.get<{ Params: { desk: string } }>("/v1/console/desks/:desk/events", async (request) => {
		const review = requireReviewPort(deps);
		const desk = requireAllowedDesk(request.principal, request.params.desk);
		const origin = deps.listener === "tcp" ? authorityOfRequest(request, deps.tlsEnabled) : undefined;
		return review.listEvents(desk, origin);
	});

	app.get<{
		Params: { desk: string };
		Querystring: { name?: string; limit?: string };
	}>("/v1/console/desks/:desk/events/history", async (request, reply) => {
		const review = requireReviewPort(deps);
		const desk = requireAllowedDesk(request.principal, request.params.desk);

		let name: string | undefined;
		if (request.query.name?.trim()) {
			try {
				name = normalizeEventName(request.query.name.trim());
			} catch {
				return sendError(reply, badRequest("invalid_value", "Invalid event `name`.", "name"));
			}
		}
		const limit = parseLimit(request.query.limit, 100, 1, 500);
		if (limit === undefined) {
			return sendError(reply, badRequest("invalid_value", "`limit` must be an integer between 1 and 500.", "limit"));
		}
		return review.getEventHistory(desk, { name, limit });
	});

	app.delete<{ Params: { desk: string; name: string } }>(
		"/v1/console/desks/:desk/events/:name",
		async (request, reply) => {
			const review = requireReviewPort(deps);
			const desk = requireAllowedDesk(request.principal, request.params.desk);
			const { name } = request.params;
			let safeName: string;
			try {
				safeName = normalizeEventName(name);
			} catch {
				return sendError(reply, badRequest("invalid_value", "Invalid event `name`.", "name"));
			}
			const outcome = await review.deleteEvent(desk, safeName);
			if (outcome.kind === "not_found") return sendError(reply, notFound(`Event ${safeName}`));
			deps.eventsHub?.publish({ type: "assets.updated", desk, kind: "events" });
			return { deleted: true, desk, name: outcome.name };
		},
	);

	app.get("/v1/console/skills", async () => {
		const review = requireReviewPort(deps);
		return review.listSkills();
	});

	app.get<{ Params: { name: string } }>("/v1/console/skills/:name", async (request, reply) => {
		const review = requireReviewPort(deps);
		const name = request.params.name.trim();
		if (!name || name.includes("/") || name.includes("\\") || name.includes("..")) {
			return sendError(reply, badRequest("invalid_value", "Invalid skill `name`.", "name"));
		}
		const detail = await review.getSkillDetail(name);
		if (!detail) return sendError(reply, notFound(`Skill ${name}`));
		return detail;
	});

	app.get("/v1/console/mcp", async () => {
		const review = requireReviewPort(deps);
		return review.getMcpStatus();
	});

	app.post("/v1/console/mcp/reload", async (request) => {
		assertSettingsAccess(request.principal);
		const review = requireReviewPort(deps);
		const status = await review.reloadMcp();
		deps.eventsHub?.publish({ type: "assets.updated", kind: "mcp" });
		return status;
	});
}
