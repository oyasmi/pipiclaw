/**
 * The Web API's HTTP servers: Fastify, on the local socket and — when configured —
 * on TCP. Two instances share one route set (so a request knows which listener it came in on, which
 * decides whether a key and a Host check apply); everything that guards the door lives in the
 * `onRequest` hook, which runs before the body is read (INV-6).
 */
import { chmod, mkdir, readFile, rm } from "node:fs/promises";
import { dirname } from "node:path";
import rateLimit from "@fastify/rate-limit";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyError, type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type { TriggerIngressPort } from "../events/types.js";
import * as log from "../log.js";
import type { SecurityLogEvent } from "../security/types.js";
import { fileStamp } from "../shared/format.js";
import { errorMessage } from "../shared/text-utils.js";
import { authenticate, LOCAL_PRINCIPAL, type Principal, principalDesksOf } from "./auth.js";
import type { WebApiConfig, WebApiKey } from "./config.js";
import {
	authenticateSessionCookie,
	authorityOfRequest,
	hasSessionCookie,
	isSameOriginCookieRequest,
} from "./console/auth-cookie.js";
import type { ConsoleEventsHub } from "./console/events-hub.js";
import type { WebApiMediaStore } from "./console/media-store.js";
import type { WebConsolePort } from "./console/port.js";
import type { PrivateInputStore } from "./console/private-input-store.js";
import type { ConversationReadStateStore } from "./console/read-state.js";
import type { WebConsoleReviewPort } from "./console/review-port.js";
import { registerConsoleAssetRoutes } from "./console/routes-assets.js";
import { registerConsoleAuthRoutes } from "./console/routes-auth.js";
import type { ConsoleRouteDeps } from "./console/routes-context.js";
import { registerConsoleConversationRoutes } from "./console/routes-conversations.js";
import { registerConsoleDeskRoutes } from "./console/routes-desks.js";
import { registerConsoleFileAndEventRoutes } from "./console/routes-files.js";
import { registerConsolePrivateInputRoutes } from "./console/routes-private-input.js";
import { registerConsoleRunsAndJobsRoutes } from "./console/routes-runs-jobs.js";
import { registerConsoleRuntimeRoutes } from "./console/routes-runtime.js";
import { registerConsoleSearchAndExtraRoutes } from "./console/routes-search.js";
import { registerSettingsRoutes } from "./console/routes-settings.js";
import { registerConsoleTaskRoutes } from "./console/routes-tasks.js";
import { registerConsoleWorkspaceRoutes } from "./console/routes-workspace.js";
import { isStaticWebPath, registerStaticWebRoutes } from "./console/static-web.js";
import {
	badRequest,
	errorBody,
	forbidden,
	notFound,
	serverError,
	tooManyRequests,
	unauthorized,
	WebApiError,
} from "./errors.js";
import { isDirectLoopbackRequest, type Listener, type RouteContext, sendError } from "./http.js";
import { loadWebApiKeysFile } from "./keys-store.js";
import {
	KEEP_ALIVE_TIMEOUT_MS,
	MAX_BODY_BYTES,
	MAX_CONNECTIONS,
	MAX_WS_CONNECTION_MS,
	RATE_LIMIT_PER_MINUTE,
	REQUEST_TIMEOUT_MS,
	WS_HEARTBEAT_INTERVAL_MS,
} from "./limits.js";
import { registerConversationRoutes } from "./routes/conversations.js";
import { registerModelRoutes } from "./routes/models.js";
import { registerResponseRoutes } from "./routes/responses.js";
import { registerTriggerRoutes } from "./routes/triggers.js";
import { registerWebSocketRoute } from "./routes/websocket.js";
import type { WebApiService } from "./service.js";

