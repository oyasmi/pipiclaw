import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InboundMessage, IngressResult } from "../src/channel/ingress.js";

const { axiosMock, fakeWsState } = vi.hoisted(() => {
	const post = vi.fn();
	const put = vi.fn();
	const get = vi.fn();
	const defaults = { proxy: true };
	const instance = {
		post,
		put,
		get,
		defaults,
		isAxiosError: (error: unknown) => Boolean((error as { isAxiosError?: boolean })?.isAxiosError),
	};
	return {
		axiosMock: {
			...instance,
			// axios.create() returns a configured instance; route it back to the same
			// spies so tests assert on a single post/put mock regardless of call site.
			create: vi.fn(() => instance),
			isAxiosError: instance.isAxiosError,
		},
		fakeWsState: {
			onConstruct: null as null | ((ws: FakeWsInstance) => void),
			instances: [] as FakeWsInstance[],
		},
	};
});

interface FakeWsInstance extends Omit<EventEmitter, "removeAllListeners" | "removeListener"> {
	url: string;
	options: unknown;
	readyState: number;
	sentFrames: string[];
	ping: ReturnType<typeof vi.fn>;
	send: ReturnType<typeof vi.fn>;
	close: ReturnType<typeof vi.fn>;
	terminate: ReturnType<typeof vi.fn>;
	removeAllListeners: ReturnType<typeof vi.fn>;
	removeListener: ReturnType<typeof vi.fn>;
}

import { http as dingTalkHttp } from "../src/dingtalk/api.js";

vi.mock("ws", async () => {
	const { EventEmitter: BaseEventEmitter } = await import("node:events");
	class FakeWebSocket extends BaseEventEmitter {
		static readonly CONNECTING = 0;
		static readonly OPEN = 1;
		static readonly CLOSING = 2;
		static readonly CLOSED = 3;

		url: string;
		options: unknown;
		readyState = 0;
		sentFrames: string[] = [];
		ping = vi.fn();
		send = vi.fn((data: string, cb?: (err?: Error) => void) => {
			this.sentFrames.push(String(data));
			cb?.();
		});
		close = vi.fn(() => {
			this.readyState = 3;
		});
		terminate = vi.fn(() => {
			this.readyState = 3;
		});
		override removeAllListeners = vi.fn((event?: string | symbol) =>
			event === undefined ? super.removeAllListeners() : super.removeAllListeners(event),
		);
		override removeListener = vi.fn((event: string | symbol, listener: (...args: unknown[]) => void) =>
			super.removeListener(event, listener),
		);

		constructor(url: string, options?: unknown) {
			super();
			this.url = url;
			this.options = options;
			fakeWsState.instances.push(this as unknown as FakeWsInstance);
			if (fakeWsState.onConstruct) {
				fakeWsState.onConstruct(this as unknown as FakeWsInstance);
			} else {
				queueMicrotask(() => {
					if (this.readyState === 0) {
						this.readyState = 1;
						this.emit("open");
					}
				});
			}
		}
	}
	return { default: FakeWebSocket };
});

import {
	deriveMarkdownTitle,
	formatCardMentionText,
	formatPlainFallbackMentionText,
	formatSessionWebhookMentionText,
	hasMarkdownSyntax,
} from "../src/dingtalk/api.js";
import { DingTalkBot } from "../src/dingtalk/bot.js";
import { ConversationMetaStore } from "../src/dingtalk/conversation-meta.js";
import * as log from "../src/log.js";
import { useTempDirs } from "./helpers/fixtures.js";

const createTempDir = useTempDirs("pipiclaw-dingtalk-");

function createIngress() {
	return { receive: vi.fn(async (_message: InboundMessage): Promise<IngressResult> => ({ kind: "started" })) };
}

function createBot(configOverrides: Partial<ConstructorParameters<typeof DingTalkBot>[1]> = {}): {
	bot: DingTalkBot;
	ingress: ReturnType<typeof createIngress>;
	stateDir: string;
} {
	const stateDir = createTempDir();
	const ingress = createIngress();
	const bot = new DingTalkBot(
		ingress,
		{
			clientId: "client-id",
			clientSecret: "client-secret",
			cardTemplateId: "tmpl",
			cardTemplateKey: "content",
			allowFrom: ["*"],
			...configOverrides,
		},
		{ stateDir },
	);
	return { bot, ingress, stateDir };
}

/** The bot's collaborators, reached through their private fields (the bot keeps no state of its own for them). */
type PrivateBotApi = {
	tokens: { accessToken: string | null; tokenExpiry: number; get(): Promise<string | null> };
	conversations: {
		get(channelId: string): { conversationId: string; conversationType: string; senderId: string } | null;
		set(channelId: string, meta: { conversationId: string; conversationType: string; senderId: string }): void;
	};
	inbound: {
		onStreamMessage(data: Record<string, unknown>): Promise<void>;
		handleRawMessage(message: { headers?: { messageId?: string }; data: unknown }): {
			status: "SUCCESS";
			message: string;
		};
	};
	connection: { socket: unknown; isReconnecting: boolean; doReconnect(immediate?: boolean): Promise<boolean> };
	cards: {
		replaceCard(channelId: string, content: string): Promise<boolean>;
		activeCards: Map<string, unknown>;
	};
};

function getPrivateApi(bot: DingTalkBot): PrivateBotApi {
	return bot as unknown as PrivateBotApi;
}

