/**
 * The Web API transport: the `Transport` the runtime holds for the OpenAI
 * Responses-shaped API. A conversation is a `webapi:conv_…` channel, a request is one message to
 * the runtime's ingress, a Response is what that message turned into. The runtime never learns
 * about HTTP; this file and its neighbours never learn what a command means.
 */
import { join } from "node:path";
import type { ChannelContext } from "../channel/channel-context.js";
import type { Ingress } from "../channel/ingress.js";
import type { PrivateInputPort } from "../channel/private-input.js";
import type {
	MediaSendResult,
	OpenTurnOptions,
	OutboundMedia,
	PushMessage,
	Transport,
	TransportPolicy,
	TriggerEndpointInfo,
	TurnInfo,
} from "../channel/transport.js";
import { StartupRefusal } from "../desk/startup-error.js";
import type { ConversationKind } from "../desk/types.js";
import type { TriggerIngressPort } from "../events/types.js";
import type { SecurityLogEvent } from "../security/types.js";
import { errorMessage } from "../shared/text-utils.js";
import type { WebApiConfig } from "./config.js";
import { loadOrCreateSessionSecret } from "./console/auth-cookie.js";
import { ConsoleEventsHub } from "./console/events-hub.js";
import { WebApiMediaStore } from "./console/media-store.js";
import type { WebConsolePort } from "./console/port.js";
import { PrivateInputStore } from "./console/private-input-store.js";
import { ConversationReadStateStore } from "./console/read-state.js";
import { channelIdOf, conversationIdOf } from "./ids.js";
import { outputTextOf } from "./response-record.js";
import { WebApiServer } from "./server.js";
import { WebApiService } from "./service.js";
import { WebApiStore } from "./store.js";

export interface WebApiTransportDeps {
	config: WebApiConfig;
	/** `<app home>/state/webapi` */
	stateDir: string;
	/** Optional path to `state/webapi/keys.json` so key updates take effect without restarting. */
	keysPath?: string;
	/** Optional path to `config.jsonc` for actionable port-conflict error messages. */
	configPath?: string;
	/** Where requests and refused requests are recorded (the security audit log). */
	audit: (event: SecurityLogEvent) => void;
	/** Optional inbound event trigger port for `POST /v1/triggers/:desk/:name`. */
	triggerIngress?: TriggerIngressPort;
	/** Optional Web Console static bundle & cookie auth settings (`channels.web.enabled`). */
	web?: { enabled: boolean; staticDir: string; autoTitle?: boolean };
	/** Optional runtime console port (`WebConsolePort`). */
	consolePort?: WebConsolePort;
	/** Test overrides. */
	maxWebSocketMs?: number;
	replayTtlMs?: number;
}

/** The longest a unix socket path may be on Linux (108) with room to spare; macOS allows 104. */
const MAX_SOCKET_PATH_BYTES = 100;

export class WebApiTransport implements Transport {
	readonly name = "webapi" as const;
	readonly policy: TransportPolicy = { whenBusy: "queue", textControlCommands: false };
	readonly sendsMedia: boolean;
	readonly supportsPrivateInput: boolean;
	privateInputPort?: PrivateInputPort;
	readonly triggerEndpoints?: TriggerEndpointInfo;
	private service: WebApiService | undefined;
	private server: WebApiServer | undefined;
	private mediaStore: WebApiMediaStore | undefined;
	private eventsHub: ConsoleEventsHub | undefined;
	private unsubscribePortEvents: (() => void) | undefined;

