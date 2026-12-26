/**
 * Inbound event trigger HTTP route (`POST /v1/triggers/:desk/:name`).
 *
 * Mounted inside an isolated Fastify scoped plugin so its raw-Buffer body parser and 256 KiB
 * payload limit never alter existing OpenAI Responses routes (`/v1/responses`, `/v1/conversations`).
 *
 * Authentication matrix:
 * - Local Unix socket (`listener === "socket"`): always trusted as `LOCAL_PRINCIPAL` and exempt
 *   from HMAC signature verification so local scripts, Git hooks, and debugging work cleanly.
 * - TCP (`listener === "tcp"`):
 *   - `auth: "webapi"` -> Bearer key check + `allowedDesks` verification.
 *   - `auth: "hmac-sha256"` -> constant-time HMAC-SHA256 over raw body bytes using
 *     `process.env[secretEnv]` (fail-closed when the env var is unset).
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { isDeskName, normalizeDeskName } from "../../desk/paths.js";
import type { TriggerIngressPort } from "../../events/types.js";
import * as log from "../../log.js";
import type { SecurityLogEvent } from "../../security/types.js";
import { authenticate, LOCAL_PRINCIPAL } from "../auth.js";
import type { WebApiKey } from "../config.js";
import { badRequest, forbidden, notFound, serverError, WebApiError } from "../errors.js";
import { type Listener, sendError } from "../http.js";

const TRIGGER_MAX_BODY_BYTES = 256 * 1024;
const TRIGGER_NAME_PATTERN = /^[A-Za-z0-9._-]+$/;
const HEX_64_PATTERN = /^[0-9a-f]{64}$/i;

export interface TriggerRouteDeps {
	listener: Listener;
	triggerIngress?: TriggerIngressPort;
	resolveKeys: () => readonly WebApiKey[];
	audit: (event: SecurityLogEvent) => void;
	env?: NodeJS.ProcessEnv;
}

function parseHmacHexDigest(headerValue: string | undefined): Buffer | undefined {
	if (!headerValue) return undefined;
	const trimmed = headerValue.trim();
	const rawHex = /^sha256=/i.test(trimmed) ? trimmed.slice("sha256=".length).trim() : trimmed;
	if (!HEX_64_PATTERN.test(rawHex)) return undefined;
	return Buffer.from(rawHex, "hex");
}

function verifyHmacSha256(secret: string, rawBody: Buffer, headerValue: string | undefined): boolean {
	const provided = parseHmacHexDigest(headerValue);
	if (!provided) return false;
	const expected = createHmac("sha256", secret).update(rawBody).digest();
	return provided.length === expected.length && timingSafeEqual(provided, expected);
}

function normalizeHeaders(raw: FastifyRequest["headers"]): Record<string, string | undefined> {
	const out: Record<string, string | undefined> = {};
	for (const [key, value] of Object.entries(raw)) {
		const lower = key.toLowerCase();
		if (typeof value === "string") out[lower] = value;
		else if (Array.isArray(value)) out[lower] = value.join(", ");
	}
	return out;
}

function triggerUnauthorized(): WebApiError {
	return new WebApiError(401, "invalid_request_error", "invalid_api_key", "Missing or invalid trigger credentials.");
}

export function registerTriggerRoutes(app: FastifyInstance, deps: TriggerRouteDeps): void {
	const env = deps.env ?? process.env;
	const refuseAuth = (
		request: FastifyRequest,
		reply: FastifyReply,
		reason: "missing_key" | "invalid_key",
		error: WebApiError,
	) => {
		deps.audit({
			type: "webapi-auth",
			tool: "webapi",
			listener: deps.listener,
			reason,
			remote: deps.listener === "socket" ? "socket" : request.ip,
			method: request.method,
			path: request.url.split("?")[0] ?? "",
		});
		return sendError(reply, error);
	};

	const authenticateTcpWebApiTrigger = (request: FastifyRequest, reply: FastifyReply, desk: string): boolean => {
		const authHeader = request.headers.authorization;
		const principal = authenticate(authHeader, deps.resolveKeys());
		if (!principal) {
			void refuseAuth(request, reply, authHeader ? "invalid_key" : "missing_key", triggerUnauthorized());
			return false;
		}
		if (principal.desks && !principal.desks.includes(desk)) {
			void sendError(reply, forbidden("desk_not_allowed", `This API key is not allowed to trigger desk "${desk}".`));
			return false;
		}
		request.principal = principal;
		return true;
	};

	void app.register(async (scoped) => {
		// Override Fastify's built-in exact "application/json" parser within this scoped plugin only
		// so exact raw wire bytes are preserved for HMAC-SHA256 verification without touching the
		// main Fastify instance's JSON parser for Responses API routes.
		const rawBufferParser = (
			_req: FastifyRequest,
			body: string | Buffer,
			done: (err: Error | null, body?: Buffer) => void,
		) => {
			done(null, Buffer.isBuffer(body) ? body : Buffer.from(body ?? ""));
		};
		scoped.addContentTypeParser("application/json", { parseAs: "buffer" }, rawBufferParser);
		scoped.addContentTypeParser(/^application\/.+\+json\b/i, { parseAs: "buffer" }, rawBufferParser);
		scoped.addContentTypeParser("text/plain", { parseAs: "buffer" }, rawBufferParser);

		scoped.post<{ Params: { desk: string; name: string } }>(
			"/v1/triggers/:desk/:name",
			{ bodyLimit: TRIGGER_MAX_BODY_BYTES },
			async (request, reply) => {
				const desk = normalizeDeskName(request.params.desk);
				const { name } = request.params;
				if (!isDeskName(desk)) {
					return sendError(
						reply,
						badRequest("invalid_desk_name", `Invalid desk name "${request.params.desk}".`, "desk"),
					);
				}
				if (!TRIGGER_NAME_PATTERN.test(name)) {
					return sendError(reply, badRequest("invalid_value", "Invalid trigger name.", "name"));
				}
				if (!deps.triggerIngress) {
					if (deps.listener === "tcp" && !authenticateTcpWebApiTrigger(request, reply, desk)) {
						return;
					}
					return sendError(reply, notFound("Trigger"));
				}

				const meta = await deps.triggerIngress.lookupAuth(desk, name);
				if (!meta) {
					// Avoid exposing which trigger names exist to unauthenticated remote callers.
					if (deps.listener === "tcp" && !authenticateTcpWebApiTrigger(request, reply, desk)) {
						return;
					}
					return sendError(reply, notFound("Trigger"));
				}

				const rawBody = Buffer.isBuffer(request.body)
					? request.body
					: request.body === undefined || request.body === null
						? Buffer.alloc(0)
						: Buffer.from(typeof request.body === "string" ? request.body : JSON.stringify(request.body));
				const headers = normalizeHeaders(request.headers);

				if (deps.listener === "socket") {
					// Local Unix socket is trusted as the host user and bypasses HMAC signature checks.
					request.principal = LOCAL_PRINCIPAL;
				} else if (meta.auth === "webapi") {
					if (!authenticateTcpWebApiTrigger(request, reply, desk)) return;
				} else {
					const secret = meta.secretEnv ? env[meta.secretEnv]?.trim() : undefined;
					if (!secret) {
						log.logWarn("webapi.trigger.secret_missing", "Trigger HMAC secret environment variable is unset", {
							fields: { desk, trigger: name, secretEnv: meta.secretEnv },
						});
						return refuseAuth(request, reply, "invalid_key", triggerUnauthorized());
					}
					const sigHeader = headers[meta.signatureHeader];
					if (!verifyHmacSha256(secret, rawBody, sigHeader)) {
						return refuseAuth(request, reply, sigHeader ? "invalid_key" : "missing_key", triggerUnauthorized());
					}
					request.principal = { name: `trigger:${meta.name}`, desks: [desk], local: false };
				}

				const contentType = headers["content-type"] ?? "application/json";
				const result = await deps.triggerIngress.handleTrigger({
					desk,
					name,
					rawBody,
					contentType,
					headers,
					listener: deps.listener,
					principalName: request.principal.name,
				});

				switch (result.status) {
					case "not_found":
						return sendError(reply, notFound("Trigger"));
					case "duplicate":
						return reply.code(200).send({ status: "duplicate", delivery_id: result.deliveryId });
					case "cooldown":
						return reply.code(200).header("Retry-After", String(result.retryAfterSec)).send({
							status: "cooldown",
							delivery_id: result.deliveryId,
							retry_after_seconds: result.retryAfterSec,
						});
					case "filtered":
						return reply.code(202).send({
							status: "filtered",
							delivery_id: result.deliveryId,
							reason: result.reason,
						});
					case "skipped":
						return reply.code(202).send({
							status: "skipped",
							delivery_id: result.deliveryId,
							reason: result.reason,
						});
					case "accepted":
						return reply.code(202).send({
							status: "accepted",
							delivery_id: result.deliveryId,
							outcome: result.outcome,
							...(result.taskId ? { task_id: result.taskId } : {}),
						});
					case "error":
						return sendError(reply, serverError(result.reason));
				}
			},
		);
	});
}
