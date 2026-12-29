/** Shared dependency bag and authorization guards for `/v1/console/*` route modules. */
import type { FastifyRequest } from "fastify";
import { isDeskName, normalizeDeskName } from "../../desk/paths.js";
import type { SecurityLogEvent } from "../../security/types.js";
import type { Principal } from "../auth.js";
import type { WebApiKey } from "../config.js";
import { badRequest, forbidden, unavailable } from "../errors.js";
import type { Listener } from "../http.js";
import type { WebApiService } from "../service.js";
import type { ConsoleEventsHub } from "./events-hub.js";
import type { WebApiMediaStore } from "./media-store.js";
import type { WebConsolePort } from "./port.js";
import type { PrivateInputStore } from "./private-input-store.js";
import type { ConversationReadStateStore } from "./read-state.js";
import type { WebConsoleReviewPort } from "./review-port.js";

export interface ConsoleRouteDeps {
	service: WebApiService;
	listener: Listener;
	tcpPort?: number;
	tlsEnabled: boolean;
	webEnabled: boolean;
	sessionSecret?: Buffer;
	resolveKeys: () => readonly WebApiKey[];
	mediaStore?: WebApiMediaStore;
	readState?: ConversationReadStateStore;
	privateInputStore?: PrivateInputStore;
	eventsHub?: ConsoleEventsHub;
	consolePort?: WebConsolePort;
	reviewPort?: WebConsoleReviewPort;
	audit: (event: SecurityLogEvent) => void;
	auditHijacked: (request: FastifyRequest, status: number) => void;
}

export function requireConsolePort(deps: ConsoleRouteDeps): WebConsolePort {
	if (!deps.consolePort) {
		throw unavailable("Web Console runtime port is not available on this listener.");
	}
	return deps.consolePort;
}

export function requireReviewPort(deps: ConsoleRouteDeps): WebConsoleReviewPort {
	const port = deps.reviewPort ?? deps.consolePort?.review;
	if (!port) {
		throw unavailable("Web Console review port is not available on this listener.");
	}
	return port;
}

export function assertSettingsAccess(principal: Principal): void {
	if (!principal.local && principal.desks)
		throw forbidden("settings_forbidden", "Managing global settings requires access to all desks.");
}

export function assertDeskAllowed(principal: Principal, desk: string): void {
	if (principal.local || !principal.desks) return;
	if (!principal.desks.includes(desk)) {
		throw forbidden("desk_not_allowed", `This key may not access desk "${desk}".`);
	}
}

export function requireAllowedDesk(principal: Principal, rawDesk: string, paramName = "desk"): string {
	const desk = normalizeDeskName(rawDesk);
	if (!isDeskName(desk)) {
		throw badRequest("invalid_desk_name", `Invalid desk name "${rawDesk}".`, paramName);
	}
	assertDeskAllowed(principal, desk);
	return desk;
}
