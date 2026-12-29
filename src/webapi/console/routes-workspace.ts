/**
 * Read-only Desk workspace routes for Web Console:
 * - `GET /v1/console/desks/:desk/tree`
 * - `GET /v1/console/desks/:desk/file-suggestions`
 * - `GET /v1/console/desks/:desk/git/status`
 * - `GET /v1/console/desks/:desk/git/diff`
 */
import type { FastifyInstance } from "fastify";
import { badRequest, forbidden, notFound, WebApiError } from "../errors.js";
import { sendError } from "../http.js";
import { computeDeskGitDiff, computeDeskGitStatus } from "./desk-diff.js";
import { listDeskDirectory, suggestDeskFiles } from "./desk-files.js";
import { type ConsoleRouteDeps, requireAllowedDesk, requireConsolePort } from "./routes-context.js";
import type { ConsoleDeskGitDiffScope } from "./workbench-types.js";

function parseDiffScope(raw: string | undefined): ConsoleDeskGitDiffScope {
	if (!raw || raw === "all") return "all";
	if (raw === "staged" || raw === "unstaged") return raw;
	throw badRequest("invalid_scope", "Invalid git diff scope; expected `all`, `staged`, or `unstaged`.");
}

export function registerConsoleWorkspaceRoutes(app: FastifyInstance, deps: ConsoleRouteDeps): void {
	app.get<{
		Params: { desk: string };
		Querystring: { scope?: string; dir?: string };
	}>("/v1/console/desks/:desk/tree", async (request, reply) => {
		const port = requireConsolePort(deps);
		const desk = requireAllowedDesk(request.principal, request.params.desk);
		const deskPaths = port.resolveDeskPaths(desk);
		if (!deskPaths) return sendError(reply, notFound(`Desk ${desk}`));

		const res = await listDeskDirectory({
			desk,
			deskPaths,
			scope: request.query.scope ?? "cwd",
			relativePath: request.query.dir,
			securityConfig: port.getSecurityConfig(),
		});
		switch (res.kind) {
			case "ok":
				return reply.code(200).send(res.result);
			case "bad_request":
				return sendError(reply, badRequest("invalid_path", res.message));
			case "forbidden":
				return sendError(reply, forbidden("path_blocked", res.message));
			case "not_found":
				return sendError(reply, new WebApiError(404, "invalid_request_error", "not_found", res.message));
		}
	});

	app.get<{
		Params: { desk: string };
		Querystring: { scope?: string; q?: string };
	}>("/v1/console/desks/:desk/file-suggestions", async (request, reply) => {
		const port = requireConsolePort(deps);
		const desk = requireAllowedDesk(request.principal, request.params.desk);
		const deskPaths = port.resolveDeskPaths(desk);
		if (!deskPaths) return sendError(reply, notFound(`Desk ${desk}`));

		const rawMode = request.query.scope;
		if (rawMode !== undefined && rawMode !== "tracked" && rawMode !== "all") {
			return sendError(reply, badRequest("invalid_scope", "Invalid suggestion scope; expected `tracked` or `all`."));
		}
		const result = await suggestDeskFiles({
			desk,
			deskPaths,
			mode: rawMode ?? "tracked",
			query: request.query.q ?? "",
			securityConfig: port.getSecurityConfig(),
		});
		return reply.code(200).send(result);
	});

	app.get<{ Params: { desk: string } }>("/v1/console/desks/:desk/git/status", async (request, reply) => {
		const port = requireConsolePort(deps);
		const desk = requireAllowedDesk(request.principal, request.params.desk);
		const deskPaths = port.resolveDeskPaths(desk);
		if (!deskPaths) return sendError(reply, notFound(`Desk ${desk}`));

		const result = await computeDeskGitStatus({
			desk,
			deskPaths,
			securityConfig: port.getSecurityConfig(),
		});
		return reply.code(200).send(result);
	});

	app.get<{
		Params: { desk: string };
		Querystring: { scope?: string; file?: string; context?: string };
	}>("/v1/console/desks/:desk/git/diff", async (request, reply) => {
		const port = requireConsolePort(deps);
		const desk = requireAllowedDesk(request.principal, request.params.desk);
		const deskPaths = port.resolveDeskPaths(desk);
		if (!deskPaths) return sendError(reply, notFound(`Desk ${desk}`));

		const scope = parseDiffScope(request.query.scope);
		const contextNum = request.query.context !== undefined ? Number.parseInt(request.query.context, 10) : undefined;
		if (contextNum !== undefined && Number.isNaN(contextNum)) {
			return sendError(reply, badRequest("invalid_context", "Invalid `context` value."));
		}
		try {
			const result = await computeDeskGitDiff({
				desk,
				deskPaths,
				scope,
				file: request.query.file,
				context: contextNum,
				securityConfig: port.getSecurityConfig(),
			});
			return reply.code(200).send(result);
		} catch (err) {
			return sendError(reply, badRequest("invalid_diff_request", (err as Error).message));
		}
	});
}
