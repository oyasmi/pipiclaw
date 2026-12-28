import { once } from "node:events";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createEmptyUsageTotals } from "../src/usage/totals.js";
import { channelIdOf } from "../src/webapi/ids.js";
import { WebApiServer } from "../src/webapi/server.js";
import { WebApiService } from "../src/webapi/service.js";
import { WebApiStore } from "../src/webapi/store.js";
import { useTempDirs } from "./helpers/fixtures.js";

function parseSseFrames(raw: string): Array<{ event: string; data: Record<string, unknown> }> {
	const frames: Array<{ event: string; data: Record<string, unknown> }> = [];
	for (const block of raw.split("\n\n")) {
		const trimmed = block.trim();
		if (!trimmed || trimmed.startsWith(":")) continue;
		let event = "";
		let dataLine = "";
		for (const line of trimmed.split("\n")) {
			if (line.startsWith("event:")) event = line.slice("event:".length).trim();
			else if (line.startsWith("data:")) dataLine += line.slice("data:".length).trim();
		}
		if (event && dataLine) frames.push({ event, data: JSON.parse(dataLine) as Record<string, unknown> });
	}
	return frames;
}

describe("Web API conversation live event stream (SSE & WebSocket)", () => {
	const tempDir = useTempDirs("pipiclaw-webapi-stream-");
	let app: FastifyInstance | undefined;
	let service: WebApiService | undefined;
	let store: WebApiStore | undefined;
	const sockets: WebSocket[] = [];

	afterEach(async () => {
		for (const ws of sockets.splice(0)) ws.terminate();
		await app?.close();
		app = undefined;
		await service?.shutdown();
		service = undefined;
		await store?.close();
		store = undefined;
	});

	async function setupServer() {
		store = await WebApiStore.open(tempDir());
		service = new WebApiService({ store });
		app = await WebApiServer.build("socket", {
			config: { socket: true, keys: [] },
			service,
			socketPath: "/unused",
			audit: () => undefined,
			maxWebSocketMs: 60_000,
		});
		await app.ready();
		const address = await app.listen({ host: "127.0.0.1", port: 0 });
		const conv = await store.createConversation("local", null);
		return { address, conv, service, store };
	}

	it("streams awaited wake tool calls and text deltas over SSE, suppresses [SILENT] turns, and broadcasts push()", async () => {
		const { address, conv, service } = await setupServer();
		const channelId = channelIdOf(conv.id);

		const abort = new AbortController();
		const res = await fetch(`${address}/v1/conversations/${conv.id}/events`, { signal: abort.signal });
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("text/event-stream");

		const reader = res.body!.getReader();
		const decoder = new TextDecoder();
		let buffer = "";
		const readUntil = async (predicate: (frames: ReturnType<typeof parseSseFrames>) => boolean) => {
			const deadline = Date.now() + 5_000;
			while (Date.now() < deadline) {
				const parsed = parseSseFrames(buffer);
				if (predicate(parsed)) return parsed;
				const next = await Promise.race([
					reader.read(),
					new Promise<never>((_, reject) => setTimeout(() => reject(new Error("SSE timeout")), 2_000)),
				]);
				if (next.done) break;
				buffer += decoder.decode(next.value, { stream: true });
			}
			return parseSseFrames(buffer);
		};

		// 1. Silent awaited wake: only reasoning before silent finish -> zero SSE events, zero stored responses.
		const silentTurn = service.openTurn(
			{ channelId, user: "JOB", text: "[JOB:1] quiet", ts: "1" },
			{ quiet: true, presentation: "awaited" },
		);
		silentTurn.emit({ type: "reasoning.delta", delta: "nothing needs action" });
		silentTurn.emit({ type: "reasoning", text: "nothing needs action" });
		await silentTurn.finish({ kind: "silent", usage: createEmptyUsageTotals() });
		expect(service.responsesOf(conv.id)).toHaveLength(0);

		// 1b. Awaited wake that opens via substantive tool activity and then finishes [SILENT]:
		// legally closes the open stream with response.completed, zero fake final text, zero second response.
		const toolThenSilent = service.openTurn(
			{ channelId, user: "JOB", text: "[JOB:1b] check then silent", ts: "1b" },
			{ quiet: true, presentation: "awaited" },
		);
		toolThenSilent.emit({ type: "tool.start", callId: "cs1", tool: "read", args: { path: "status.txt" } });
		toolThenSilent.emit({ type: "tool.end", callId: "cs1", ok: true, output: "still pending" });
		await toolThenSilent.finish({ kind: "silent", usage: createEmptyUsageTotals() });
		expect(service.responsesOf(conv.id)).toHaveLength(1);
		expect(service.responsesOf(conv.id)[0]!.status).toBe("completed");
		expect(service.responsesOf(conv.id)[0]!.output.some((item) => item.type === "message")).toBe(false);

		// 2. Active awaited wake: tool.start -> tool.end -> text.delta -> answer -> completed.
		const activeTurn = service.openTurn(
			{ channelId, user: "JOB", text: "[JOB:2] pr approved", ts: "2" },
			{ quiet: true, presentation: "awaited" },
		);
		activeTurn.emit({ type: "tool.start", callId: "c1", tool: "bash", args: { command: "echo ok" } });
		activeTurn.emit({ type: "tool.end", callId: "c1", ok: true, output: "ok" });
		activeTurn.emit({ type: "text.delta", delta: "PR 已通过" });
		activeTurn.emit({ type: "answer", text: "PR 已通过。" });
		await activeTurn.finish({ kind: "completed", usage: createEmptyUsageTotals() });

		const afterWake = await readUntil((frames) => frames.filter((f) => f.event === "response.completed").length >= 2);
		expect(afterWake.map((f) => f.event)).toContain("response.mcp_call.in_progress");
		expect(afterWake.map((f) => f.event)).toContain("response.mcp_call.completed");
		expect(afterWake.map((f) => f.event)).toContain("response.output_text.delta");
		expect(afterWake.map((f) => f.event)).toContain("response.completed");
		expect(service.responsesOf(conv.id)).toHaveLength(2);

		// 3. Proactive push() broadcasts completed response to SSE subscribers.
		const wakeRespId = service.responsesOf(conv.id)[1]!.id;
		expect(await service.push(channelId, { text: "任务汇报：全部完成", deliveryId: "d1" })).toBe(true);
		const afterPush = await readUntil((frames) => frames.filter((f) => f.event === "response.completed").length >= 3);
		expect(JSON.stringify(afterPush)).toContain("任务汇报：全部完成");

		abort.abort();
		await reader.cancel().catch(() => undefined);

		// 4. `after=<cursor>` replays responses persisted after `wakeRespId`.
		const replayAbort = new AbortController();
		const replayRes = await fetch(`${address}/v1/conversations/${conv.id}/events?after=${wakeRespId}`, {
			signal: replayAbort.signal,
		});
		expect(replayRes.status).toBe(200);
		const replayReader = replayRes.body!.getReader();
		const chunk = await replayReader.read();
		const replayText = decoder.decode(chunk.value);
		expect(replayText).toContain("任务汇报：全部完成");
		replayAbort.abort();
		await replayReader.cancel().catch(() => undefined);
	});

	it("supports WebSocket conversation.subscribe/unsubscribe and forwards awaited wakes cleanly", async () => {
		const { address, conv, service } = await setupServer();
		const channelId = channelIdOf(conv.id);

		const ws = new WebSocket(`${address.replace("http:", "ws:")}/v1/responses`);
		sockets.push(ws);
		await once(ws, "open");
		const received: Array<Record<string, unknown>> = [];
		const waiters = new Set<() => void>();
		ws.on("message", (raw) => {
			received.push(JSON.parse(raw.toString()) as Record<string, unknown>);
			for (const wake of waiters) wake();
		});
		const until = (check: () => boolean) =>
			new Promise<void>((resolve, reject) => {
				if (check()) return resolve();
				const timer = setTimeout(() => reject(new Error(`WS timeout: ${JSON.stringify(received)}`)), 3_000);
				const wake = () => {
					if (!check()) return;
					clearTimeout(timer);
					waiters.delete(wake);
					resolve();
				};
				waiters.add(wake);
			});

		ws.send(JSON.stringify({ type: "conversation.subscribe", conversation: conv.id }));
		await until(() => received.some((m) => m.type === "conversation.subscribed" && m.conversation === conv.id));

		const wakeTurn = service.openTurn(
			{ channelId, user: "JOB", text: "[JOB:3] done", ts: "3" },
			{ quiet: true, presentation: "awaited" },
		);
		wakeTurn.emit({ type: "text.delta", delta: "实时流式唤醒" });
		wakeTurn.emit({ type: "answer", text: "实时流式唤醒" });
		await wakeTurn.finish({ kind: "completed", usage: createEmptyUsageTotals() });

		await until(() => received.some((m) => m.type === "response.completed"));
		expect(received.some((m) => m.type === "response.output_text.delta")).toBe(true);

		ws.send(JSON.stringify({ type: "conversation.unsubscribe", conversation: conv.id }));
		await until(() => received.some((m) => m.type === "conversation.unsubscribed"));

		const countBefore = received.length;
		await service.push(channelId, { text: "退订后不该收到" });
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect(received.length).toBe(countBefore);
	});

	it("preserves response.created/in_progress and deduplicates when WS conversation.subscribe and SSE coexist with response.create and HTTP stream", async () => {
		const { address, conv, service } = await setupServer();
		const channelId = channelIdOf(conv.id);

		service.setIngress({
			receive: async (msg) => {
				if (msg.text === "/fast") {
					await service.push(msg.channelId, { text: "即时命令回复", ref: msg.ref });
					return { kind: "replied" };
				}
				const turn = service.openTurn(
					{ channelId: msg.channelId, user: msg.user, text: msg.text, ref: msg.ref, ts: msg.ts },
					{ quiet: false },
				);
				queueMicrotask(async () => {
					turn.emit({ type: "text.delta", delta: `echo:${msg.text}` });
					turn.emit({ type: "answer", text: `echo:${msg.text}` });
					await turn.finish({ kind: "completed", usage: createEmptyUsageTotals() });
				});
				return { kind: "started" };
			},
			steer: async () => ({ kind: "rejected", code: "response_not_active" }),
			cancel: async () => undefined,
			cancelTurn: async () => false,
			dropQueued: () => false,
			closeChannel: async () => "closed",
		});

		// Open two concurrent SSE subscribers on the same conversation.
		const openSse = async () => {
			const abort = new AbortController();
			const res = await fetch(`${address}/v1/conversations/${conv.id}/events`, { signal: abort.signal });
			expect(res.status).toBe(200);
			const reader = res.body!.getReader();
			const decoder = new TextDecoder();
			let buf = "";
			const pump = (async () => {
				try {
					while (true) {
						const { value, done } = await reader.read();
						if (done) break;
						buf += decoder.decode(value, { stream: true });
					}
				} catch {
					// aborted during cleanup
				}
			})();
			return {
				frames: () => parseSseFrames(buf),
				close: async () => {
					abort.abort();
					await reader.cancel().catch(() => undefined);
					await pump;
				},
			};
		};
		const sse1 = await openSse();
		const sse2 = await openSse();

		// Open a WebSocket that ALSO subscribes to the conversation before calling response.create.
		const ws = new WebSocket(`${address.replace("http:", "ws:")}/v1/responses`);
		sockets.push(ws);
		await once(ws, "open");
		const wsReceived: Array<Record<string, unknown>> = [];
		const waiters = new Set<() => void>();
		ws.on("message", (raw) => {
			wsReceived.push(JSON.parse(raw.toString()) as Record<string, unknown>);
			for (const wake of waiters) wake();
		});
		const waitWs = (check: () => boolean) =>
			new Promise<void>((resolve, reject) => {
				if (check()) return resolve();
				const timer = setTimeout(() => reject(new Error(`WS timeout: ${JSON.stringify(wsReceived)}`)), 3_000);
				const wake = () => {
					if (!check()) return;
					clearTimeout(timer);
					waiters.delete(wake);
					resolve();
				};
				waiters.add(wake);
			});

		try {
			ws.send(JSON.stringify({ type: "conversation.subscribe", conversation: conv.id }));
			await waitWs(() => wsReceived.some((m) => m.type === "conversation.subscribed"));

			// 1. Normal async turn via WS response.create (with stream_id).
			ws.send(
				JSON.stringify({
					type: "response.create",
					model: "pipiclaw",
					conversation: conv.id,
					input: "hello-ws",
					stream_id: "lane1",
				}),
			);
			await waitWs(() => wsReceived.filter((m) => m.type === "response.completed").length >= 1);

			// 2. Fast synchronous command reply (`result.kind === "replied"`) via WS response.create.
			ws.send(
				JSON.stringify({
					type: "response.create",
					model: "pipiclaw",
					conversation: conv.id,
					input: "/fast",
					stream_id: "lane1",
				}),
			);
			await waitWs(() => wsReceived.filter((m) => m.type === "response.completed").length >= 2);

			// WS received response.created + response.in_progress + response.completed for BOTH responses,
			// each tagged with stream_id="lane1" and with ZERO duplicates from conversation.subscribe.
			const wsCreated = wsReceived.filter((m) => m.type === "response.created");
			const wsInProgress = wsReceived.filter((m) => m.type === "response.in_progress");
			const wsCompleted = wsReceived.filter((m) => m.type === "response.completed");
			expect(wsCreated).toHaveLength(2);
			expect(wsInProgress).toHaveLength(2);
			expect(wsCompleted).toHaveLength(2);
			expect(wsCreated.every((m) => m.stream_id === "lane1")).toBe(true);

			// 3. HTTP POST /v1/responses with stream: true while both SSE subscribers are connected.
			const httpRes = await fetch(`${address}/v1/responses`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ model: "pipiclaw", conversation: conv.id, input: "hello-http", stream: true }),
			});
			expect(httpRes.status).toBe(200);
			const httpFrames = parseSseFrames(await httpRes.text());
			expect(httpFrames[0]?.event).toBe("response.created");
			expect(httpFrames[1]?.event).toBe("response.in_progress");
			expect(httpFrames.at(-1)?.event).toBe("response.completed");

			// 4. Synthetic awaited wake while BOTH SSE subscribers are attached: neither subscriber
			// drains initial events before the other attaches.
			const wakeTurn = service.openTurn(
				{ channelId, user: "JOB", text: "[JOB:multi] done", ts: "9" },
				{ quiet: true, presentation: "awaited" },
			);
			wakeTurn.emit({ type: "text.delta", delta: "wake-multi" });
			wakeTurn.emit({ type: "answer", text: "wake-multi" });
			await wakeTurn.finish({ kind: "completed", usage: createEmptyUsageTotals() });

			// Wait briefly for SSE frames to flush to both readers.
			const deadline = Date.now() + 2_000;
			while (Date.now() < deadline && sse2.frames().filter((f) => f.event === "response.completed").length < 4) {
				await new Promise((r) => setTimeout(r, 20));
			}

			// Both SSE subscribers observed response.created & response.completed for all 4 responses!
			for (const sse of [sse1, sse2]) {
				const frames = sse.frames();
				expect(frames.filter((f) => f.event === "response.created")).toHaveLength(4);
				expect(frames.filter((f) => f.event === "response.in_progress")).toHaveLength(4);
				expect(frames.filter((f) => f.event === "response.completed")).toHaveLength(4);
			}
		} finally {
			await sse1.close();
			await sse2.close();
		}
	});

	it("A5: matches live terminal rules on replay (completed/failed/incomplete/cancelled/active) and broadcasts proactive push only on first commit", async () => {
		const { address, conv, service, store } = await setupServer();
		const channelId = channelIdOf(conv.id);

		// Anchor response for `?after=...` cursor.
		expect(await service.push(channelId, { text: "anchor", deliveryId: "anchor" })).toBe(true);
		const anchorId = service.responsesOf(conv.id)[0]!.id;

		// Persist one record of each status after anchor:
		// 1. failed (with error details)
		await store.saveResponse({
			id: "resp_failed_1",
			conversation_id: conv.id,
			owner: conv.owner,
			status: "failed",
			created_at: 2,
			completed_at: 2,
			previous_response_id: anchorId,
			background: false,
			metadata: null,
			input_items: [],
			output: [],
			usage: null,
			error: { code: "server_error", message: "provider boom" },
			incomplete_details: null,
		});
		// 2. incomplete (steered)
		await store.saveResponse({
			id: "resp_incomplete_1",
			conversation_id: conv.id,
			owner: conv.owner,
			status: "incomplete",
			created_at: 3,
			completed_at: 3,
			previous_response_id: "resp_failed_1",
			background: false,
			metadata: null,
			input_items: [],
			output: [],
			usage: null,
			error: null,
			incomplete_details: { reason: "steered" },
		});
		// 3. cancelled (must NOT synthesize any terminal event)
		await store.saveResponse({
			id: "resp_cancelled_1",
			conversation_id: conv.id,
			owner: conv.owner,
			status: "cancelled",
			created_at: 4,
			completed_at: null,
			previous_response_id: "resp_incomplete_1",
			background: false,
			metadata: null,
			input_items: [],
			output: [],
			usage: null,
			error: null,
			incomplete_details: null,
		});
		// 4. active in_progress stored record (not yet finished; must NOT synthesize terminal)
		await store.saveResponse({
			id: "resp_running_1",
			conversation_id: conv.id,
			owner: conv.owner,
			status: "in_progress",
			created_at: 5,
			completed_at: null,
			previous_response_id: "resp_cancelled_1",
			background: false,
			metadata: null,
			input_items: [],
			output: [],
			usage: null,
			error: null,
			incomplete_details: null,
		});
		// 5. completed proactive push
		expect(await service.push(channelId, { text: "final notice", deliveryId: "notice-1" })).toBe(true);
		const noticeRecord = service.responsesOf(conv.id).find((r) => r.previous_response_id === "resp_running_1")!;
		expect(noticeRecord).toBeDefined();

		// Replay via SSE with `?after=anchorId` while also capturing live broadcasts afterwards.
		const abort = new AbortController();
		const res = await fetch(`${address}/v1/conversations/${conv.id}/events?after=${anchorId}`, {
			signal: abort.signal,
		});
		expect(res.status).toBe(200);
		const reader = res.body!.getReader();
		const decoder = new TextDecoder();
		let buf = "";
		const readUntil = async (pred: (frames: ReturnType<typeof parseSseFrames>) => boolean) => {
			const deadline = Date.now() + 3_000;
			while (Date.now() < deadline) {
				const parsed = parseSseFrames(buf);
				if (pred(parsed)) return parsed;
				const next = await Promise.race([
					reader.read(),
					new Promise<never>((_, reject) => setTimeout(() => reject(new Error("SSE replay timeout")), 1_500)),
				]);
				if (next.done) break;
				buf += decoder.decode(next.value, { stream: true });
			}
			return parseSseFrames(buf);
		};

		try {
			const replayed = await readUntil((frames) => frames.some((f) => f.event === "response.completed"));
			const replayedResponseIds = replayed
				.map((f) => (f.data.response as { id?: string } | undefined)?.id)
				.filter((id): id is string => typeof id === "string");
			// Failed record emits error + response.failed (NEVER response.completed).
			expect(
				replayed.some(
					(f) => f.event === "response.failed" && (f.data.response as { id?: string })?.id === "resp_failed_1",
				),
			).toBe(true);
			expect(replayed.some((f) => f.event === "error" && f.data.message === "provider boom")).toBe(true);
			expect(
				replayed.some(
					(f) => f.event === "response.completed" && (f.data.response as { id?: string })?.id === "resp_failed_1",
				),
			).toBe(false);
			// Incomplete record emits response.incomplete preserving incomplete_details.
			expect(
				replayed.some(
					(f) =>
						f.event === "response.incomplete" &&
						(f.data.response as { id?: string; incomplete_details?: { reason?: string } })?.id ===
							"resp_incomplete_1" &&
						(f.data.response as { incomplete_details?: { reason?: string } })?.incomplete_details?.reason ===
							"steered",
				),
			).toBe(true);
			// Cancelled and in_progress records synthesize ZERO events in replay.
			expect(replayedResponseIds).not.toContain("resp_cancelled_1");
			expect(replayedResponseIds).not.toContain("resp_running_1");
			// Completed notice appears with response.completed and committed previous_response_id.
			const completedFrame = replayed.find((f) => f.event === "response.completed");
			expect((completedFrame?.data.response as { id?: string; previous_response_id?: string })?.id).toBe(
				noticeRecord.id,
			);
			expect((completedFrame?.data.response as { previous_response_id?: string })?.previous_response_id).toBe(
				"resp_running_1",
			);

			// Now test live proactive push deduplication (serial, concurrent, write failure -> retry).
			const framesBeforeDup = replayed.length;
			// Duplicate serial push returns true without re-broadcasting.
			expect(await service.push(channelId, { text: "final notice", deliveryId: "notice-1" })).toBe(true);

			// Inject a write failure for deliveryId="notice-2": must return false and broadcast nothing;
			// then concurrent retries after recovery must broadcast EXACTLY ONCE with committed previous_response_id.
			const appender = (store as unknown as { appender: { appendStrict: (entry: unknown) => Promise<void> } })
				.appender;
			const realAppend = appender.appendStrict.bind(appender);
			let failOnce = true;
			appender.appendStrict = async (entry) => {
				if (failOnce) {
					failOnce = false;
					throw new Error("EIO");
				}
				await realAppend(entry);
			};
			expect(await service.push(channelId, { text: "second notice", deliveryId: "notice-2" })).toBe(false);

			const [r1, r2] = await Promise.all([
				service.push(channelId, { text: "second notice", deliveryId: "notice-2" }),
				service.push(channelId, { text: "second notice", deliveryId: "notice-2" }),
			]);
			expect([r1, r2]).toEqual([true, true]);

			await readUntil((frames) => frames.filter((f) => f.event === "response.completed").length >= 2);
			// Wait briefly to confirm no duplicate broadcast arrives.
			await new Promise((r) => setTimeout(r, 60));
			const finalFrames = parseSseFrames(buf);
			const newCompleted = finalFrames.slice(framesBeforeDup).filter((f) => f.event === "response.completed");
			expect(newCompleted).toHaveLength(1);
			expect((newCompleted[0]!.data.response as { previous_response_id?: string }).previous_response_id).toBe(
				noticeRecord.id,
			);
		} finally {
			abort.abort();
			await reader.cancel().catch(() => undefined);
		}
	});

	it("catches up late subscribers on in-progress stream-mode responses after markStreamConsumed()", async () => {
		const { conv, service } = await setupServer();
		const channelId = channelIdOf(conv.id);

		// Open a live awaited turn (stream mode + markStreamConsumed after initial publish).
		const turn = service.openTurn(
			{ channelId, user: "JOB", text: "mid-stream catchup", ts: "catchup" },
			{ quiet: true, presentation: "awaited" },
		);
		turn.emit({ type: "tool.start", callId: "tc_1", tool: "read", args: { path: "README.md" } });
		turn.emit({ type: "reasoning.delta", delta: "正在思考…" });
		turn.emit({ type: "text.delta", delta: "前半段正文" });

		// HTTP `responsesOf()` also reflects active streaming reasoning/text instead of blank shells.
		const liveResponses = service.responsesOf(conv.id);
		expect(JSON.stringify(liveResponses[0]?.output)).toContain("正在思考…");
		expect(JSON.stringify(liveResponses[0]?.output)).toContain("前半段正文");

		// Late subscriber attaches mid-turn (simulating page reload or laptop lid-open reconnect).
		const received: Array<{ type: string; item?: Record<string, unknown>; delta?: string }> = [];
		const unsub = service.conversationStream.subscribe(conv.id, {
			onEvent: (event) => {
				received.push(event as unknown as { type: string; item?: Record<string, unknown>; delta?: string });
			},
		});
		try {
			// Immediately caught up with status + tool + streaming reasoning + streaming message.
			expect(received.some((e) => e.type === "response.in_progress")).toBe(true);
			const caughtUpMsg = received.find(
				(e) => e.type === "response.output_item.added" && e.item?.type === "message",
			);
			expect(JSON.stringify(caughtUpMsg?.item)).toContain("前半段正文");
			const caughtUpTool = received.find(
				(e) => e.type === "response.output_item.added" && e.item?.type === "mcp_call",
			);
			expect(caughtUpTool).toBeDefined();

			// Subsequent live deltas arrive seamlessly after catch-up without duplicates.
			turn.emit({ type: "text.delta", delta: "后半段正文" });
			turn.emit({ type: "tool.end", callId: "tc_1", ok: true, output: "ok" });
			turn.emit({ type: "answer", text: "前半段正文后半段正文" });
			await turn.finish({ kind: "completed", usage: createEmptyUsageTotals() });

			const deltas = received.filter((e) => e.type === "response.output_text.delta").map((e) => e.delta);
			expect(deltas).toEqual(["后半段正文"]);
			expect(received.some((e) => e.type === "response.completed")).toBe(true);
		} finally {
			unsub();
		}
	});
});
