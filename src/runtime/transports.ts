/**
 * The channel registry: which transports this process hosts and how a channel id
 * finds its transport. The runtime never names a concrete transport anywhere else — it asks here.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { BootstrapPaths } from "../app/home.js";
import { transportOf } from "../channel/channel-id.js";
import { ChannelConfigError, type EnabledChannelSections, parseChannelConfig } from "../channel/config.js";
import type { Ingress } from "../channel/ingress.js";
import type { PrivateInputPort } from "../channel/private-input.js";
import type { GroupMessenger, Transport, TriggerEndpointInfo } from "../channel/transport.js";
import { StartupRefusal } from "../desk/startup-error.js";
import type { ConversationKind } from "../desk/types.js";
import type { TriggerIngressPort } from "../events/types.js";
import * as log from "../log.js";
import { BUNDLED_WEB_DIR, docsUrl, webapiKeysPath } from "../paths.js";
import type { SecurityLogEvent } from "../security/types.js";
import { errorMessage } from "../shared/text-utils.js";
import type { WebConsolePort } from "../webapi/console/port.js";

export interface TransportRegistry {
	/** The transport that owns `channelId`; `undefined` when its transport is not hosted by this process. */
	forChannel(channelId: string): Transport | undefined;
	/** Whether a message can be delivered to `channelId` right now. */
	isReachable(channelId: string): boolean;
	/** Whether the transport owning `channelId` has finished `start()` and has not stopped. */
	isReady(channelId: string): boolean;
	all(): readonly Transport[];
	/** Aggregated inbound trigger endpoints exposed by hosted transports (`{}` when none listen). */
	triggerEndpoints(): TriggerEndpointInfo;
	conversationKindOf(channelId: string): ConversationKind | undefined;
	/** How a channel is named to a user; an unreachable channel falls back to its id. */
	describeChannel(channelId: string, knownName?: string): string;
	/** Per-channel `request_private_input` port (only enabled for Console-owned Web conversations). */
	privateInputFor(channelId: string): PrivateInputPort | undefined;
	startAll(ingress: Ingress): Promise<void>;
	/** Every transport stops taking messages and keeps delivering (see `Transport.stopAccepting`). */
	stopAcceptingAll(): Promise<void>;
	stopAll(): Promise<void>;
}

export function createTransportRegistry(transports: readonly Transport[]): TransportRegistry {
	const byName = new Map(transports.map((transport) => [transport.name as string, transport]));
	const started = new Set<string>();
	const forChannel = (channelId: string): Transport | undefined => {
		const name = transportOf(channelId);
		return name === undefined ? undefined : byName.get(name);
	};
	return {
		forChannel,
		isReachable: (channelId) => forChannel(channelId) !== undefined,
		isReady: (channelId) => {
			const transport = forChannel(channelId);
			return transport !== undefined && started.has(transport.name);
		},
		all: () => transports,
		triggerEndpoints: () => {
			let socketPath: string | undefined;
			let tcpBaseUrl: string | undefined;
			for (const transport of transports) {
				if (transport.triggerEndpoints?.socketPath) socketPath ??= transport.triggerEndpoints.socketPath;
				if (transport.triggerEndpoints?.tcpBaseUrl) tcpBaseUrl ??= transport.triggerEndpoints.tcpBaseUrl;
			}
			return {
				...(socketPath ? { socketPath } : {}),
				...(tcpBaseUrl ? { tcpBaseUrl } : {}),
			};
		},
		conversationKindOf: (channelId) => forChannel(channelId)?.conversationKindOf(channelId),
		describeChannel: (channelId, knownName) =>
			forChannel(channelId)?.describe(channelId, knownName) ?? `\`${channelId}\``,
		privateInputFor: (channelId) => {
			const transport = forChannel(channelId);
			if (!transport) return undefined;
			const channelScoped = transport as Transport & {
				privateInputPortForChannel?: (id: string) => PrivateInputPort | undefined;
			};
			if (typeof channelScoped.privateInputPortForChannel === "function") {
				return channelScoped.privateInputPortForChannel(channelId);
			}
			return transport.privateInputPort;
		},
		async startAll(ingress) {
			for (const transport of transports) {
				await transport.start(ingress);
				started.add(transport.name);
			}
		},
		stopAcceptingAll: () => eachTransport(transports, (transport) => transport.stopAccepting()),
		stopAll: () => {
			started.clear();
			return eachTransport(transports, (transport) => transport.stop());
		},
	};
}