	constructor(private readonly deps: WebApiTransportDeps) {
		this.sendsMedia = Boolean(deps.web?.enabled);
		this.supportsPrivateInput = Boolean(deps.web?.enabled);
		const tcp = deps.config.tcp;
		const tcpBaseUrl = tcp
			? `${deps.config.tls ? "https" : "http"}://${tcp.host.includes(":") && !tcp.host.startsWith("[") ? `[${tcp.host}]` : tcp.host}:${tcp.port}`
			: undefined;
		this.triggerEndpoints =
			deps.config.socket || tcpBaseUrl
				? {
						...(deps.config.socket ? { socketPath: join(deps.stateDir, "api.sock") } : {}),
						...(tcpBaseUrl ? { tcpBaseUrl } : {}),
					}
				: undefined;
	}

	get socketPath(): string {
		return join(this.deps.stateDir, "api.sock");
	}

	private requireService(): WebApiService {
		if (!this.service) throw new Error("The Web API transport is not started");
		return this.service;
	}

	async start(ingress: Ingress): Promise<void> {
		if (this.deps.config.socket && Buffer.byteLength(this.socketPath) > MAX_SOCKET_PATH_BYTES) {
			throw new StartupRefusal(
				`Web API 本机 socket 路径过长（${this.socketPath}），超出系统 Unix Socket 长度限制；请通过 PIPICLAW_HOME 指定更短的目录路径。`,
			);
		}
		const store = await WebApiStore.open(this.deps.stateDir);
		const webEnabled = Boolean(this.deps.web?.enabled);
		const mediaStore = webEnabled ? await WebApiMediaStore.open(this.deps.stateDir) : undefined;
		const readState = webEnabled ? await ConversationReadStateStore.open(this.deps.stateDir) : undefined;
		const privateInputStore = webEnabled ? await PrivateInputStore.open(this.deps.stateDir) : undefined;
		const eventsHub = new ConsoleEventsHub();
		if (privateInputStore) {
			this.privateInputPort = {
				registerRequest: async (input) => {
					const conversationId = conversationIdOf(input.channelId);
					const conv = conversationId ? store.getConversation(conversationId) : undefined;
					if (!conversationId || !conv) {
						throw new Error(`Unknown Web API conversation for channel ${input.channelId}.`);
					}
					const record = await privateInputStore.register({
						conversationId,
						channelId: input.channelId,
						desk: input.desk,
						owner: conv.owner,
						destination: input.destination,
						purpose: input.purpose,
					});
					eventsHub.publish({
						type: "conversation.updated",
						conversationId,
						desk: input.desk,
						owner: conv.owner,
						reason: "private_input",
					});
					return record;
				},
				getRecord: (requestId) => privateInputStore.get(requestId),
			};
		}
		const sessionSecret =
			webEnabled && this.deps.config.tcp
				? await loadOrCreateSessionSecret(join(this.deps.stateDir, "web-session.secret"))
				: undefined;
		const attemptedAutoTitle = new Set<string>();
		const maybeAutoTitle = (conversationId: string, desk?: string) => {
			const autoTitleEnabled = this.deps.consolePort?.isAutoTitleEnabled?.() ?? this.deps.web?.autoTitle !== false;
			if (!autoTitleEnabled || !this.deps.consolePort?.generateConversationTitle) return;
			if (attemptedAutoTitle.has(conversationId)) return;
			const conv = store.getConversation(conversationId);
			if (!conv || conv.metadata?.title?.trim()) return;
			const responses = store.listResponses(conversationId);
			if (responses.length !== 1 || responses[0]?.status !== "completed") return;
			const first = responses[0];
			const userText = first.input_items
				.flatMap((item) =>
					item.type === "message" && item.role === "user" && Array.isArray(item.content)
						? item.content.flatMap((part) => (part.type === "input_text" ? [part.text] : []))
						: [],
				)
				.join("\n")
				.trim();
			const assistantText = outputTextOf(first.output).trim();
			if (!userText) return;
			attemptedAutoTitle.add(conversationId);
			if (attemptedAutoTitle.size > 512) {
				const oldest = attemptedAutoTitle.values().next().value;
				if (oldest !== undefined) attemptedAutoTitle.delete(oldest);
			}
			const resolvedDesk =
				desk ?? this.deps.consolePort.resolveChannelDesk(channelIdOf(conversationId))?.desk ?? "default";
			void this.deps.consolePort
				.generateConversationTitle({
					channelId: channelIdOf(conversationId),
					desk: resolvedDesk,
					userText,
					assistantText,
				})
				.then(async (generated) => {
					if (!generated) return;
					const latest = store.getConversation(conversationId);
					if (!latest || latest.metadata?.title?.trim()) return;
					await store.updateConversationMetadata(conversationId, {
						...(latest.metadata ?? {}),
						title: generated,
						title_source: "auto",
					});
					eventsHub.publish({
						type: "conversation.updated",
						conversationId,
						desk: resolvedDesk,
						owner: latest.owner,
						reason: "metadata",
					});
				})
				.catch(() => undefined);
		};
		const service = new WebApiService({
			store,
			mediaStore,
			...(this.deps.replayTtlMs ? { replayTtlMs: this.deps.replayTtlMs } : {}),
			resolveConversationDesk: (id) => this.deps.consolePort?.resolveChannelDesk(channelIdOf(id))?.desk,
			onTerminalArrival: (conversationId) => {
				void readState?.noteArrival(conversationId).catch(() => undefined);
			},
			onConversationEvent: (conversationId, reason, desk, owner) => {
				if (reason === "deleted") {
					void readState?.deleteConversation(conversationId).catch(() => undefined);
					void mediaStore?.deleteConversationMedia(conversationId).catch(() => undefined);
					if (desk) eventsHub.publish({ type: "desk.updated", desk, reason: "binding" });
				}
				const resolvedDesk = desk ?? this.deps.consolePort?.resolveChannelDesk(`webapi:${conversationId}`)?.desk;
				const resolvedOwner = owner ?? store.getConversation(conversationId)?.owner;
				eventsHub.publish({
					type: "conversation.updated",
					conversationId,
					...(resolvedDesk ? { desk: resolvedDesk } : {}),
					...(resolvedOwner ? { owner: resolvedOwner } : {}),
					reason,
				});
				if (reason === "response_ended") {
					maybeAutoTitle(conversationId, resolvedDesk);
				}
			},
		});
		service.setIngress(ingress);
		const server = new WebApiServer({
			config: this.deps.config,
			service,
			triggerIngress: this.deps.triggerIngress,
			web: this.deps.web,
			sessionSecret,
			mediaStore,
			readState,
			privateInputStore,
			eventsHub,
			consolePort: this.deps.consolePort,
			socketPath: this.socketPath,
			keysPath: this.deps.keysPath,
			audit: this.deps.audit,
			...(this.deps.maxWebSocketMs ? { maxWebSocketMs: this.deps.maxWebSocketMs } : {}),
		});
		try {
			await server.start();
		} catch (error) {
			// Nothing is kept on `this`, so `stop()` could not reach these: release them here.
			await service.shutdown().catch(() => undefined);
			await store.close().catch(() => undefined);
			const code =
				error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
			if (this.deps.config.tcp && (code === "EADDRINUSE" || code === "EACCES")) {
				const address = `${this.deps.config.tcp.host}:${this.deps.config.tcp.port}`;
				const where = this.deps.configPath ?? "config.jsonc";
				throw new StartupRefusal(
					code === "EADDRINUSE"
						? `Web API 无法监听 ${address}：该端口已被其他进程占用。\n请关闭占用该端口的程序，或在 ${where} 中修改 \`channels.webapi.tcp\` 端口（若仅使用终端 TUI，也可将 \`channels.webapi.tcp\` 设为 null）。`
						: `Web API 无权限监听 ${address}。\n请在 ${where} 中将 \`channels.webapi.tcp\` 修改为 1024 以上的可用端口。`,
				);
			}
			throw error;
		}
		this.service = service;
		this.server = server;
		this.mediaStore = mediaStore;
		this.eventsHub = eventsHub;
		this.unsubscribePortEvents = this.deps.consolePort?.subscribeConsoleEvents((event) => {
			eventsHub.publish(event);
		});
	}