async function flushMicrotasks(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

function createSocketMock(readyState = 1): FakeWsInstance {
	const emitter = new EventEmitter();
	const socket = Object.assign(emitter, {
		url: "wss://stream.dingtalk.test/connect?ticket=test-ticket",
		options: undefined,
		readyState,
		sentFrames: [] as string[],
		ping: vi.fn(),
		send: vi.fn((data: string, cb?: (err?: Error) => void) => {
			socket.sentFrames.push(String(data));
			cb?.();
		}),
		close: vi.fn(() => {
			socket.readyState = 3;
		}),
		terminate: vi.fn(() => {
			socket.readyState = 3;
		}),
		removeAllListeners: vi.fn((event?: string | symbol) =>
			event === undefined
				? EventEmitter.prototype.removeAllListeners.call(emitter)
				: EventEmitter.prototype.removeAllListeners.call(emitter, event),
		),
		removeListener: vi.fn((event: string | symbol, listener: (...args: unknown[]) => void) =>
			EventEmitter.prototype.removeListener.call(emitter, event, listener),
		),
	});
	return socket as unknown as FakeWsInstance;
}

function mockGatewayOpen(endpoint = "wss://stream.dingtalk.test/connect", ticket = "test-ticket") {
	axiosMock.post.mockResolvedValue({ data: { endpoint, ticket } });
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.spyOn(dingTalkHttp, "get").mockImplementation((...args) => axiosMock.get(...args));
	vi.spyOn(dingTalkHttp, "post").mockImplementation((...args) => axiosMock.post(...args));
	vi.spyOn(dingTalkHttp, "put").mockImplementation((...args) => axiosMock.put(...args));
	axiosMock.post.mockReset();
	axiosMock.put.mockReset();
	axiosMock.get.mockReset();
	axiosMock.defaults.proxy = true;
	fakeWsState.onConstruct = null;
	fakeWsState.instances.length = 0;
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("dingtalk", () => {
	// `parseInboundMessage` itself (text/picture/richText shapes, marker placement) is covered by
	// its own unit tests in test/inbound-media.test.ts (spec 049); these cases drive the transport.
	it("hands authorized messages to the ingress as DM and group channels and persists metadata", async () => {
		const { bot, ingress, stateDir } = createBot();
		const privateApi = getPrivateApi(bot);

		await privateApi.inbound.onStreamMessage({
			text: { content: "check dm" },
			senderStaffId: "staff_1",
			senderNick: "Alice",
			conversationId: "conv_dm",
			conversationType: "1",
		});
		await flushMicrotasks();

		expect(ingress.receive).toHaveBeenCalledWith(
			expect.objectContaining({
				channelId: "dingtalk:dm:staff_1",
				user: "staff_1",
				userName: "Alice",
				text: "check dm",
				// A DM has no title, so the peer's nickname is the only handle it will ever have.
				channelName: "Alice",
			}),
		);

		await privateApi.inbound.onStreamMessage({
			text: { content: "check group" },
			senderStaffId: "staff_2",
			senderNick: "Bob",
			conversationId: "conv_group",
			conversationType: "2",
			conversationTitle: "  投资理财  ",
		});
		await flushMicrotasks();

		expect(ingress.receive).toHaveBeenCalledWith(
			expect.objectContaining({
				channelId: "dingtalk:group:conv_group",
				text: "check group",
				channelName: "投资理财",
			}),
		);

		// Spec 058, D17: one file for every channel, keyed by channel id.
		const metadataPath = join(stateDir, "dingtalk", "conversations.json");
		expect(existsSync(metadataPath)).toBe(true);
		expect(JSON.parse(readFileSync(metadataPath, "utf-8"))["dingtalk:group:conv_group"]).toMatchObject({
			conversationId: "conv_group",
			conversationType: "2",
			senderId: "staff_2",
		});

		// Any non-text/unknown msgtype with no parsed content or attachment replies with an unsupported hint.
		axiosMock.post.mockResolvedValue({ data: { accessToken: "token-1", expireIn: 7200 } });
		await privateApi.inbound.onStreamMessage({
			msgtype: "interactiveCard",
			senderStaffId: "staff_1",
			senderNick: "Alice",
			conversationId: "conv_dm",
			conversationType: "1",
		});
		await flushMicrotasks();
		expect(ingress.receive).toHaveBeenCalledTimes(2);
		expect(axiosMock.post).toHaveBeenLastCalledWith(
			expect.stringContaining("/oToMessages/batchSend"),
			expect.objectContaining({
				msgParam: expect.stringContaining("interactiveCard"),
			}),
			expect.any(Object),
		);
	});

	it("enforces DM allowFrom and two-layer group allowFrom/allowFromGroup authorization", async () => {
		const warnSpy = vi.spyOn(log, "logWarn").mockImplementation(() => {});
		try {
			const guarded = createBot({ allowFrom: ["staff_ok"], allowFromGroup: ["cid_trusted"] });
			const api = getPrivateApi(guarded.bot);
			const groupMsg = (sender: string, conversationId: string, extra: Record<string, unknown> = {}) => ({
				text: { content: "hello" },
				senderStaffId: sender,
				senderNick: "X",
				conversationId,
				conversationType: "2",
				conversationTitle: "投资理财",
				...extra,
			});
			const dmMsg = (sender: string, conversationId = "cid_trusted") => ({
				text: { content: "hello dm" },
				senderStaffId: sender,
				senderNick: "X",
				conversationId,
				conversationType: "1",
			});

			// DM checks allowFrom only (even if conversationId collides with allowFromGroup).
			await api.inbound.onStreamMessage(dmMsg("staff_nope", "cid_trusted"));
			await flushMicrotasks();
			expect(guarded.ingress.receive).not.toHaveBeenCalled();
			expect(warnSpy).toHaveBeenLastCalledWith(
				"dingtalk.message.unauthorized",
				expect.any(String),
				expect.objectContaining({
					fields: expect.objectContaining({ messageType: "dm", senderId: "staff_nope" }),
				}),
			);

			await api.inbound.onStreamMessage(dmMsg("staff_ok", "cid_dm"));
			await flushMicrotasks();
			expect(guarded.ingress.receive).toHaveBeenCalledTimes(1);

			// Untrusted group: rejected for non-allowFrom sender with conversationId/title logged for setup.
			await api.inbound.onStreamMessage(groupMsg("staff_nope", "cid_untrusted"));
			await flushMicrotasks();
			expect(guarded.ingress.receive).toHaveBeenCalledTimes(1);
			expect(warnSpy).toHaveBeenLastCalledWith(
				"dingtalk.message.unauthorized",
				expect.any(String),
				expect.objectContaining({
					fields: expect.objectContaining({
						messageType: "group",
						senderId: "staff_nope",
						conversationId: "cid_untrusted",
						conversationTitle: "投资理财",
					}),
				}),
			);

			// Untrusted group: allowed for allowFrom sender (layer 1).
			await api.inbound.onStreamMessage(groupMsg("staff_ok", "cid_untrusted"));
			await flushMicrotasks();
			expect(guarded.ingress.receive).toHaveBeenCalledTimes(2);

			// Trusted group: allowed for non-allowFrom sender and external user without senderStaffId (layer 2).
			await api.inbound.onStreamMessage(groupMsg("staff_nope", "cid_trusted"));
			await api.inbound.onStreamMessage(
				groupMsg("", "cid_trusted", { senderStaffId: undefined, senderId: "$:LWCP_v1:$ext_1" }),
			);
			await flushMicrotasks();
			expect(guarded.ingress.receive).toHaveBeenCalledTimes(4);

			// Malformed group frame with empty conversationId is rejected even for an allowFrom sender.
			await api.inbound.onStreamMessage(groupMsg("staff_ok", ""));
			await flushMicrotasks();
			expect(guarded.ingress.receive).toHaveBeenCalledTimes(4);

			// Group-only bot (allowFrom: [], allowFromGroup: ["cid_trusted"]): DMs closed, only trusted group allowed.
			const groupOnly = createBot({ allowFrom: [], allowFromGroup: ["cid_trusted"] });
			const groupOnlyApi = getPrivateApi(groupOnly.bot);
			await groupOnlyApi.inbound.onStreamMessage(dmMsg("staff_ok", "cid_dm"));
			await groupOnlyApi.inbound.onStreamMessage(groupMsg("staff_ok", "cid_untrusted"));
			await groupOnlyApi.inbound.onStreamMessage(groupMsg("staff_any", "cid_trusted"));
			await flushMicrotasks();
			expect(groupOnly.ingress.receive).toHaveBeenCalledTimes(1);
			expect(groupOnly.ingress.receive).toHaveBeenLastCalledWith(
				expect.objectContaining({ channelId: "dingtalk:group:cid_trusted", user: "staff_any" }),
			);

			// DM restricted + wildcard groups (allowFrom: ["staff_ok"], allowFromGroup: ["*"]).
			const allGroups = createBot({ allowFrom: ["staff_ok"], allowFromGroup: ["*"] });
			const allGroupsApi = getPrivateApi(allGroups.bot);
			await allGroupsApi.inbound.onStreamMessage(dmMsg("staff_nope", "cid_dm"));
			await allGroupsApi.inbound.onStreamMessage(groupMsg("staff_nope", "cid_any_group"));
			await flushMicrotasks();
			expect(allGroups.ingress.receive).toHaveBeenCalledTimes(1);

			// Fail-closed when both lists are empty, and wildcard never matches malformed empty senderId on DM.
			const closed = createBot({ allowFrom: [], allowFromGroup: [] });
			const closedApi = getPrivateApi(closed.bot);
			await closedApi.inbound.onStreamMessage(dmMsg("staff_ok", "cid_dm"));
			await closedApi.inbound.onStreamMessage(groupMsg("staff_ok", "cid_trusted"));
			await flushMicrotasks();
			expect(closed.ingress.receive).not.toHaveBeenCalled();

			const openAll = createBot({ allowFrom: ["*"], allowFromGroup: [] });
			const openAllApi = getPrivateApi(openAll.bot);
			await openAllApi.inbound.onStreamMessage({ text: { content: "bad" }, conversationType: "1" });
			await flushMicrotasks();
			expect(openAll.ingress.receive).not.toHaveBeenCalled();
		} finally {
			warnSpy.mockRestore();
		}
	});

	it("refreshes, caches, and coalesces access token requests", async () => {
		const { bot } = createBot();
		const privateApi = getPrivateApi(bot);

		axiosMock.post.mockResolvedValueOnce({
			data: { accessToken: "token-1", expireIn: 7200 },
		});

		await expect(privateApi.tokens.get()).resolves.toBe("token-1");
		await expect(privateApi.tokens.get()).resolves.toBe("token-1");
		expect(axiosMock.post).toHaveBeenCalledTimes(1);

		privateApi.tokens.accessToken = null;
		privateApi.tokens.tokenExpiry = 0;

		let resolveToken: ((value: { data: { accessToken: string; expireIn: number } }) => void) | null = null;
		axiosMock.post.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveToken = resolve;
				}),
		);

		const first = privateApi.tokens.get();
		const second = privateApi.tokens.get();
		expect(axiosMock.post).toHaveBeenCalledTimes(2);

		expect(resolveToken).not.toBeNull();
		resolveToken!({ data: { accessToken: "token-2", expireIn: 7200 } });
		await expect(first).resolves.toBe("token-2");
		await expect(second).resolves.toBe("token-2");
		expect(axiosMock.post).toHaveBeenCalledTimes(2);
	});

	// spec 049: inbound image download + persistence. `parseInboundMessage`'s own shape/marker
	// coverage lives in test/inbound-media.test.ts; these exercise the network round-trip and the
	// per-channel serialization the transport wraps around it.
	describe("inbound image attachments", () => {
		const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

		function setCachedToken(bot: DingTalkBot): void {
			getPrivateApi(bot).tokens.accessToken = "cached-token";
			getPrivateApi(bot).tokens.tokenExpiry = Date.now() / 1000 + 3600;
		}

		function mockDownload(fileBytes: Buffer): void {
			axiosMock.post.mockResolvedValueOnce({ data: { downloadUrl: "https://example.invalid/file" } });
			axiosMock.get.mockResolvedValueOnce({ data: fileBytes });
		}

		it("downloads a picture message and hands its bytes to the ingress as an attachment", async () => {
			const { bot, ingress } = createBot();
			setCachedToken(bot);
			mockDownload(JPEG_BYTES);
			const privateApi = getPrivateApi(bot);

			await privateApi.inbound.onStreamMessage({
				msgtype: "picture",
				senderStaffId: "staff_1",
				senderNick: "Alice",
				conversationId: "conv_dm",
				conversationType: "1",
				content: { downloadCode: "code-1" },
			});
			await flushMicrotasks();

			// The transport only downloads: persisting, sniffing the format and settling the marker
			// are the runtime's (`inbound-images.test.ts`).
			expect(ingress.receive).toHaveBeenCalledWith(
				expect.objectContaining({
					text: "[图片1]",
					attachments: [{ kind: "image", index: 1, data: JPEG_BYTES }],
				}),
			);
			// The credential exchange must name the message's own downloadCode, not a stray value.
			expect(axiosMock.post).toHaveBeenCalledWith(
				expect.stringContaining("/v1.0/robot/messageFiles/download"),
				expect.objectContaining({ downloadCode: "code-1" }),
				expect.anything(),
			);
		});

		it("keeps the rest of the message when one image fails to download", async () => {
			const { bot, ingress } = createBot();
			setCachedToken(bot);
			axiosMock.post.mockResolvedValueOnce({ data: { downloadUrl: "https://example.invalid/file" } });
			axiosMock.get.mockRejectedValueOnce(new Error("network down"));
			const privateApi = getPrivateApi(bot);

			await privateApi.inbound.onStreamMessage({
				msgtype: "picture",
				senderStaffId: "staff_1",
				senderNick: "Alice",
				conversationId: "conv_dm",
				conversationType: "1",
				content: { downloadCode: "code-1" },
			});
			await flushMicrotasks();

			expect(ingress.receive).toHaveBeenCalledWith(expect.objectContaining({ text: "[图片1：接收失败]" }));
			const sent = ingress.receive.mock.calls[0]?.[0];
			expect(sent && "attachments" in sent).toBe(false);
		});

		it("never overtakes a download in the channel's delivery order (spec 049 D3)", async () => {
			const { bot, ingress } = createBot();
			setCachedToken(bot);
			const privateApi = getPrivateApi(bot);

			// The first message's file download hangs until released below; a second, download-free
			// message on the *same* channel arrives while it is still in flight.
			const download: { release?: () => void } = {};
			axiosMock.post.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						download.release = () => resolve({ data: { downloadUrl: "https://example.invalid/file" } });
					}),
			);
			axiosMock.get.mockResolvedValueOnce({ data: JPEG_BYTES });

			const firstMessage = privateApi.inbound.onStreamMessage({
				msgtype: "picture",
				senderStaffId: "staff_1",
				senderNick: "Alice",
				conversationId: "conv_dm",
				conversationType: "1",
				content: { downloadCode: "code-1" },
			});
			await flushMicrotasks();
			expect(ingress.receive).not.toHaveBeenCalled();

			// Fire-and-forget, exactly like the production socket callback (`handleRawMessage`
			// never awaits `onStreamMessage`) — the second message's own ingestion job is chained
			// behind the first's on the same channel, so awaiting it here would itself hang until
			// the first message's download is released below.
			const secondMessage = privateApi.inbound.onStreamMessage({
				text: { content: "second, no image" },
				senderStaffId: "staff_1",
				senderNick: "Alice",
				conversationId: "conv_dm",
				conversationType: "1",
			});
			await flushMicrotasks();

			// Without the per-channel ingestion queue (spec 049 D3), the second message — which
			// needs no download — would already have reached the ingress here.
			expect(ingress.receive).not.toHaveBeenCalled();

			download.release?.();
			await firstMessage;
			await secondMessage;
			await flushMicrotasks();

			expect(ingress.receive).toHaveBeenNthCalledWith(1, expect.objectContaining({ text: "[图片1]" }));
			expect(ingress.receive).toHaveBeenNthCalledWith(2, expect.objectContaining({ text: "second, no image" }));
		});

		it("reports in-flight downloads as pending ingest", async () => {
			const { bot } = createBot();
			setCachedToken(bot);
			const privateApi = getPrivateApi(bot);

			const download: { release?: () => void } = {};
			axiosMock.post.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						download.release = () => resolve({ data: { downloadUrl: "https://example.invalid/file" } });
					}),
			);
			axiosMock.get.mockResolvedValueOnce({ data: JPEG_BYTES });

			const pending = privateApi.inbound.onStreamMessage({
				msgtype: "picture",
				senderStaffId: "staff_1",
				senderNick: "Alice",
				conversationId: "conv_dm",
				conversationType: "1",
				content: { downloadCode: "code-1" },
			});
			await flushMicrotasks();

			expect(bot.hasPendingIngest()).toBe(true);

			download.release?.();
			await pending;
			await flushMicrotasks();

			expect(bot.hasPendingIngest()).toBe(false);
		});
	});

	it("persists conversation metadata, reloads it after a restart, writes only on change or after a failed write", () => {
		const { bot, stateDir } = createBot();
		const privateApi = getPrivateApi(bot);
		const meta = { conversationId: "conv_1", conversationType: "1", senderId: "staff_1" };

		privateApi.conversations.set("dingtalk:dm:staff_1", meta);
		// A fresh store — the next process — routes the channel from disk alone.
		expect(new ConversationMetaStore(stateDir, () => {}).get("dingtalk:dm:staff_1")).toEqual(meta);

		// D17: every inbound message calls set(); an unchanged entry must not rewrite the file.
		const metadataPath = join(stateDir, "dingtalk", "conversations.json");
		writeFileSync(metadataPath, JSON.stringify({ "dingtalk:dm:staff_1": meta, marker: meta }));
		privateApi.conversations.set("dingtalk:dm:staff_1", meta);
		expect(JSON.parse(readFileSync(metadataPath, "utf-8")).marker).toEqual(meta);

		// …but after a failed write, the same value is written again once the disk recovers, or the
		// channel would route only until the next restart.
		const dm2 = { ...meta, senderId: "staff_2" };
		rmSync(metadataPath);
		mkdirSync(join(metadataPath, "blocker"), { recursive: true });
		privateApi.conversations.set("dingtalk:dm:staff_2", dm2);
		rmSync(metadataPath, { recursive: true });
		privateApi.conversations.set("dingtalk:dm:staff_2", dm2);
		expect(new ConversationMetaStore(stateDir, () => {}).get("dingtalk:dm:staff_2")).toEqual(dm2);
	});

	it("sends plain DM and group messages using cached metadata", async () => {
		const { bot } = createBot();
		const privateApi = getPrivateApi(bot);
		getPrivateApi(bot).tokens.accessToken = "cached-token";
		getPrivateApi(bot).tokens.tokenExpiry = Date.now() / 1000 + 3600;
		axiosMock.post.mockResolvedValue({ data: {} });

		privateApi.conversations.set("dingtalk:dm:staff_1", {
			conversationId: "conv_1",
			conversationType: "1",
			senderId: "staff_1",
		});
		await expect(bot.sendPlain("dingtalk:dm:staff_1", "hello")).resolves.toBe(true);
		expect(axiosMock.post).toHaveBeenLastCalledWith(
			expect.stringContaining("/oToMessages/batchSend"),
			expect.objectContaining({
				msgKey: "sampleText",
				userIds: ["staff_1"],
			}),
			expect.any(Object),
		);

		privateApi.conversations.set("dingtalk:group:conv_2", {
			conversationId: "conv_2",
			conversationType: "2",
			senderId: "staff_2",
		});
		await expect(bot.sendPlain("dingtalk:group:conv_2", "# title")).resolves.toBe(true);
		expect(axiosMock.post).toHaveBeenLastCalledWith(
			expect.stringContaining("/groupMessages/send"),
			expect.objectContaining({
				msgKey: "sampleMarkdown",
				openConversationId: "conv_2",
			}),
			expect.any(Object),
		);
	});

	it("opens a progress card with its first snapshot and streams pure isFull frames without append", async () => {
		const { bot } = createBot();
		const privateApi = getPrivateApi(bot);
		getPrivateApi(bot).tokens.accessToken = "cached-token";
		getPrivateApi(bot).tokens.tokenExpiry = Date.now() / 1000 + 3600;
		axiosMock.post.mockResolvedValue({ data: {} });
		axiosMock.put.mockResolvedValue({ data: {} });

		privateApi.conversations.set("dingtalk:dm:staff_1", {
			conversationId: "conv_1",
			conversationType: "1",
			senderId: "staff_1",
		});

		// First progress snapshot goes directly into createAndDeliver — no redundant "正在处理…" flash.
		await expect(bot.replaceCard("dingtalk:dm:staff_1", "- ⏳ 0:02 · 工具 1 次\n- ➜ 读取 a.ts")).resolves.toBe(true);
		expect(axiosMock.post).toHaveBeenCalledWith(
			expect.stringContaining("/card/instances/createAndDeliver"),
			expect.objectContaining({
				cardData: {
					cardParamMap: {
						content: "- ⏳ 0:02 · 工具 1 次\n- ➜ 读取 a.ts",
						sys_full_json_obj: JSON.stringify({ config: { autoLayout: true } }),
					},
				},
			}),
			expect.any(Object),
		);
		expect(axiosMock.put).not.toHaveBeenCalled();

		// Subsequent updates always send pure official `isFull: true` streaming frames.
		await expect(bot.replaceCard("dingtalk:dm:staff_1", "- ⏳ 0:03 · 工具 1 次\n- ✓ 读取 a.ts")).resolves.toBe(true);
		const updateBody = axiosMock.put.mock.calls.at(-1)?.[1] as Record<string, unknown>;
		expect(axiosMock.put).toHaveBeenLastCalledWith(
			expect.stringContaining("/card/streaming"),
			expect.objectContaining({
				content: "- ⏳ 0:03 · 工具 1 次\n- ✓ 读取 a.ts",
				isFull: true,
				isFinalize: false,
				isError: false,
			}),
			expect.any(Object),
		);
		expect(updateBody).not.toHaveProperty("append");
		expect(updateBody).not.toHaveProperty("finished");
		expect(updateBody).not.toHaveProperty("failed");

		// Oversized progress frames (>1KB) are skipped without hitting the API.
		const putsBeforeOversized = axiosMock.put.mock.calls.length;
		await expect(bot.replaceCard("dingtalk:dm:staff_1", "甲".repeat(400))).resolves.toBe(false);
		expect(axiosMock.put.mock.calls).toHaveLength(putsBeforeOversized);

		await expect(bot.finalizeExistingCard("dingtalk:dm:staff_1", "完成 · 工具调用 1 次 · 3 秒")).resolves.toBe(true);
		expect(axiosMock.put).toHaveBeenLastCalledWith(
			expect.stringContaining("/card/streaming"),
			expect.objectContaining({
				content: "完成 · 工具调用 1 次 · 3 秒",
				isFull: true,
				isFinalize: true,
				isError: false,
			}),
			expect.any(Object),
		);
		// finalizeExistingCard never creates a new card once finalized.
		const postsBefore = axiosMock.post.mock.calls.length;
		await expect(bot.finalizeExistingCard("dingtalk:dm:staff_1", "二次收口")).resolves.toBe(false);
		expect(axiosMock.post.mock.calls).toHaveLength(postsBefore);
	});

	it("acks downstream messages and deduplicates repeated deliveries", async () => {
		const { bot } = createBot();
		const socket = createSocketMock(1);
		const privateApi = getPrivateApi(bot);
		privateApi.connection.socket = socket;
		const onStreamMessage = vi.spyOn(privateApi.inbound, "onStreamMessage").mockResolvedValue(undefined as never);

		expect(
			privateApi.inbound.handleRawMessage({
				headers: { messageId: "mid-1" },
				data: JSON.stringify({ msgId: "biz-1", text: { content: "hello" } }),
			}),
		).toEqual({ status: "SUCCESS", message: "OK" });
		expect(socket.sentFrames).toHaveLength(1);
		expect(JSON.parse(socket.sentFrames[0]!)).toEqual({
			code: 200,
			headers: { contentType: "application/json", messageId: "mid-1" },
			message: "OK",
			data: JSON.stringify({ response: { status: "SUCCESS", message: "OK" } }),
		});
		expect(onStreamMessage).toHaveBeenCalledTimes(1);

		privateApi.inbound.handleRawMessage({
			headers: { messageId: "mid-1" },
			data: JSON.stringify({ msgId: "biz-1", text: { content: "hello" } }),
		});
		expect(onStreamMessage).toHaveBeenCalledTimes(1);
	});

	it("coalesces reconnect timers and cancels them on stop", async () => {
		mockGatewayOpen();
		const { bot } = createBot();

		await bot.start();
		expect(axiosMock.post).toHaveBeenCalledWith(
			"https://api.dingtalk.com/v1.0/gateway/connections/open",
			expect.objectContaining({
				clientId: "client-id",
				clientSecret: "client-secret",
				subscriptions: [{ type: "CALLBACK", topic: "/v1.0/im/bot/messages/get" }],
			}),
			expect.objectContaining({
				headers: expect.objectContaining({ Accept: "application/json" }),
				signal: expect.any(AbortSignal),
			}),
		);
		expect(fakeWsState.instances).toHaveLength(1);
		const firstSocket = fakeWsState.instances[0]!;

		firstSocket.emit("close", 1006, Buffer.from("first"));
		firstSocket.emit("close", 1006, Buffer.from("second"));
		await vi.advanceTimersByTimeAsync(1000);
		await flushMicrotasks();
		expect(fakeWsState.instances).toHaveLength(2);

		const secondSocket = fakeWsState.instances[1]!;
		secondSocket.emit("close", 1006, Buffer.from("third"));
		await bot.stop();
		await vi.advanceTimersByTimeAsync(1000);
		await flushMicrotasks();
		expect(fakeWsState.instances).toHaveLength(2);
	});

	it("force-cleans stale sockets before reconnecting", async () => {
		mockGatewayOpen();
		const { bot } = createBot();

		await bot.start();
		const staleSocket = fakeWsState.instances[0]!;
		staleSocket.readyState = 0;
		staleSocket.close.mockImplementation(() => {
			// Simulate a half-open socket that ignores normal close.
		});

		const reconnectPromise = getPrivateApi(bot).connection.doReconnect(true);
		await vi.advanceTimersByTimeAsync(1000);
		await reconnectPromise;

		expect(staleSocket.removeAllListeners).toHaveBeenCalledTimes(1);
		expect(staleSocket.close).toHaveBeenCalledTimes(1);
		expect(staleSocket.terminate).toHaveBeenCalledTimes(1);
		expect(fakeWsState.instances).toHaveLength(2);
	});

	it("absorbs the asynchronous error from closing a connecting socket", async () => {
		mockGatewayOpen();
		let connectingSocket: FakeWsInstance | null = null;
		fakeWsState.onConstruct = (ws) => {
			connectingSocket = ws;
			ws.readyState = 0;
			ws.close.mockImplementation(() => {
				queueMicrotask(() => {
					ws.emit("error", new Error("WebSocket was closed before the connection was established"));
					ws.readyState = 3;
				});
			});
		};

		const { bot } = createBot();
		const startPromise = bot.start();
		await vi.advanceTimersByTimeAsync(11_250);
		await startPromise;

		expect(connectingSocket).not.toBeNull();
		expect(connectingSocket!.close).toHaveBeenCalledTimes(1);
		expect(connectingSocket!.terminate).not.toHaveBeenCalled();
		expect(connectingSocket!.listenerCount("error")).toBe(0);
	});

	it("times out hanging connect attempts and allows a later retry", async () => {
		vi.spyOn(Math, "random").mockReturnValue(0);
		mockGatewayOpen();
		let hangingSocket: FakeWsInstance | null = null;
		fakeWsState.onConstruct = (ws) => {
			hangingSocket = ws;
			ws.readyState = 0;
			ws.close.mockImplementation(() => {
				// Simulate a socket that ignores graceful close until forced.
			});
		};

		const { bot } = createBot();
		const startPromise = bot.start();
		await vi.advanceTimersByTimeAsync(11_250);
		await startPromise;

		expect(hangingSocket).not.toBeNull();
		expect(hangingSocket!.close).toHaveBeenCalledTimes(1);
		expect(hangingSocket!.terminate).toHaveBeenCalledTimes(1);
		expect(fakeWsState.instances).toHaveLength(1);

		fakeWsState.onConstruct = null;
		await vi.advanceTimersByTimeAsync(2_000);
		await flushMicrotasks();
		expect(fakeWsState.instances).toHaveLength(2);
	});

	it("keeps retrying when a close event arrives during the reconnect backoff", async () => {
		vi.spyOn(Math, "random").mockReturnValue(0);
		mockGatewayOpen();
		const { bot } = createBot();

		await bot.start();
		expect(fakeWsState.instances).toHaveLength(1);
		const firstSocket = fakeWsState.instances[0]!;

		// Subsequent attempts fail (socket closes during handshake), forcing the
		// exponential-backoff retry path.
		fakeWsState.onConstruct = (ws) => {
			ws.readyState = 3;
			queueMicrotask(() => ws.emit("close", 1006, Buffer.from("refused")));
		};

		const reconnecting = () => getPrivateApi(bot).connection.isReconnecting;

		// Socket drops -> immediate reconnect after 1s, which fails.
		firstSocket.emit("close", 1006, Buffer.from("drop"));
		await vi.advanceTimersByTimeAsync(1000);
		await flushMicrotasks();
		expect(fakeWsState.instances).toHaveLength(2);

		// The failed attempt scheduled a 0ms retry which then enters the ~2s
		// exponential backoff sleep; let that run so an attempt is genuinely
		// in-flight (isReconnecting=true) and parked in waitForDelay.
		await vi.advanceTimersByTimeAsync(10);
		await flushMicrotasks();
		expect(reconnecting()).toBe(true);

		// A second close event arrives mid-backoff. The old shared-timer code
		// cleared the backoff sleep here, wedging isReconnecting=true forever so
		// the bot never reconnected again.
		firstSocket.emit("close", 1006, Buffer.from("drop-again"));

		// Connectivity is restored; the in-flight attempt must recover on its own.
		fakeWsState.onConstruct = null;

		await vi.advanceTimersByTimeAsync(5000);
		await flushMicrotasks();

		expect(fakeWsState.instances.length).toBeGreaterThan(2);
		expect(reconnecting()).toBe(false);
	});

	it("surfaces gateway HTTP error status without leaking clientSecret", async () => {
		const warnSpy = vi.spyOn(log, "logWarn");
		axiosMock.post.mockRejectedValueOnce({
			isAxiosError: true,
			code: "ERR_BAD_REQUEST",
			message: "Request failed with status code 401",
			response: { status: 401, data: { code: "InvalidClientSecret", message: "bad credentials" } },
		});
		const { bot } = createBot({ clientSecret: "super-secret-value" });
		await bot.start();

		const failedCall = warnSpy.mock.calls.find(([event]) => event === "dingtalk.connect.failed");
		expect(failedCall).toBeDefined();
		const reason = String((failedCall?.[2] as { reason?: string } | undefined)?.reason ?? "");
		expect(reason).toContain("HTTP 401");
		expect(reason).toContain("InvalidClientSecret");
		expect(reason).not.toContain("super-secret-value");
		await bot.stop();
	});

	it("aborts a hanging gateway request on timeout and never opens an orphan websocket", async () => {
		let capturedSignal: AbortSignal | undefined;
		let resolveLate!: (value: unknown) => void;
		axiosMock.post.mockImplementationOnce((_url: string, _body: unknown, config: { signal?: AbortSignal }) => {
			capturedSignal = config.signal;
			return new Promise((resolve) => {
				resolveLate = resolve;
			});
		});

		const { bot } = createBot();
		const startPromise = bot.start();
		await vi.advanceTimersByTimeAsync(10_000);
		await startPromise;

		expect(capturedSignal?.aborted).toBe(true);
		resolveLate({ data: { endpoint: "wss://stream.dingtalk.test/connect", ticket: "late-ticket" } });
		await flushMicrotasks();
		expect(fakeWsState.instances).toHaveLength(0);
		await bot.stop();
	});

	it("handles SYSTEM ping/disconnect, CALLBACK routing, malformed frames, and stale socket closes", async () => {
		mockGatewayOpen();
		const { bot } = createBot();
		const privateApi = getPrivateApi(bot);
		const onStreamMessage = vi.spyOn(privateApi.inbound, "onStreamMessage").mockResolvedValue(undefined as never);

		await bot.start();
		const ws1 = fakeWsState.instances[0]!;

		// SYSTEM ping echoes headers and raw data verbatim.
		const pingHeaders = { topic: "ping", messageId: "ping-1" };
		ws1.emit("message", JSON.stringify({ type: "SYSTEM", headers: pingHeaders, data: '{"t":1}' }));
		expect(JSON.parse(ws1.sentFrames.at(-1)!)).toEqual({
			code: 200,
			headers: pingHeaders,
			message: "OK",
			data: '{"t":1}',
		});

		// Malformed non-JSON frame is safely ignored.
		expect(() => ws1.emit("message", "{not-json")).not.toThrow();

		// CALLBACK robot frame dispatches to inbound handler and ACKs immediately.
		ws1.emit(
			"message",
			JSON.stringify({
				type: "CALLBACK",
				headers: { topic: "/v1.0/im/bot/messages/get", messageId: "cb-1" },
				data: JSON.stringify({ msgId: "m-1", text: { content: "hi" } }),
			}),
		);
		expect(onStreamMessage).toHaveBeenCalledTimes(1);
		expect(JSON.parse(ws1.sentFrames.at(-1)!)).toEqual({
			code: 200,
			headers: { contentType: "application/json", messageId: "cb-1" },
			message: "OK",
			data: JSON.stringify({ response: { status: "SUCCESS", message: "OK" } }),
		});

		// SYSTEM disconnect forces an immediate reconnect.
		ws1.emit("message", JSON.stringify({ type: "SYSTEM", headers: { topic: "disconnect" } }));
		await vi.advanceTimersByTimeAsync(1000);
		await flushMicrotasks();
		expect(fakeWsState.instances).toHaveLength(2);
		const ws2 = fakeWsState.instances[1]!;

		// Delayed close on the old socket must not trigger another reconnect.
		ws1.emit("close", 1006, Buffer.from("stale"));
		await vi.advanceTimersByTimeAsync(2000);
		await flushMicrotasks();
		expect(fakeWsState.instances).toHaveLength(2);
		expect(ws2.readyState).toBe(1);

		await bot.stop();
	});
});

