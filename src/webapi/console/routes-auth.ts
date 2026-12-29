/**
 * `/v1/console/auth/*` and `/v1/console/commands` routes.
 *
 * Login exchanges an existing Web API bearer key (`pk_…`) for an authority-scoped `HttpOnly`
 * HMAC-signed session cookie. Logout clears the cookie. Session probe reports current identity
 * and channel capabilities without issuing a 401.
 */
import type { FastifyInstance } from "fastify";
import { BUILT_IN_COMMANDS, SESSION_COMMANDS } from "../../commands/catalog.js";
import { isPlainObject } from "../../shared/type-guards.js";
import { authenticate, LOCAL_PRINCIPAL, type Principal } from "../auth.js";
import { badRequest, forbidden, tooManyRequests, unauthorized, unavailable } from "../errors.js";
import { isDirectLoopbackRequest, sendError } from "../http.js";
import {
	authenticateSessionCookie,
	authorityOfRequest,
	buildSetCookieHeader,
	hasSessionCookie,
	isSameOriginCookieRequest,
	LoginRateLimiter,
	mintSessionCookieToken,
	SESSION_TTL_SECONDS,
} from "./auth-cookie.js";
import type { ConsoleRouteDeps } from "./routes-context.js";

export function registerConsoleAuthRoutes(app: FastifyInstance, deps: ConsoleRouteDeps): void {
	const loginLimiter = new LoginRateLimiter();

	app.post("/v1/console/auth/login", async (request, reply) => {
		reply.header("cache-control", "no-store");
		if (deps.listener === "socket") {
			return {
				authenticated: true,
				principal: { name: LOCAL_PRINCIPAL.name, desks: null, local: true },
				expiresAt: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS,
			};
		}
		if (!deps.sessionSecret) {
			return sendError(reply, unavailable("Web Console cookie authentication is disabled on this server."));
		}

		const rate = loginLimiter.check(request.ip);
		if (!rate.allowed) {
			return sendError(
				reply,
				tooManyRequests("Too many login attempts from this address. Wait before retrying.", rate.retryAfterSec),
			);
		}

		const body = isPlainObject(request.body) ? request.body : undefined;
		const rawKey = typeof body?.key === "string" ? body.key.trim() : "";
		if (!rawKey) {
			return sendError(reply, badRequest("missing_required_parameter", "`key` is required.", "key"));
		}

		const keys = deps.resolveKeys();
		const principal = authenticate(`Bearer ${rawKey}`, keys);
		if (!principal) {
			deps.audit({
				type: "webapi-auth",
				tool: "webapi",
				listener: deps.listener,
				reason: "invalid_key",
				remote: request.ip,
				method: request.method,
				path: "/v1/console/auth/login",
			});
			return sendError(reply, unauthorized());
		}

		const matchedKey = keys.find((candidate) => candidate.name === principal.name);
		if (!matchedKey) {
			return sendError(reply, unauthorized());
		}

		const authority = authorityOfRequest(request, deps.tlsEnabled);
		const { token, expiresAt } = mintSessionCookieToken(deps.sessionSecret, { key: matchedKey, authority });
		reply.header(
			"set-cookie",
			buildSetCookieHeader({
				authority,
				value: token,
				tlsEnabled: deps.tlsEnabled,
				maxAgeSec: SESSION_TTL_SECONDS,
			}),
		);
		request.principal = principal;
		return {
			authenticated: true,
			principal: {
				name: principal.name,
				desks: principal.desks ?? null,
				local: principal.local,
			},
			expiresAt,
		};
	});

	app.post("/v1/console/auth/logout", async (request, reply) => {
		reply.header("cache-control", "no-store");
		if (deps.listener === "tcp") {
			if (!isSameOriginCookieRequest(request, deps.tlsEnabled)) {
				deps.audit({
					type: "webapi-auth",
					tool: "webapi",
					listener: deps.listener,
					reason: "host",
					remote: request.ip,
					method: request.method,
					path: "/v1/console/auth/logout",
				});
				return sendError(reply, forbidden("csrf_origin_mismatch", "Cross-origin cookie request rejected."));
			}
			const authority = authorityOfRequest(request, deps.tlsEnabled);
			reply.header(
				"set-cookie",
				buildSetCookieHeader({
					authority,
					value: "",
					tlsEnabled: deps.tlsEnabled,
					maxAgeSec: 0,
				}),
			);
		}
		return { authenticated: false };
	});

	app.get("/v1/console/auth/session", async (request, reply) => {
		reply.header("cache-control", "no-store");
		const capabilities = deps.consolePort?.getCapabilities() ?? {
			dingtalkEnabled: false,
			webEnabled: deps.webEnabled,
			version: "0.0.0",
		};
		let principal: Principal | undefined;
		if (deps.listener === "socket") {
			principal = LOCAL_PRINCIPAL;
		} else {
			const keys = deps.resolveKeys();
			const authority = authorityOfRequest(request, deps.tlsEnabled);
			const checkInvalidAuth = () => {
				const rate = loginLimiter.check(request.ip);
				if (!rate.allowed) {
					return tooManyRequests(
						"Too many invalid authentication attempts from this address. Wait before retrying.",
						rate.retryAfterSec,
					);
				}
				deps.audit({
					type: "webapi-auth",
					tool: "webapi",
					listener: deps.listener,
					reason: "invalid_key",
					remote: request.ip,
					method: request.method,
					path: "/v1/console/auth/session",
				});
				return undefined;
			};
			if (request.headers.authorization !== undefined) {
				principal = authenticate(request.headers.authorization, keys);
				if (!principal) {
					const limited = checkInvalidAuth();
					if (limited) return sendError(reply, limited);
				}
			} else if (deps.sessionSecret && hasSessionCookie(request.headers.cookie, authority)) {
				principal = authenticateSessionCookie(request.headers.cookie, {
					secret: deps.sessionSecret,
					authority,
					keys,
				});
				if (!principal) {
					const limited = checkInvalidAuth();
					if (limited) return sendError(reply, limited);
				}
			} else if (isDirectLoopbackRequest(request, deps.tlsEnabled, deps.tcpPort)) {
				principal = LOCAL_PRINCIPAL;
			}
		}
		if (!principal) {
			return {
				authenticated: false,
				version: capabilities.version,
				capabilities: {
					dingtalkEnabled: capabilities.dingtalkEnabled,
					webEnabled: capabilities.webEnabled,
				},
			};
		}
		request.principal = principal;
		return {
			authenticated: true,
			principal: {
				name: principal.name,
				desks: principal.desks ?? null,
				local: principal.local,
			},
			version: capabilities.version,
			capabilities: {
				dingtalkEnabled: capabilities.dingtalkEnabled,
				webEnabled: capabilities.webEnabled,
			},
		};
	});

	app.get("/v1/console/commands", async () => {
		return {
			builtIn: BUILT_IN_COMMANDS,
			session: SESSION_COMMANDS,
		};
	});
}
