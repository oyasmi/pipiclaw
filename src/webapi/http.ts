/**
 * What the route modules share with the server that mounts them: which listener a
 * request came in on, the service behind the routes, and the one way an error becomes a response.
 */
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Principal } from "./auth.js";
import { isLoopbackHost } from "./config.js";
import { errorBody, type WebApiError } from "./errors.js";
import type { WebApiService } from "./service.js";

export type Listener = "socket" | "tcp";

const PROXY_FORWARDING_HEADERS = [
	"x-forwarded-for",
	"x-forwarded-host",
	"x-forwarded-proto",
	"x-forwarded-port",
	"x-forwarded-server",
	"forwarded",
	"x-real-ip",
	"cf-connecting-ip",
	"true-client-ip",
	"via",
	"x-envoy-external-address",
] as const;

declare module "fastify" {
	interface FastifyRequest {
		principal: Principal;
		/** How `principal` was authenticated on this request (drives cookie CSRF checks and rate limits). */
		authMethod?: "socket" | "loopback" | "bearer" | "cookie";
		/** The conversation a request touched, for the audit record. */
		auditConversationId?: string;
	}
}

export interface RouteContext {
	service: WebApiService;
	listener: Listener;
	/** The longest a WebSocket connection may stay open (tests shorten it). */
	maxWebSocketMs: number;
	/** Interval between server-side WebSocket Ping frames (tests shorten or disable it). */
	wsHeartbeatIntervalMs?: number;
	/** Record the end of a request that took over its own reply (a stream), which Fastify does not report. */
	auditHijacked(request: FastifyRequest, status: number): void;
}

export function sendError(reply: FastifyReply, error: WebApiError): FastifyReply {
	return reply.status(error.status).headers(error.headers).send(errorBody(error));
}

/** True when a peer socket IP is loopback (`127.0.0.0/8`, `::1`, or IPv4-mapped `::ffff:127.0.0.0/8`). */
export function isLoopbackRemoteAddress(address: string | undefined): boolean {
	if (!address) return false;
	const normalized = address.trim().toLowerCase();
	if (!normalized) return false;
	const bare = normalized.startsWith("::ffff:") ? normalized.slice("::ffff:".length) : normalized;
	return bare === "::1" || isLoopbackHost(bare);
}

function hostnameOfHostHeader(hostHeader: string | undefined): string | undefined {
	if (!hostHeader) return undefined;
	const trimmed = hostHeader.trim();
	if (!trimmed) return undefined;
	if (trimmed.startsWith("[")) {
		const end = trimmed.indexOf("]");
		return end > 1 ? trimmed.slice(0, end + 1) : undefined;
	}
	const colon = trimmed.indexOf(":");
	return colon >= 0 ? trimmed.slice(0, colon) : trimmed;
}

function portOfHostHeader(hostHeader: string, tlsEnabled: boolean): number | undefined {
	const trimmed = hostHeader.trim();
	if (!trimmed) return undefined;
	let portStr: string | undefined;
	if (trimmed.startsWith("[")) {
		const end = trimmed.indexOf("]");
		if (end < 0) return undefined;
		const rest = trimmed.slice(end + 1);
		if (rest === "") return tlsEnabled ? 443 : 80;
		if (!rest.startsWith(":")) return undefined;
		portStr = rest.slice(1);
	} else {
		const colon = trimmed.indexOf(":");
		if (colon < 0) return tlsEnabled ? 443 : 80;
		if (trimmed.indexOf(":", colon + 1) >= 0) return undefined;
		portStr = trimmed.slice(colon + 1);
	}
	if (!/^\d{1,5}$/.test(portStr)) return undefined;
	const port = Number(portStr);
	return port >= 1 && port <= 65535 ? port : undefined;
}

/**
 * True only when a TCP request genuinely comes directly from the local machine to a loopback host
 * (`127.0.0.1`, `localhost`, `[::1]`) — never via a local reverse proxy (forwarding headers or
 * non-loopback `Host`) and never from a cross-origin browser page (`Origin` / `Sec-Fetch-Site`).
 */
export function isDirectLoopbackRequest(request: FastifyRequest, tlsEnabled: boolean, expectedPort?: number): boolean {
	// Fastify runs with `trustProxy: false`, so `request.ip` reflects the direct TCP socket peer.
	const remoteAddr = request.ip || request.socket?.remoteAddress;
	if (!isLoopbackRemoteAddress(remoteAddr)) return false;

	for (const header of PROXY_FORWARDING_HEADERS) {
		if (request.headers[header] !== undefined) return false;
	}

	const hostHeader = typeof request.headers.host === "string" ? request.headers.host.trim() : "";
	const hostName = hostnameOfHostHeader(hostHeader);
	if (!hostName || !isLoopbackHost(hostName)) return false;
	if (expectedPort !== undefined && portOfHostHeader(hostHeader, tlsEnabled) !== expectedPort) return false;

	let expectedOrigin: string;
	try {
		expectedOrigin = new URL(`${tlsEnabled ? "https" : "http"}://${hostHeader}`).origin;
	} catch {
		return false;
	}
	const origin = typeof request.headers.origin === "string" ? request.headers.origin.trim() : "";
	if (origin) {
		try {
			if (new URL(origin).origin !== expectedOrigin) return false;
		} catch {
			return false;
		}
	}

	const secFetchSite =
		typeof request.headers["sec-fetch-site"] === "string"
			? request.headers["sec-fetch-site"].trim().toLowerCase()
			: "";
	if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
		return false;
	}

	return true;
}