export interface ServerDeps {
	config: WebApiConfig;
	service: WebApiService;
	/** Optional inbound trigger port for `POST /v1/triggers/:desk/:name`. */
	triggerIngress?: TriggerIngressPort;
	/** Optional env override for trigger HMAC verification (tests). */
	triggerEnv?: NodeJS.ProcessEnv;
	/** Optional Web Console static bundle + cookie auth settings (enabled only when `channels.web.enabled`). */
	web?: { enabled: boolean; staticDir?: string };
	/** Persistent 32-byte HMAC secret for signing browser session cookies (TCP listener when web enabled). */
	sessionSecret?: Buffer;
	/** Optional persistent media attachment store (`send_media`). */
	mediaStore?: WebApiMediaStore;
	/** Optional persistent conversation read-state store for unread indicators. */
	readState?: ConversationReadStateStore;
	/** Optional persistent non-secret metadata store for `request_private_input`. */
	privateInputStore?: PrivateInputStore;
	/** Optional global console SSE hub. */
	eventsHub?: ConsoleEventsHub;
	/** Optional runtime console port (`WebConsolePort`). */
	consolePort?: WebConsolePort;
	/** Optional runtime review port (`WebConsoleReviewPort`); defaults to `consolePort?.review`. */
	reviewPort?: WebConsoleReviewPort;
	/** Where the local socket is created; its directory is made private. */
	socketPath: string;
	/** When present, bearer keys are reloaded whenever `state/webapi/keys.json` changes. */
	keysPath?: string;
	audit: (event: SecurityLogEvent) => void;
	maxWebSocketMs?: number;
	wsHeartbeatIntervalMs?: number;
	rateLimitPerMinute?: number;
}

function createKeyResolver(initialKeys: readonly WebApiKey[], keysPath?: string): () => readonly WebApiKey[] {
	if (!keysPath) return () => initialKeys;
	let currentKeys = initialKeys;
	let lastStamp = fileStamp(keysPath);
	return () => {
		const stamp = fileStamp(keysPath);
		if (stamp === lastStamp) return currentKeys;
		lastStamp = stamp;
		if (!stamp) {
			currentKeys = [];
			return currentKeys;
		}
		const loaded = loadWebApiKeysFile(keysPath);
		if (loaded.issues.length > 0) {
			log.logWarn("webapi.keys.reload_failed", "Web API keys reload failed; keeping previous keys", {
				reason: loaded.issues.join("; "),
			});
			return currentKeys;
		}
		currentKeys = loaded.keys;
		return currentKeys;
	};
}

function isPublicApiCorsPath(pathname: string): boolean {
	return (
		pathname === "/v1/models" ||
		pathname.startsWith("/v1/models/") ||
		pathname === "/v1/conversations" ||
		pathname.startsWith("/v1/conversations/") ||
		pathname === "/v1/responses" ||
		pathname.startsWith("/v1/responses/")
	);
}

/** Hosts a loopback TCP listener answers to: a rebinding page cannot make a browser send these. */
function allowedHosts(config: WebApiConfig): Set<string> {
	const tcp = config.tcp;
	if (!tcp?.loopback) return new Set();
	const bracketedHost = tcp.host.includes(":") ? `[${tcp.host}]` : tcp.host;
	const hosts = new Set([
		`127.0.0.1:${tcp.port}`,
		`localhost:${tcp.port}`,
		`[::1]:${tcp.port}`,
		`${bracketedHost}:${tcp.port}`,
	]);
	if (tcp.port === 80 || tcp.port === 443) {
		hosts.add("127.0.0.1");
		hosts.add("localhost");
		hosts.add("[::1]");
		hosts.add(bracketedHost);
	}
	return hosts;
}