	/**
	 * New requests are refused from now on (503), while connections stay open: a running response
	 * keeps streaming to its caller until the runtime has let the turn finish.
	 */
	async stopAccepting(): Promise<void> {
		this.service?.stopAccepting();
	}

	async stop(): Promise<void> {
		const server = this.server;
		const service = this.service;
		const eventsHub = this.eventsHub;
		this.unsubscribePortEvents?.();
		this.unsubscribePortEvents = undefined;
		this.server = undefined;
		this.service = undefined;
		this.mediaStore = undefined;
		this.privateInputPort = undefined;
		this.eventsHub = undefined;
		eventsHub?.closeAll();
		await server?.stop();
		await service?.shutdown();
		await service?.store.close();
	}

	openTurn(turn: TurnInfo, opts: OpenTurnOptions): ChannelContext {
		return this.requireService().openTurn(turn, opts);
	}

	async push(channelId: string, message: PushMessage): Promise<boolean> {
		return this.service?.push(channelId, message) ?? false;
	}

	dropped(_channelId: string, refs: string[]): void {
		this.service?.dropped(refs);
	}

	async sendMedia(channelId: string, media: OutboundMedia): Promise<MediaSendResult> {
		if (!this.sendsMedia || !this.mediaStore || !this.service) {
			return {
				ok: false,
				error: "This channel cannot receive attachments. Tell the user the file's path on the server instead.",
			};
		}
		const conversationId = conversationIdOf(channelId);
		const conversation = conversationId ? this.service.store.getConversation(conversationId) : undefined;
		if (!conversationId || !conversation) {
			return { ok: false, error: `Unknown Web API conversation for channel ${channelId}.` };
		}
		try {
			const meta = await this.mediaStore.saveBuffer({
				data: media.data,
				conversationId,
				owner: conversation.owner,
				kind: media.kind,
				fileName: media.fileName,
			});
			const delivered = await this.service.deliverAttachment(conversationId, {
				id: meta.id,
				fileName: meta.fileName,
				kind: meta.kind,
				mimeType: meta.mimeType,
				bytes: meta.bytes,
				url: `/v1/console/media/${meta.id}`,
			});
			return delivered ? { ok: true } : { ok: false, error: "Could not deliver attachment to conversation." };
		} catch (error) {
			return { ok: false, error: errorMessage(error) };
		}
	}