/**
 * Aggregate proactive group messaging across all active transports that support it.
 * Returns `undefined` when no hosted transport supports group messaging (e.g. embedded TUI),
 * so `send_group_message` is never built or advertised.
 */
export function createGroupMessenger(
	transports: TransportRegistry,
	deps: {
		nameOf: (channelId: string) => string | undefined;
		archiveBotResponse: (channelId: string, text: string) => Promise<void>;
	},
): GroupMessenger | undefined {
	const capable = transports.all().filter((transport) => transport.sendGroupMessage !== undefined);
	if (capable.length === 0) return undefined;
	const canSendMediaToGroups = capable.some((transport) => transport.sendsMedia !== false);
	return {
		listGroups: () =>
			capable.flatMap((transport) =>
				(transport.listGroupChannels?.() ?? []).map((channelId) => {
					const name = deps.nameOf(channelId);
					return name ? { channelId, name } : { channelId };
				}),
			),
		...(canSendMediaToGroups
			? {
					sendMedia: async (channelId, media) => {
						const transport = transports.forChannel(channelId);
						if (
							!transport ||
							transport.sendsMedia === false ||
							!transport.sendGroupMessage ||
							transport.conversationKindOf(channelId) !== "group"
						) {
							return {
								ok: false,
								error: `No enabled transport can send attachments to group ${channelId}.`,
							};
						}
						return transport.sendMedia(channelId, media);
					},
				}
			: {}),
		send: async (channelId, message) => {
			const transport = transports.forChannel(channelId);
			if (!transport?.sendGroupMessage) {
				return { ok: false, error: `No enabled transport can send group messages to ${channelId}.` };
			}
			const result = await transport.sendGroupMessage(channelId, message);
			if (result.ok) {
				try {
					await deps.archiveBotResponse(channelId, message.text);
				} catch (err) {
					log.logWarn("channel.archive.write_failed", "Group message archive failed", {
						channelId,
						reason: errorMessage(err),
					});
				}
				log.logEvent("info", "runtime.group_message.sent", "Group message sent", {
					ctx: { channelId },
					fields: {
						delivery: result.delivery,
						mentionCount: message.mentions?.length ?? 0,
						mentionsDelivered: result.mentionsDelivered ?? true,
					},
				});
			}
			return result;
		},
	};
}

/**
 * Restrict a {@link GroupMessenger} to groups permitted for a specific caller (e.g. a desk-scoped
 * Web API TCP key with `desks: [...]`), filtering both discovery and outbound writes.
 */
export function scopeGroupMessenger(
	messenger: GroupMessenger,
	isGroupAllowed: (channelId: string) => boolean,
): GroupMessenger {
	return {
		listGroups: () => messenger.listGroups().filter((group) => isGroupAllowed(group.channelId)),
		send: async (channelId, message) => {
			if (!isGroupAllowed(channelId)) {
				return {
					ok: false,
					error: `Access denied: this session is not permitted to post to group ${channelId}.`,
				};
			}
			return messenger.send(channelId, message);
		},
		...(messenger.sendMedia
			? {
					sendMedia: async (channelId, media) => {
						if (!isGroupAllowed(channelId)) {
							return {
								ok: false,
								error: `Access denied: this session is not permitted to send attachments to group ${channelId}.`,
							};
						}
						return messenger.sendMedia!(channelId, media);
					},
				}
			: {}),
	};
}

/** Every transport gets the call even when an earlier one fails: shutdown must not strand a listener. */
async function eachTransport(
	transports: readonly Transport[],
	call: (transport: Transport) => Promise<void>,
): Promise<void> {
	const errors: unknown[] = [];
	await Promise.all(
		transports.map((transport) =>
			call(transport).catch((error: unknown) => {
				errors.push(error);
				log.logWarn("runtime.transport.stop_failed", "Transport stop failed", {
					reason: errorMessage(error),
					fields: { transport: transport.name },
				});
			}),
		),
	);
	if (errors.length === 1) throw errors[0];
	if (errors.length > 1) throw new AggregateError(errors, "One or more transports failed to stop");
}

/**
 * Build the transports `channel.json` turns on. A transport's code is imported only when its turn
 * comes, so a disabled transport costs nothing — not its module, not its dependencies, not a
 * listener (INV-7). A configuration that cannot be used, or that turns nothing on, refuses to start.
 */