function paramOf(error: FastifyError): string | null {
	const first = error.validation?.[0];
	if (!first) return null;
	const extra = (first.params as { additionalProperty?: string } | undefined)?.additionalProperty;
	const path = first.instancePath.replace(/^\//, "").replace(/\//g, ".");
	return extra ? (path ? `${path}.${extra}` : extra) : path || null;
}

/** Whatever Fastify or a route throws, in the API's own error format. */
function toWebApiError(error: unknown): WebApiError {
	if (error instanceof WebApiError) return error;
	const failure = error as FastifyError;
	if (failure.validation) {
		const param = paramOf(failure);
		return badRequest(
			failure.validation[0]?.keyword === "additionalProperties" ? "unknown_parameter" : "invalid_value",
			param ? `Invalid \`${param}\`.` : "The request is not valid.",
			param ?? undefined,
		);
	}
	switch (failure.code) {
		case "FST_ERR_CTP_BODY_TOO_LARGE":
			return new WebApiError(413, "invalid_request_error", "request_too_large", "The request body is too large.");
		case "FST_ERR_CTP_INVALID_MEDIA_TYPE":
			return new WebApiError(
				415,
				"invalid_request_error",
				"unsupported_media_type",
				"Send the body as application/json.",
			);
		case "FST_ERR_CTP_EMPTY_JSON_BODY":
			return badRequest("invalid_json", "The request body is empty; send a JSON object.");
		case "FST_ERR_CTP_INVALID_CONTENT_LENGTH":
		case "FST_ERR_CTP_INVALID_JSON_BODY":
			return badRequest("invalid_json", "The request body is not valid JSON.");
	}
	if (error instanceof SyntaxError || failure.statusCode === 400) {
		return badRequest("invalid_json", "The request body is not valid JSON.");
	}
	log.logWarn("webapi.request.failed", "Request failed", { reason: errorMessage(error) });
	return serverError();
}

async function buildApp(
	listener: Listener,
	deps: ServerDeps,
	https: { cert: Buffer; key: Buffer } | undefined,
	resolveKeys: () => readonly WebApiKey[],
): Promise<FastifyInstance> {
	const app = Fastify({
		logger: false,
		...(https ? { https } : {}),
		bodyLimit: MAX_BODY_BYTES,
		requestTimeout: REQUEST_TIMEOUT_MS,
		connectionTimeout: 0,
		keepAliveTimeout: KEEP_ALIVE_TIMEOUT_MS,
		onProtoPoisoning: "error",
		onConstructorPoisoning: "error",
		trustProxy: false,
		routerOptions: {
			onBadUrl(_path, _req, res) {
				res.statusCode = 400;
				res.setHeader("content-type", "application/json; charset=utf-8");
				res.setHeader("x-content-type-options", "nosniff");
				res.setHeader("referrer-policy", "no-referrer");
				res.setHeader("cache-control", "no-store");
				res.end(
					JSON.stringify(
						errorBody(badRequest("invalid_url", "The request URL contains invalid percent-encoding.")),
					),
				);
			},
		},
		ajv: { customOptions: { removeAdditional: false, coerceTypes: "array", useDefaults: true, allErrors: false } },
	});
	app.server.maxConnections = MAX_CONNECTIONS;
	// JSON only: Fastify would otherwise also accept text/plain bodies.
	app.removeContentTypeParser("text/plain");
	app.decorateRequest("principal", undefined as unknown as Principal);

	const webEnabled = Boolean(deps.web?.enabled);
	const tcpPort = listener === "tcp" ? deps.config.tcp?.port : undefined;

	app.addHook("onRequest", async (request, reply) => {
		if (request.headers.origin === undefined) return;
		const reqPath = request.url.split("?")[0] ?? "";
		// Restrict wildcard CORS strictly to public OpenAI API routes; console, triggers, and static shell stay same-origin.
		if (!isPublicApiCorsPath(reqPath)) return;
		// Write to raw so hijacked SSE responses retain these headers too. Register before
		// rate limiting and authentication so browsers can read their error responses.
		reply.raw.setHeader("access-control-allow-origin", "*");
		reply.raw.setHeader("access-control-expose-headers", "Retry-After");
	});

	app.addHook("onSend", async (request, reply, payload) => {
		const reqPath = request.url.split("?")[0] ?? "";
		if (!reply.hasHeader("x-content-type-options")) {
			reply.header("x-content-type-options", "nosniff");
		}
		if (!reply.hasHeader("referrer-policy")) {
			reply.header("referrer-policy", "no-referrer");
		}
		if ((reqPath === "/v1" || reqPath.startsWith("/v1/")) && !reply.hasHeader("cache-control")) {
			reply.header("cache-control", "no-store");
		}
		return payload;
	});

	if (listener === "tcp") {
		// Counted per key, after the key check and before the body is read. Not per address: behind a
		// reverse proxy every caller has the proxy's address, so one busy key would lock out the rest.
		// A request without a valid key is refused before it gets here; flooding is the proxy's to limit.
		await app.register(rateLimit, {
			max: deps.rateLimitPerMinute ?? RATE_LIMIT_PER_MINUTE,
			timeWindow: "1 minute",
			hook: "preParsing",
			allowList: (request) => {
				if (request.authMethod === "loopback") return true;
				const reqPath = request.url.split("?")[0] ?? "";
				if (webEnabled && isStaticWebPath(request.method, reqPath)) return true;
				if (reqPath === "/v1/console/auth/session" || reqPath === "/v1/console/auth/login") return true;
				return false;
			},
			keyGenerator: (request) => request.principal?.name ?? `ip:${request.ip}`,
			errorResponseBuilder: (_request, context) =>
				tooManyRequests("Too many requests with this key.", Math.ceil(context.ttl / 1000)),
		});
	}

	const hosts = allowedHosts(deps.config);
	const remoteOf = (request: FastifyRequest): string => (listener === "socket" ? "socket" : request.ip);
	const refuse = (
		request: FastifyRequest,
		reply: FastifyReply,
		reason: "missing_key" | "invalid_key" | "host",
		error: WebApiError,
	) => {
		deps.audit({
			type: "webapi-auth",
			tool: "webapi",
			listener,
			reason,
			remote: remoteOf(request),
			method: request.method,
			path: request.url.split("?")[0] ?? "",
		});
		return sendError(reply, error);
	};

	const tlsEnabled = Boolean(https);
	const consoleAuthPublicPaths = new Set([
		"/v1/console/auth/login",
		"/v1/console/auth/logout",
		"/v1/console/auth/session",
	]);

	app.addHook("onRequest", async (request, reply) => {
		if (listener === "tcp" && hosts.size > 0 && !hosts.has(String(request.headers.host ?? "").toLowerCase())) {
			return refuse(
				request,
				reply,
				"host",
				forbidden("host_not_allowed", "The Host header is not one this server answers to."),
			);
		}
		if (
			request.method === "OPTIONS" &&
			request.headers.origin !== undefined &&
			request.headers["access-control-request-method"] !== undefined
		) {
			const optPath = request.url.split("?")[0] ?? "";
			if (optPath.startsWith("/v1/console/")) {
				return refuse(
					request,
					reply,
					"host",
					forbidden("csrf_origin_mismatch", "Cross-origin preflight is not allowed on console routes."),
				);
			}
			if (isPublicApiCorsPath(optPath)) {
				// Preflight carries no bearer key; only the subsequent API request is authenticated.
				reply.header("access-control-allow-methods", "GET, POST, PATCH, DELETE, OPTIONS");
				reply.header("vary", "Access-Control-Request-Headers");
				const headers = request.headers["access-control-request-headers"];
				if (headers) reply.header("access-control-allow-headers", headers);
				return reply.code(204).send();
			}
		}
		if (listener === "socket") {
			request.principal = LOCAL_PRINCIPAL;
			request.authMethod = "socket";
			return;
		}
		// Inbound trigger routes perform route-level auth (either Bearer + allowedDesks or raw-body
		// HMAC-SHA256) inside their scoped plugin after capturing the raw body bytes.
		const requestPath = request.url.split("?")[0] ?? "";
		if (request.method === "POST" && requestPath.startsWith("/v1/triggers/")) {
			return;
		}
		if (webEnabled && isStaticWebPath(request.method, requestPath)) {
			return;
		}
		if (consoleAuthPublicPaths.has(requestPath)) {
			return;
		}
		const keys = resolveKeys();
		const header = request.headers.authorization;
		if (header !== undefined) {
			const bearerPrincipal = authenticate(header, keys);
			if (bearerPrincipal) {
				request.principal = bearerPrincipal;
				request.authMethod = "bearer";
				return;
			}
			// Never fall back to cookie or loopback when an explicit Authorization header is invalid.
			return refuse(request, reply, "invalid_key", unauthorized());
		}
		if (webEnabled && deps.sessionSecret) {
			const authority = authorityOfRequest(request, tlsEnabled);
			if (hasSessionCookie(request.headers.cookie, authority)) {
				const cookiePrincipal = authenticateSessionCookie(request.headers.cookie, {
					secret: deps.sessionSecret,
					authority,
					keys,
				});
				if (!cookiePrincipal) {
					// Preserve instant revocation when an explicit session cookie is expired or removed.
					return refuse(request, reply, "invalid_key", unauthorized());
				}
				const isMutation = request.method !== "GET" && request.method !== "HEAD" && request.method !== "OPTIONS";
				const isWsUpgrade = String(request.headers.upgrade ?? "").toLowerCase() === "websocket";
				if ((isMutation || isWsUpgrade) && !isSameOriginCookieRequest(request, tlsEnabled)) {
					return refuse(
						request,
						reply,
						"host",
						forbidden("csrf_origin_mismatch", "Cross-origin cookie request rejected."),
					);
				}
				request.principal = cookiePrincipal;
				request.authMethod = "cookie";
				return;
			}
		}
		// Genuine direct loopback access (`127.0.0.1` / `localhost` / `[::1]`, no proxy headers,
		// same-origin or non-browser) is trusted as the local host user without requiring a key.
		if (isDirectLoopbackRequest(request, tlsEnabled, tcpPort)) {
			request.principal = LOCAL_PRINCIPAL;
			request.authMethod = "loopback";
			return;
		}
		return refuse(request, reply, "missing_key", unauthorized());
	});

	const audit = (request: FastifyRequest, status: number): void =>
		deps.audit({
			type: "webapi-request",
			tool: "webapi",
			listener,
			principal: request.principal?.name ?? "-",
			method: request.method,
			path: request.url.split("?")[0] ?? "",
			status,
			...(request.auditConversationId ? { conversationId: request.auditConversationId } : {}),
		});
	app.addHook("onResponse", async (request, reply) => audit(request, reply.statusCode));

	app.setErrorHandler((error, _request, reply) => sendError(reply, toWebApiError(error)));
	app.setNotFoundHandler((_request, reply) => sendError(reply, notFound("The requested endpoint", "not_found")));

	await app.register(websocket, { options: { maxPayload: MAX_BODY_BYTES } });
	const context: RouteContext = {
		service: deps.service,
		listener,
		maxWebSocketMs: deps.maxWebSocketMs ?? MAX_WS_CONNECTION_MS,
		wsHeartbeatIntervalMs: deps.wsHeartbeatIntervalMs ?? WS_HEARTBEAT_INTERVAL_MS,
		auditHijacked: (request, status) => audit(request, status),
	};
	registerModelRoutes(app);
	registerConversationRoutes(app, context);
	registerResponseRoutes(app, context);
	registerWebSocketRoute(app, context);
	registerTriggerRoutes(app, {
		listener,
		triggerIngress: deps.triggerIngress,
		resolveKeys,
		audit: deps.audit,
		env: deps.triggerEnv,
	});
	const consoleDeps: ConsoleRouteDeps = {
		service: deps.service,
		listener,
		tcpPort,
		tlsEnabled,
		webEnabled,
		sessionSecret: deps.sessionSecret,
		resolveKeys,
		mediaStore: deps.mediaStore,
		readState: deps.readState,
		privateInputStore: deps.privateInputStore,
		eventsHub: deps.eventsHub,
		consolePort: deps.consolePort,
		reviewPort: deps.reviewPort,
		audit: deps.audit,
		auditHijacked: (request, status) => audit(request, status),
	};
	registerConsoleAuthRoutes(app, consoleDeps);
	registerConsoleDeskRoutes(app, consoleDeps);
	registerConsoleConversationRoutes(app, consoleDeps);
	registerConsoleSearchAndExtraRoutes(app, consoleDeps);
	registerConsoleRuntimeRoutes(app, consoleDeps);
	registerSettingsRoutes(app, consoleDeps);
	registerConsoleFileAndEventRoutes(app, consoleDeps);
	registerConsolePrivateInputRoutes(app, consoleDeps);
	registerConsoleWorkspaceRoutes(app, consoleDeps);
	registerConsoleTaskRoutes(app, consoleDeps);
	registerConsoleRunsAndJobsRoutes(app, consoleDeps);
	registerConsoleAssetRoutes(app, consoleDeps);
	if (listener === "tcp" && webEnabled && deps.web?.staticDir) {
		registerStaticWebRoutes(app, deps.web.staticDir);
	}
	await app.ready();
	return app;
}

export class WebApiServer {
	private readonly apps: FastifyInstance[] = [];
	private readonly resolveKeys: () => readonly WebApiKey[];

	constructor(private readonly deps: ServerDeps) {
		this.resolveKeys = createKeyResolver(deps.config.keys, deps.keysPath);
	}

	/** Create `app` for the instance under test without listening (route-level tests use `inject`). */
	static build(listener: Listener, deps: ServerDeps): Promise<FastifyInstance> {
		return buildApp(listener, deps, undefined, createKeyResolver(deps.config.keys, deps.keysPath));
	}

	/**
	 * Desks a conversation owner may access right now, reflecting hot-reloaded `webapi.keys`.
	 * Returns `undefined` for unrestricted principals (`local` or key without `desks`), and `[]`
	 * if a previously used named key has been removed.
	 */
	allowedDesksForOwner(owner: string): readonly string[] | undefined {
		if (owner === LOCAL_PRINCIPAL.name) return undefined;
		const match = this.resolveKeys().find((key) => key.name === owner);
		if (!match) return [];
		return principalDesksOf(match.desks);
	}

	/** Opens every listener or none: a failure after the first one closes what was already open. */
	async start(): Promise<void> {
		try {
			await this.listen();
		} catch (error) {
			await this.stop().catch(() => undefined);
			throw error;
		}
	}

	private async listen(): Promise<void> {
		const { config, socketPath } = this.deps;
		if (config.socket) {
			const app = await buildApp("socket", this.deps, undefined, this.resolveKeys);
			this.apps.push(app);
			await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 });
			await chmod(dirname(socketPath), 0o700);
			// A stale socket file is safe to remove: the daemon lock says no other runtime owns this home.
			await rm(socketPath, { force: true });
			await app.listen({ path: socketPath });
			await chmod(socketPath, 0o600);
			log.logInfoEvent("webapi.listening", "Web API listening on the local socket", {
				fields: { socket: socketPath },
			});
		}
		if (config.tcp) {
			const https = config.tls
				? { cert: await readFile(config.tls.cert), key: await readFile(config.tls.key) }
				: undefined;
			const app = await buildApp("tcp", this.deps, https, this.resolveKeys);
			this.apps.push(app);
			await app.listen({ host: config.tcp.host, port: config.tcp.port });
			log.logInfoEvent("webapi.listening", "Web API listening on TCP", {
				fields: { host: config.tcp.host, port: config.tcp.port, tls: Boolean(https) },
			});
			if (!https && !config.tcp.loopback) {
				// Allowed for a TLS-terminating proxy or a trusted LAN, but a key is shell access and
				// crosses this network in the clear: the operator should see that every start.
				log.logWarn("webapi.tcp.plaintext", "Web API serves a non-loopback address without TLS", {
					fields: { host: config.tcp.host, port: config.tcp.port },
				});
			}
		}
	}

	async stop(): Promise<void> {
		// Open connections (a running stream, a WebSocket) must not hold shutdown up.
		await Promise.all(
			this.apps.splice(0).map(async (app) => {
				app.server.closeAllConnections?.();
				await app.close();
			}),
		);
		await rm(this.deps.socketPath, { force: true });
	}
}