	allowedDesksForChannel(channelId: string): readonly string[] | undefined {
		const conversationId = conversationIdOf(channelId);
		if (!conversationId) return undefined;
		const owner = this.service?.store.getConversation(conversationId)?.owner;
		if (!owner) return undefined;
		return this.server?.allowedDesksForOwner(owner);
	}

	/** Only conversations created or driven by Web Console receive inline `request_private_input`. */
	privateInputPortForChannel(channelId: string): PrivateInputPort | undefined {
		if (!this.privateInputPort) return undefined;
		const conversationId = conversationIdOf(channelId);
		if (!conversationId) return undefined;
		const conv = this.service?.store.getConversation(conversationId);
		return conv?.client === "console" ? this.privateInputPort : undefined;
	}

	describe(channelId: string): string {
		const conversationId = conversationIdOf(channelId);
		const conv = conversationId ? this.service?.store.getConversation(conversationId) : undefined;
		if (conv?.client === "console") {
			return conv.owner !== "local" ? `Web 工作台（${conv.owner}）` : "Web 工作台";
		}
		const owner = conv?.owner;
		if (owner === "local") return "终端";
		return owner ? `API「${owner}」` : "API 会话";
	}

	conversationKindOf(channelId: string): ConversationKind | undefined {
		return conversationIdOf(channelId) ? "webapi" : undefined;
	}
}
