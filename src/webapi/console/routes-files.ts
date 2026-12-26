/**
 * `/v1/console/media/:mediaId`, `/v1/console/desks/:desk/raw/:scope/*`, and `/v1/console/events`.
 */
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import { badRequest, forbidden, notFound, unavailable, WebApiError } from "../errors.js";
import { sendError } from "../http.js";
import { canAccess } from "../service.js";
import { createSseWriter, openEventStream } from "../stream.js";
import { resolveDeskRawFile } from "./files.js";
import { buildMediaResponseHeaders } from "./media-store.js";
import { type ConsoleRouteDeps, requireAllowedDesk, requireConsolePort } from "./routes-context.js";

const CONSOLE_SSE_KEEPALIVE_MS = 25_000;

export function registerConsoleFileAndEventRoutes(app: FastifyInstance, deps: ConsoleRouteDeps): void {
	app.get<{ Params: { mediaId: string }; Querystring: { download?: string } }>(
		"/v1/console/media/:mediaId",
		async (request, reply) => {
			if (!deps.mediaStore) {
				return sendError(reply, notFound("Media attachment"));
			}
			const meta = deps.mediaStore.getMeta(request.params.mediaId);
			if (!meta || !canAccess(request.principal, meta.owner)) {
				return sendError(reply, notFound("Media attachment"));
			}
			const filePath = deps.mediaStore.resolveFilePath(meta);
			const info = await stat(filePath).catch(() => undefined);
			if (!info?.isFile()) {
				return sendError(reply, notFound("Media attachment"));
			}
			const download = request.query.download === "1" || request.query.download === "true";
			const headers = buildMediaResponseHeaders(meta, download);
			for (const [key, value] of Object.entries(headers)) reply.header(key, value);
			reply.header("content-length", String(info.size));
			return reply.code(200).send(createReadStream(filePath));
		},
	);

	app.get<{ Params: { desk: string; scope: string; "*": string }; Querystring: { download?: string } }>(
		"/v1/console/desks/:desk/raw/:scope/*",
		async (request, reply) => {
			const port = requireConsolePort(deps);
			const { scope } = request.params;
			const desk = requireAllowedDesk(request.principal, request.params.desk);

			const deskPaths = port.resolveDeskPaths(desk);
			if (!deskPaths) {
				return sendError(reply, notFound(`Desk ${desk}`));
			}
			const download = request.query.download === "1" || request.query.download === "true";
			const resolved = await resolveDeskRawFile({
				deskPaths,
				scope,
				wildcardPath: request.params["*"] ?? "",
				download,
				securityConfig: port.getSecurityConfig(),
				audit: deps.audit,
			});

			switch (resolved.kind) {
				case "ok":
					for (const [key, value] of Object.entries(resolved.headers)) reply.header(key, value);
					return reply.code(200).send(createReadStream(resolved.resolvedPath));
				case "bad_request":
					return sendError(reply, badRequest("invalid_path", resolved.message));
				case "forbidden":
					return sendError(reply, forbidden("path_blocked", resolved.message));
				case "not_found":
					return sendError(reply, new WebApiError(404, "invalid_request_error", "not_found", resolved.message));
				case "too_large":
					return sendError(
						reply,
						new WebApiError(413, "invalid_request_error", "file_too_large", resolved.message),
					);
			}
		},
	);

	app.get("/v1/console/events", async (request, reply) => {
		if (!deps.eventsHub) {
			return sendError(reply, unavailable("Console event stream is unavailable."));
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

		unsubscribe = deps.eventsHub.subscribe({
			principal: request.principal,
			onEvent: (event) => {
				writer.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
			},
			onClose: () => cleanup(),
		});

		reply.hijack();
		openEventStream(raw);
		deps.auditHijacked(request, 200);
		writer.attach();
		writer.write(`event: ready\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`);
		keepalive = setInterval(() => {
			writer.write(": keepalive\n\n");
		}, CONSOLE_SSE_KEEPALIVE_MS);
		keepalive.unref?.();
	});
}
