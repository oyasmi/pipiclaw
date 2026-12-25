/**
 * `/v1/console/desks/*` routes: list desks, create a desk, configure `cwd`, archive, and unarchive.
 */
import type { FastifyInstance } from "fastify";
import { isDeskName, normalizeDeskName } from "../../desk/paths.js";
import { isPlainObject } from "../../shared/type-guards.js";
import { badRequest, conflict, forbidden, notFound } from "../errors.js";
import { sendError } from "../http.js";
import { assertDeskAllowed, type ConsoleRouteDeps, requireConsolePort } from "./routes-context.js";

export function registerConsoleDeskRoutes(app: FastifyInstance, deps: ConsoleRouteDeps): void {
	app.get("/v1/console/desks", async (request) => {
		const port = requireConsolePort(deps);
		const desks = await port.listDesks(request.principal.desks);
		return { desks };
	});

	app.post("/v1/console/desks", async (request, reply) => {
		const port = requireConsolePort(deps);
		const body = isPlainObject(request.body) ? request.body : undefined;
		const name = typeof body?.name === "string" ? body.name.trim() : "";
		if (!name) {
			return sendError(reply, badRequest("missing_required_parameter", "`name` is required.", "name"));
		}
		const cwd = typeof body?.cwd === "string" && body.cwd.trim() ? body.cwd.trim() : undefined;
		if (body?.cwd !== undefined && body.cwd !== null && typeof body.cwd !== "string") {
			return sendError(reply, badRequest("invalid_value", "`cwd` must be a string or null.", "cwd"));
		}
		const normalizedName = normalizeDeskName(name);
		if (!isDeskName(normalizedName)) {
			return sendError(
				reply,
				badRequest(
					"invalid_desk_name",
					`Invalid desk name "${name}". Use lowercase letters, digits, and hyphens.`,
					"name",
				),
			);
		}
		assertDeskAllowed(request.principal, normalizedName);

		const outcome = await port.createDesk(normalizedName, cwd);
		switch (outcome.kind) {
			case "created": {
				const paths = port.resolveDeskPaths(outcome.record.name);
				deps.eventsHub?.publish({ type: "desk.updated", desk: outcome.record.name, reason: "created" });
				return reply.code(201).send({
					desk: outcome.record.name,
					deskDir: paths?.deskDir ?? "",
					cwd: outcome.record.cwd ?? paths?.deskDir ?? "",
				});
			}
			case "exists":
				return sendError(reply, conflict("desk_exists", `Desk "${outcome.name}" already exists.`));
			case "invalid":
				return sendError(
					reply,
					badRequest(
						"invalid_desk_name",
						`Invalid desk name "${outcome.name}". Use lowercase letters, digits, and hyphens.`,
						"name",
					),
				);
			case "invalid_cwd":
				return sendError(reply, badRequest("invalid_cwd", outcome.reason, "cwd"));
			case "unavailable":
				return sendError(reply, conflict("desk_unavailable", `Desk "${outcome.name}" is unavailable on disk.`));
		}
	});

	app.patch<{ Params: { desk: string } }>("/v1/console/desks/:desk/cwd", async (request, reply) => {
		const port = requireConsolePort(deps);
		const desk = normalizeDeskName(request.params.desk);
		if (!isDeskName(desk)) {
			return sendError(
				reply,
				badRequest("invalid_desk_name", `Invalid desk name "${request.params.desk}".`, "desk"),
			);
		}
		assertDeskAllowed(request.principal, desk);

		const body = isPlainObject(request.body) ? request.body : undefined;
		if (!body || !Object.hasOwn(body, "cwd")) {
			return sendError(reply, badRequest("missing_required_parameter", "`cwd` is required.", "cwd"));
		}
		if (body.cwd !== null && typeof body.cwd !== "string") {
			return sendError(reply, badRequest("invalid_value", "`cwd` must be an absolute path string or null.", "cwd"));
		}
		const targetCwd = body.cwd === null || body.cwd.trim() === "" ? null : body.cwd.trim();

		const outcome = await port.setDeskCwd(desk, targetCwd);
		switch (outcome.kind) {
			case "ok":
				deps.eventsHub?.publish({ type: "desk.updated", desk: outcome.desk, reason: "cwd" });
				return { desk: outcome.desk, cwd: outcome.cwd, isDefault: outcome.isDefault };
			case "busy":
				return sendError(reply, conflict("desk_busy", outcome.reason));
			case "unavailable":
				return sendError(reply, notFound(`Desk ${desk}`));
			case "invalid_cwd":
				return sendError(reply, badRequest("invalid_cwd", outcome.reason, "cwd"));
		}
	});

	app.post<{ Params: { desk: string } }>("/v1/console/desks/:desk/archive", async (request, reply) => {
		const port = requireConsolePort(deps);
		const desk = normalizeDeskName(request.params.desk);
		if (!isDeskName(desk)) {
			return sendError(
				reply,
				badRequest("invalid_desk_name", `Invalid desk name "${request.params.desk}".`, "desk"),
			);
		}
		assertDeskAllowed(request.principal, desk);

		const outcome = await port.archiveDesk(desk);
		switch (outcome.kind) {
			case "archived":
			case "already_archived":
				deps.eventsHub?.publish({ type: "desk.updated", desk: outcome.desk, reason: "archived" });
				return { desk: outcome.desk, archived: true, kind: outcome.kind };
			case "default":
				return sendError(reply, conflict("default_desk_protected", "The default desk cannot be archived."));
			case "busy":
				return sendError(reply, conflict("desk_busy", outcome.reason));
			case "open_tasks":
				return sendError(
					reply,
					conflict("desk_has_open_tasks", `Desk "${outcome.desk}" still has ${outcome.count} active task(s).`),
				);
			case "bound_channels":
				return sendError(
					reply,
					conflict(
						"desk_has_bound_channels",
						`Desk "${outcome.desk}" still has bound channel(s): ${outcome.channels.join(", ")}.`,
					),
				);
			case "current_channel":
				return sendError(reply, conflict("desk_in_use", `Desk "${outcome.desk}" is bound to the current channel.`));
			case "unknown":
			case "unavailable":
				return sendError(reply, notFound(`Desk ${desk}`));
			case "invalid":
				return sendError(reply, badRequest("invalid_desk_name", `Invalid desk name "${outcome.desk}".`));
			case "forbidden":
				return sendError(reply, forbidden("desk_not_allowed", `This key may not archive desk "${outcome.desk}".`));
		}
	});

	app.post<{ Params: { desk: string } }>("/v1/console/desks/:desk/unarchive", async (request, reply) => {
		const port = requireConsolePort(deps);
		const desk = normalizeDeskName(request.params.desk);
		if (!isDeskName(desk)) {
			return sendError(
				reply,
				badRequest("invalid_desk_name", `Invalid desk name "${request.params.desk}".`, "desk"),
			);
		}
		assertDeskAllowed(request.principal, desk);

		const outcome = await port.unarchiveDesk(desk);
		switch (outcome.kind) {
			case "unarchived":
			case "not_archived":
				deps.eventsHub?.publish({ type: "desk.updated", desk: outcome.desk, reason: "unarchived" });
				return { desk: outcome.desk, archived: false, kind: outcome.kind };
			case "unknown":
			case "unavailable":
				return sendError(reply, notFound(`Desk ${desk}`));
			case "invalid":
				return sendError(reply, badRequest("invalid_desk_name", `Invalid desk name "${outcome.desk}".`));
			case "forbidden":
				return sendError(
					reply,
					forbidden("desk_not_allowed", `This key may not unarchive desk "${outcome.desk}".`),
				);
		}
	});
}