describe("DingTalkBot proactive group messaging and @mentions (spec 077)", () => {
	beforeEach(() => {
		axiosMock.post.mockReset();
		axiosMock.put.mockReset();
		axiosMock.get.mockReset();
		fakeWsState.instances = [];
	});

	it("persists inbound sessionWebhook with 0600 mode, preserves it across webhookless frames, and ignores unauthorized senders", async () => {
		const { bot, stateDir } = createBot({ allowFrom: ["owner_staff"] });
		const { inbound } = getPrivateApi(bot);

		const futureExpiry = Date.now() + 3_600_000;
		await inbound.onStreamMessage({
			msgId: "g1",
			senderStaffId: "owner_staff",
			senderNick: "Owner",
			conversationId: "cid_dev_group",
			conversationType: "2",
			conversationTitle: "研发联调群",
			sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=secret_tok_1",
			sessionWebhookExpiredTime: futureExpiry,
			msgtype: "text",
			text: { content: "hi" },
		});

		const metaPath = join(stateDir, "dingtalk", "conversations.json");
		expect(existsSync(metaPath)).toBe(true);
		expect(statSync(metaPath).mode & 0o777).toBe(0o600);
		expect(bot.listGroupChannels()).toEqual(["dingtalk:group:cid_dev_group"]);

		// A later authorized frame without sessionWebhook preserves the existing webhook.
		await inbound.onStreamMessage({
			msgId: "g2",
			senderStaffId: "owner_staff",
			senderNick: "Owner",
			conversationId: "cid_dev_group",
			conversationType: "2",
			msgtype: "text",
			text: { content: "again" },
		});
		const saved = JSON.parse(readFileSync(metaPath, "utf-8"))["dingtalk:group:cid_dev_group"];
		expect(saved.sessionWebhook).toBe("https://oapi.dingtalk.com/robot/sendBySession?session=secret_tok_1");
		expect(saved.sessionWebhookExpiredTime).toBe(futureExpiry);

		// Unauthorized sender must not overwrite sessionWebhook or register a new group (INV-6).
		await inbound.onStreamMessage({
			msgId: "g3",
			senderStaffId: "intruder",
			senderNick: "Intruder",
			conversationId: "cid_other_group",
			conversationType: "2",
			sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=bad",
			sessionWebhookExpiredTime: futureExpiry,
			msgtype: "text",
			text: { content: "nope" },
		});
		expect(bot.listGroupChannels()).toEqual(["dingtalk:group:cid_dev_group"]);
	});

	it("routes mentions via sessionWebhook first, falls back to standalone AI card without clobbering active turn cards, and falls back to plain message honestly", async () => {
		const { bot } = createBot({ cardTemplateId: "tmpl_card", cardTemplateKey: "content" });
		const { inbound, cards } = getPrivateApi(bot);
		const groupChannelId = "dingtalk:group:cid_team";
		const webhookUrl = "https://oapi.dingtalk.com/robot/sendBySession?session=live_tok";

		await inbound.onStreamMessage({
			msgId: "init-1",
			senderStaffId: "owner_1",
			senderNick: "Owner",
			conversationId: "cid_team",
			conversationType: "2",
			sessionWebhook: webhookUrl,
			sessionWebhookExpiredTime: Date.now() + 3_600_000,
			msgtype: "text",
			text: { content: "hello" },
		});

		// 1. No mentions -> plain groupMessages/send directly.
		axiosMock.post.mockImplementation(async (url: string) => {
			if (url.includes("/v1.0/oauth2/accessToken")) return { data: { accessToken: "tok", expireIn: 7200 } };
			return { data: {} };
		});
		const plainRes = await bot.sendGroupMessage(groupChannelId, { text: "部署完成" });
		expect(plainRes).toEqual({ ok: true, delivery: "plain", mentionsDelivered: true });
		expect(axiosMock.post).toHaveBeenCalledWith(
			"https://api.dingtalk.com/v1.0/robot/groupMessages/send",
			expect.objectContaining({ openConversationId: "cid_team", msgKey: "sampleText" }),
			expect.any(Object),
		);

		// 2. With mentions + fresh sessionWebhook -> sendBySession with @name replaced by @userId.
		axiosMock.post.mockReset();
		axiosMock.post.mockResolvedValueOnce({ data: { errcode: 0, errmsg: "ok" } });
		const webhookRes = await bot.sendGroupMessage(groupChannelId, {
			text: "@张三 预发已就绪，可以联调",
			mentions: [{ userId: "staff_zs", name: "张三" }],
		});
		expect(webhookRes).toEqual({ ok: true, delivery: "session_webhook", mentionsDelivered: true });
		expect(axiosMock.post).toHaveBeenCalledWith(
			webhookUrl,
			{
				msgtype: "text",
				text: { content: "@staff_zs 预发已就绪，可以联调" },
				at: { atUserIds: ["staff_zs"], isAtAll: false },
			},
			expect.any(Object),
		);

		// 3. sessionWebhook HTTP 200 with non-zero errcode -> fallback to standalone AI Card,
		//    preserving an active turn card in CardController (INV-1) and tolerating finalize failure (INV-3).
		axiosMock.post.mockReset();
		axiosMock.put.mockReset();
		axiosMock.post.mockImplementation(async (url: string) => {
			if (url === webhookUrl) return { data: { errcode: 310000, errmsg: "session expired" } };
			if (url.includes("/v1.0/card/instances/createAndDeliver")) return { data: {} };
			return { data: {} };
		});
		// Seed an active turn card first, then verify sendGroupMessage does not replace or delete it.
		await cards.replaceCard(groupChannelId, "- ⏳ 0:02 · 工具 1 次\n- ➜ 检查状态");
		const turnCardBefore = cards.activeCards.get(groupChannelId);
		expect(turnCardBefore).toBeDefined();

		axiosMock.put.mockRejectedValueOnce(new Error("transient finalize timeout"));
		const cardRes = await bot.sendGroupMessage(groupChannelId, {
			text: "预发已就绪",
			mentions: [{ userId: "staff_zs", name: "张三" }],
		});
		expect(cardRes).toEqual({ ok: true, delivery: "card", mentionsDelivered: true });
		expect(cards.activeCards.get(groupChannelId)).toBe(turnCardBefore);

		const cardDeliverCall = axiosMock.post.mock.calls.find(
			(call) =>
				typeof call[0] === "string" &&
				call[0].includes("/v1.0/card/instances/createAndDeliver") &&
				(call[1] as { outTrackId?: string })?.outTrackId?.startsWith("gcard_"),
		);
		expect(cardDeliverCall).toBeDefined();
		const deliverPayload = cardDeliverCall![1] as {
			imGroupOpenDeliverModel: { robotCode: string; atUserIds?: Record<string, string> };
			cardData: { cardParamMap: Record<string, string> };
		};
		expect(deliverPayload.imGroupOpenDeliverModel.atUserIds).toEqual({ staff_zs: "张三" });
		expect(deliverPayload.cardData.cardParamMap.content).toBe('<a atId="staff_zs">张三</a> 预发已就绪');
		// Must NOT fall back to plain after createAndDeliver succeeded (INV-3).
		expect(
			axiosMock.post.mock.calls.some(
				(call) => typeof call[0] === "string" && call[0].includes("/v1.0/robot/groupMessages/send"),
			),
		).toBe(false);

		// 4. Both sessionWebhook and card fail -> honest plain_fallback with readable @name.
		axiosMock.post.mockReset();
		axiosMock.post.mockImplementation(async (url: string) => {
			if (url === webhookUrl) throw new Error("webhook dead");
			if (url.includes("/v1.0/card/instances/createAndDeliver")) throw new Error("card failed");
			if (url.includes("/v1.0/robot/groupMessages/send")) return { data: {} };
			return { data: {} };
		});
		const fallbackRes = await bot.sendGroupMessage(groupChannelId, {
			text: "请开始联调",
			mentions: [{ userId: "staff_zs", name: "张三" }],
		});
		expect(fallbackRes).toEqual({ ok: true, delivery: "plain_fallback", mentionsDelivered: false });
		const plainCall = axiosMock.post.mock.calls.find(
			(call) => typeof call[0] === "string" && call[0].includes("/v1.0/robot/groupMessages/send"),
		);
		expect(plainCall).toBeDefined();
		expect(JSON.parse((plainCall![1] as { msgParam: string }).msgParam)).toEqual({
			content: "@张三 请开始联调",
		});
	});

	it("attaches groupContext (quotedBot and non-bot atUsers) on group inbound messages and omits it on DMs (spec 078)", async () => {
		const { bot, ingress } = createBot();
		const { inbound } = getPrivateApi(bot);

		await inbound.onStreamMessage({
			msgId: "grp-ctx-1",
			senderStaffId: "owner_1",
			senderNick: "Owner",
			conversationId: "cid_team",
			conversationType: "2",
			chatbotUserId: "$:LWCP_v1:$bot",
			atUsers: [
				{ dingtalkId: "$:LWCP_v1:$bot" },
				{ dingtalkId: "$:LWCP_v1:$zs", staffId: "staff_zs" },
				{ dingtalkId: "$:LWCP_v1:$ext" },
			],
			text: {
				content: "@张三 看一下",
				repliedMsg: { senderId: "$:LWCP_v1:$bot", content: { text: "预发已部署" } },
			},
		});

		expect(ingress.receive).toHaveBeenLastCalledWith(
			expect.objectContaining({
				channelId: "dingtalk:group:cid_team",
				groupContext: {
					quotedBot: true,
					otherMentionedUserIds: ["staff_zs"],
					otherMentionCount: 2,
				},
			}),
		);

		await inbound.onStreamMessage({
			msgId: "dm-ctx-1",
			senderStaffId: "owner_1",
			senderNick: "Owner",
			conversationId: "cid_dm",
			conversationType: "1",
			text: { content: "hi" },
		});
		const dmMsg = ingress.receive.mock.calls.at(-1)?.[0];
		expect(dmMsg?.groupContext).toBeUndefined();

		// External member lacking senderStaffId must set senderIdUnmentionable so encrypted IDs never leak.
		await inbound.onStreamMessage({
			msgId: "grp-ext-1",
			senderId: "$:LWCP_v1:$ext_only",
			senderNick: "外部成员",
			conversationId: "cid_team",
			conversationType: "2",
			text: { content: "请问一下" },
		});
		expect(ingress.receive).toHaveBeenLastCalledWith(
			expect.objectContaining({
				channelId: "dingtalk:group:cid_team",
				groupContext: expect.objectContaining({ senderIdUnmentionable: true }),
			}),
		);
	});

	it("manages inbound emoji reactions across DM/group, serializes reply->recall, handles steer/dropped/403, and auto-@mentions via sessionWebhook", async () => {
		const { bot, ingress } = createBot({ cardTemplateId: "tmpl_card", cardTemplateKey: "content" });
		expect(bot.hasCardTemplate).toBe(true);

		const { inbound, tokens } = getPrivateApi(bot);
		tokens.accessToken = "tok";
		tokens.tokenExpiry = Date.now() / 1000 + 3600;

		const groupChannelId = "dingtalk:group:cid_asker";
		const webhookUrl = "https://oapi.dingtalk.com/robot/sendBySession?session=asker_tok";

		// 1. Inbound group message attaches 🤔思考中 and passes msgId as InboundMessage.ref; clearing recalls it.
		let releaseReply!: () => void;
		axiosMock.post.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					releaseReply = () => resolve({ data: { success: true } });
				}),
		);
		await inbound.onStreamMessage({
			msgId: "asker-1",
			senderStaffId: "staff_asker",
			senderNick: "小王",
			conversationId: "cid_asker",
			conversationType: "2",
			sessionWebhook: webhookUrl,
			sessionWebhookExpiredTime: Date.now() + 3_600_000,
			text: { content: "查一下" },
		});
		expect(ingress.receive).toHaveBeenLastCalledWith(expect.objectContaining({ ref: "asker-1" }));
		// Recall queued while reply is in flight must wait for reply to land before calling /emotion/recall.
		axiosMock.post.mockResolvedValueOnce({ data: { success: true } });
		bot.beginTurnReaction(groupChannelId);
		const clearing = bot.endTurnReactions(groupChannelId, "asker-1");
		await flushMicrotasks();
		expect(axiosMock.post).toHaveBeenCalledTimes(1);
		expect(axiosMock.post).toHaveBeenCalledWith(
			"https://api.dingtalk.com/v1.0/robot/emotion/reply",
			expect.objectContaining({
				openMsgId: "asker-1",
				openConversationId: "cid_asker",
				emotionType: 2,
				emotionName: "🤔思考中",
			}),
			expect.any(Object),
		);
		releaseReply();
		await clearing;
		expect(axiosMock.post).toHaveBeenCalledTimes(2);
		expect(axiosMock.post).toHaveBeenLastCalledWith(
			"https://api.dingtalk.com/v1.0/robot/emotion/recall",
			expect.objectContaining({ openMsgId: "asker-1", openConversationId: "cid_asker" }),
			expect.any(Object),
		);

		// 2. Slash control commands skip reactions, while steered messages attach to the active turn and clear with it;
		//    rejected messages clear immediately, and dropped queued refs clear via clearDroppedReactions.
		axiosMock.post.mockReset().mockResolvedValue({ data: { success: true } });
		await inbound.onStreamMessage({
			msgId: "cmd-1",
			senderStaffId: "staff_asker",
			senderNick: "小王",
			conversationId: "cid_dm_1",
			conversationType: "1",
			text: { content: "/status" },
		});
		await flushMicrotasks();
		expect(axiosMock.post).not.toHaveBeenCalled();

		bot.beginTurnReaction("dingtalk:dm:staff_asker");
		ingress.receive.mockResolvedValueOnce({ kind: "replied" });
		await inbound.onStreamMessage({
			msgId: "steer-1",
			senderStaffId: "staff_asker",
			senderNick: "小王",
			conversationId: "cid_dm_1",
			conversationType: "1",
			text: { content: "顺便也看下日志" },
		});
		await flushMicrotasks();
		expect(axiosMock.post).toHaveBeenCalledWith(
			"https://api.dingtalk.com/v1.0/robot/emotion/reply",
			expect.objectContaining({ openMsgId: "steer-1" }),
			expect.any(Object),
		);
		await bot.endTurnReactions("dingtalk:dm:staff_asker", "primary-turn-msg");
		expect(axiosMock.post).toHaveBeenLastCalledWith(
			"https://api.dingtalk.com/v1.0/robot/emotion/recall",
			expect.objectContaining({ openMsgId: "steer-1" }),
			expect.any(Object),
		);

		// Queued message cleared via dropped() and 403 trips the DM-only circuit breaker without affecting groups.
		axiosMock.post.mockReset().mockResolvedValue({ data: { success: true } });
		ingress.receive.mockResolvedValueOnce({ kind: "queued" });
		await inbound.onStreamMessage({
			msgId: "queued-1",
			senderStaffId: "staff_asker",
			senderNick: "小王",
			conversationId: "cid_dm_1",
			conversationType: "1",
			text: { content: "下一件事" },
		});
		await flushMicrotasks();
		await bot.clearDroppedReactions(["queued-1"]);
		expect(axiosMock.post).toHaveBeenLastCalledWith(
			"https://api.dingtalk.com/v1.0/robot/emotion/recall",
			expect.objectContaining({ openMsgId: "queued-1" }),
			expect.any(Object),
		);

		axiosMock.post.mockReset();
		axiosMock.post.mockRejectedValueOnce({
			isAxiosError: true,
			response: { status: 403, data: { code: "Forbidden.AccessDenied" } },
		});
		await inbound.onStreamMessage({
			msgId: "dm-403-1",
			senderStaffId: "staff_asker",
			senderNick: "小王",
			conversationId: "cid_dm_1",
			conversationType: "1",
			text: { content: "触发熔断" },
		});
		await flushMicrotasks();
		expect(axiosMock.post).toHaveBeenCalledTimes(1);
		// Second DM message skips reaction after 403 breaker tripped.
		await inbound.onStreamMessage({
			msgId: "dm-403-2",
			senderStaffId: "staff_asker",
			senderNick: "小王",
			conversationId: "cid_dm_1",
			conversationType: "1",
			text: { content: "已熔断" },
		});
		await flushMicrotasks();
		expect(axiosMock.post).toHaveBeenCalledTimes(1);

		// 3. sendPlain with mentions prefers fresh sessionWebhook, and Markdown titles derive cleanly.
		axiosMock.post.mockReset();
		axiosMock.post.mockResolvedValueOnce({ data: { errcode: 0, errmsg: "ok" } });
		expect(
			await bot.sendPlain(groupChannelId, "已查完", { mentions: [{ userId: "staff_asker", name: "小王" }] }),
		).toBe(true);
		expect(axiosMock.post).toHaveBeenCalledWith(
			webhookUrl,
			{
				msgtype: "text",
				text: { content: "@staff_asker 已查完" },
				at: { atUserIds: ["staff_asker"], isAtAll: false },
			},
			expect.any(Object),
		);

		// Markdown title derivation replaces generic "Bot" on both sessionWebhook and sendPlain.
		axiosMock.post.mockReset();
		axiosMock.post.mockResolvedValueOnce({ data: { errcode: 0, errmsg: "ok" } });
		expect(
			await bot.sendPlain(groupChannelId, "### **预发发布完成**\n- 分支：`main`", {
				mentions: [{ userId: "staff_asker", name: "小王" }],
			}),
		).toBe(true);
		expect(axiosMock.post).toHaveBeenCalledWith(
			webhookUrl,
			expect.objectContaining({
				msgtype: "markdown",
				markdown: expect.objectContaining({ title: "预发发布完成" }),
			}),
			expect.any(Object),
		);

		axiosMock.post.mockReset();
		axiosMock.post.mockResolvedValueOnce({ data: {} });
		expect(await bot.sendPlain(groupChannelId, "```ts\nconst x = 1;\n```\n**排查结论**：连接超时")).toBe(true);
		const mdCall = axiosMock.post.mock.calls[0]?.[1] as { msgKey: string; msgParam: string };
		expect(mdCall.msgKey).toBe("sampleMarkdown");
		expect(JSON.parse(mdCall.msgParam).title).toBe("const x = 1;");

		// Unsupported media (e.g. sticker/card/forward) stays silent in groups but still replies with a hint in DMs.
		axiosMock.post.mockReset();
		axiosMock.post.mockResolvedValue({ data: {} });
		await inbound.onStreamMessage({
			msgId: "unsup-group-1",
			senderStaffId: "staff_asker",
			senderNick: "小王",
			conversationId: "cid_asker",
			conversationType: "2",
			msgtype: "chatRecord",
		});
		expect(axiosMock.post).not.toHaveBeenCalled();

		await inbound.onStreamMessage({
			msgId: "unsup-dm-1",
			senderStaffId: "staff_asker",
			senderNick: "小王",
			conversationId: "cid_dm_unsup",
			conversationType: "1",
			msgtype: "chatRecord",
		});
		expect(axiosMock.post).toHaveBeenCalledWith(
			"https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend",
			expect.objectContaining({ msgKey: "sampleMarkdown" }),
			expect.any(Object),
		);

		// @mention formatters must not corrupt emails, scoped packages, prefix collisions, or single-line Markdown.
		expect(
			formatSessionWebhookMentionText("联系 foo@alice.com 或 `@dev/pkg`", [
				{ userId: "staff_alice", name: "alice" },
				{ userId: "staff_dev", name: "dev" },
			]),
		).toBe("@staff_alice @staff_dev 联系 foo@alice.com 或 `@dev/pkg`");
		expect(
			formatSessionWebhookMentionText("@张三 和 @张 请看", [
				{ userId: "u1", name: "张" },
				{ userId: "u2", name: "张三" },
			]),
		).toBe("@u2 和 @u1 请看");
		expect(
			formatCardMentionText("@张三 和 @张 请看", [
				{ userId: "u1", name: "张" },
				{ userId: "u2", name: "张三" },
			]),
		).toBe('<a atId="u2">张三</a> 和 <a atId="u1">张</a> 请看');
		const singleLineMd = formatSessionWebhookMentionText("## 发布完成", [{ userId: "u1", name: "张三" }]);
		expect(singleLineMd).toBe("@u1\n## 发布完成");
		expect(hasMarkdownSyntax(singleLineMd)).toBe(true);
		expect(
			formatPlainFallbackMentionText("@1234 和 @123", [
				{ userId: "123", name: "甲" },
				{ userId: "1234", name: "乙" },
			]),
		).toBe("@乙 和 @甲");
		expect(deriveMarkdownTitle("修复 `user_auth_service` 故障", "Bot")).toBe("修复 user_auth_service 故障");
		expect(deriveMarkdownTitle("@staff_zs 请查收", "Bot", [{ userId: "staff_zs", name: "张三" }])).toBe(
			"@张三 请查收",
		);
	});
});