export async function loadTransports(deps: {
	paths: BootstrapPaths;
	stateDir: string;
	archiveBotResponse: (channelId: string, text: string) => Promise<void>;
	/** The security audit log, for the transports that take requests from the network. */
	audit: (event: SecurityLogEvent) => void;
	/** Optional inbound trigger port forwarded to the Web API server. */
	triggerIngress?: TriggerIngressPort;
	/** Optional Web Console runtime port forwarded to the Web API server. */
	webConsole?: WebConsolePort;
	/** Override bundled `dist/web-ui/` directory (used by unit/e2e tests). */
	webDir?: string;
}): Promise<Transport[]> {
	const { configPath: configFilePath, appHomeDir, appName } = deps.paths;
	let sections: EnabledChannelSections;
	try {
		sections = parseChannelConfig(readFileSync(configFilePath, "utf-8"));
	} catch (error) {
		if (!(error instanceof ChannelConfigError)) {
			throw new StartupRefusal(`无法读取配置文件 ${configFilePath}：${errorMessage(error)}`);
		}
		throw new StartupRefusal(configurationRefusal(configFilePath, appName, error.issues));
	}

	const transports: Transport[] = [];
	try {
		if (sections.dingtalk !== undefined) {
			const [{ DingTalkTransport }, { parseDingTalkConfig }] = await Promise.all([
				import("../dingtalk/transport.js"),
				import("../dingtalk/config.js"),
			]);
			const config = parseDingTalkConfig(sections.dingtalk);
			transports.push(
				new DingTalkTransport({ config, stateDir: deps.stateDir, archiveBotResponse: deps.archiveBotResponse }),
			);
		}
		if (sections.web !== undefined && sections.webapi === undefined) {
			const { parseWebChannelConfig, validateWebChannelSetup } = await import("../webapi/config.js");
			parseWebChannelConfig(sections.web);
			const issues = validateWebChannelSetup({
				webapiEnabled: false,
				staticDir: deps.webDir ?? BUNDLED_WEB_DIR,
			});
			throw new ChannelConfigError(issues);
		}
		if (sections.webapi !== undefined) {
			const [
				{ WebApiTransport },
				{ parseWebApiConfig, parseWebChannelConfig, validateWebChannelSetup },
				{ loadWebApiKeysFile },
			] = await Promise.all([
				import("../webapi/transport.js"),
				import("../webapi/config.js"),
				import("../webapi/keys-store.js"),
			]);
			const keysPath = webapiKeysPath(appHomeDir);
			const loadedKeys = loadWebApiKeysFile(keysPath);
			if (loadedKeys.issues.length > 0) {
				throw new ChannelConfigError(loadedKeys.issues);
			}
			const webapiConfig = parseWebApiConfig(sections.webapi, loadedKeys.keys);
			let webOptions: { enabled: boolean; staticDir: string; autoTitle?: boolean } | undefined;
			if (sections.web !== undefined) {
				const parsedWeb = parseWebChannelConfig(sections.web);
				const staticDir = deps.webDir ?? BUNDLED_WEB_DIR;
				const webIssues = validateWebChannelSetup({
					webapiEnabled: true,
					webapi: webapiConfig,
					staticDir,
				});
				if (webIssues.length > 0) {
					throw new ChannelConfigError(webIssues);
				}
				webOptions = { enabled: true, staticDir, autoTitle: parsedWeb.autoTitle !== false };
			}
			transports.push(
				new WebApiTransport({
					config: webapiConfig,
					stateDir: join(deps.stateDir, "webapi"),
					keysPath,
					configPath: configFilePath,
					audit: deps.audit,
					triggerIngress: deps.triggerIngress,
					web: webOptions,
					consolePort: deps.webConsole,
				}),
			);
		}
	} catch (error) {
		if (!(error instanceof ChannelConfigError)) throw error;
		throw new StartupRefusal(configurationRefusal(configFilePath, appName, error.issues));
	}

	if (transports.length === 0) {
		throw new StartupRefusal(
			`${configFilePath} 中未启用任何渠道。请将 \`channels.webapi.enabled\` 或 \`channels.dingtalk.enabled\` 设为 true 后重新运行 \`${appName}\`。\n配置文档：${docsUrl("configuration.md")}`,
		);
	}
	return transports;
}

function configurationRefusal(path: string, appName: string, issues: readonly string[]): string {
	return [
		`渠道配置尚未就绪（${path}）：`,
		...issues.map((issue) => `  - ${issue}`),
		"",
		`请修正 ${path} 后重新运行 \`${appName}\`。`,
		`配置文档：${docsUrl("configuration.md")}`,
	].join("\n");
}
