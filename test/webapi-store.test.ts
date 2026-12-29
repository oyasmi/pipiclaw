import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { LOCAL_PRINCIPAL } from "../src/webapi/auth.js";
import type { ResponseRecord } from "../src/webapi/response-record.js";
import { WebApiService } from "../src/webapi/service.js";
import { WebApiStore } from "../src/webapi/store.js";
import { useTempDirs } from "./helpers/fixtures.js";

const record = (id: string, conversation: string, status: ResponseRecord["status"]): ResponseRecord => ({
	id,
	conversation_id: conversation,
	owner: "ci",
	status,
	created_at: 1,
	completed_at: null,
	previous_response_id: null,
	background: false,
	metadata: null,
	input_items: [],
	output: [],
	usage: null,
	error: null,
	incomplete_details: null,
});

describe("webapi store", () => {
	const tempDir = useTempDirs();

	it("keeps the last snapshot per response, fails unfinished ones once after a restart, and survives a torn line", async () => {
		const dir = tempDir();
		const conv = `conv_${"a".repeat(32)}`;
		const first = await WebApiStore.open(dir);
		await first.createConversation("ci", null, conv);
		await first.saveResponse(record("resp_1", conv, "in_progress"));
		await first.saveResponse({ ...record("resp_1", conv, "completed"), instructions: "ok" });
		await first.saveResponse(record("resp_2", conv, "in_progress"));
		const standalone = {
			...record("resp_standalone", `conv_${"b".repeat(32)}`, "in_progress"),
			request_scoped: true,
			store: true,
		};
		await first.saveResponse(standalone);
		await first.saveResponse({ ...standalone, id: "resp_private", store: false });
		expect(first.getResponse("resp_private")).toBeUndefined();
		await first.close();
		// A crash mid-write leaves a partial last line.
		appendFileSync(join(dir, "conversations", conv, "responses.jsonl"), '{"id":"resp_3","conv');

		const second = await WebApiStore.open(dir);
		expect(second.listResponses(conv).map((r) => [r.id, r.status])).toEqual([
			["resp_1", "completed"],
			["resp_2", "failed"],
		]);
		expect(second.getResponse("resp_2")?.error?.message).toMatch(/重启/);
		expect(second.latestResponseId(conv)).toBe("resp_2");
		expect(second.getResponse("resp_standalone")?.status).toBe("failed");
		expect(second.getConversation(standalone.conversation_id)).toBeUndefined();
		expect(second.getResponse("resp_private")).toBeUndefined();
		await second.close();

		// The failure was persisted: a third start neither changes nor re-appends it.
		const third = await WebApiStore.open(dir);
		expect(third.getResponse("resp_2")?.status).toBe("failed");
		expect(third.getResponse("resp_2")?.error?.message).toMatch(/重启/);
		await third.close();
		expect(existsSync(join(dir, "responses.jsonl"))).toBe(false);
		const lines = readFileSync(join(dir, "conversations", conv, "responses.jsonl"), "utf-8").split("\n");
		expect(lines.filter((line) => line.includes('"resp_2"') && line.includes('"failed"'))).toHaveLength(1);

		// A single-reopen snapshot past the appender's default 8 MiB bound round-trips intact.
		const largeConv = `conv_${"e".repeat(32)}`;
		const largeDir = tempDir();
		const largeStore = await WebApiStore.open(largeDir);
		await largeStore.createConversation("ci", null, largeConv);
		const large = "x".repeat(8 * 1024 * 1024 + 4096);
		await largeStore.saveResponse({ ...record("resp_large", largeConv, "completed"), instructions: large });
		await largeStore.close();
		const reopenedLarge = await WebApiStore.open(largeDir);
		expect(reopenedLarge.getResponse("resp_large")?.instructions).toHaveLength(large.length);
		await reopenedLarge.close();
	});

	it("commits proactive completed responses only after append succeeds and deduplicates retries by id", async () => {
		const dir = tempDir();
		const conv = `conv_${"c".repeat(32)}`;
		const store = await WebApiStore.open(dir);
		await store.createConversation("ci", null, conv);

		const appender = (store as unknown as { appender: { appendStrict: (entry: unknown) => Promise<void> } }).appender;
		const realAppend = appender.appendStrict.bind(appender);
		let failNext = true;
		appender.appendStrict = async (entry) => {
			if (failNext) {
				failNext = false;
				throw new Error("ENOSPC");
			}
			await realAppend(entry);
		};

		const notice = { ...record("resp_notice_1", conv, "completed"), completed_at: 2 };
		await expect(store.persistCompletedResponse(notice)).resolves.toEqual({ status: "failed" });
		expect(store.getResponse("resp_notice_1")).toBeUndefined();
		expect(store.listResponses(conv)).toEqual([]);

		// Retry after fault clears commits once; serial & concurrent retries with the same id are deduplicated.
		const [firstCommit, concurrentDup] = await Promise.all([
			store.persistCompletedResponse(notice),
			store.persistCompletedResponse(notice),
		]);
		expect(firstCommit.status).toBe("committed");
		if (firstCommit.status === "committed") {
			expect(firstCommit.record.previous_response_id).toBeNull();
		}
		expect(concurrentDup.status).toBe("duplicate");

		// A second notice sees the committed previous_response_id of the first notice inside the serialized queue.
		const notice2 = { ...record("resp_notice_2", conv, "completed"), completed_at: 3 };
		const secondCommit = await store.persistCompletedResponse(notice2);
		expect(secondCommit.status).toBe("committed");
		if (secondCommit.status === "committed") {
			expect(secondCommit.record.previous_response_id).toBe("resp_notice_1");
		}

		await expect(store.persistCompletedResponse(notice)).resolves.toMatchObject({ status: "duplicate" });
		expect(store.listResponses(conv).map((r) => r.id)).toEqual(["resp_notice_1", "resp_notice_2"]);
		await store.close();

		const reopened = await WebApiStore.open(dir);
		expect(reopened.listResponses(conv).map((r) => r.id)).toEqual(["resp_notice_1", "resp_notice_2"]);
		await expect(reopened.persistCompletedResponse(notice)).resolves.toMatchObject({ status: "duplicate" });
		await reopened.close();
		const diskLines = readFileSync(join(dir, "conversations", conv, "responses.jsonl"), "utf-8")
			.trim()
			.split("\n")
			.filter(Boolean);
		expect(diskLines).toHaveLength(2);
	});

	it("streams multi-byte snapshots across small chunks and fails loud on non-ENOENT read errors", async () => {
		const dir = tempDir();
		const conv = `conv_${"d".repeat(32)}`;
		const first = await WebApiStore.open(dir);
		await first.createConversation("ci", null, conv);
		await first.saveResponse({
			...record("resp_utf8", conv, "completed"),
			instructions: "你好世界🚀跨分块边界测试".repeat(10),
		});
		await first.close();
		// Append a partial torn tail without a trailing newline.
		appendFileSync(join(dir, "conversations", conv, "responses.jsonl"), '{"id":"resp_torn"');

		// 17-byte chunk size guarantees multi-byte UTF-8 characters split across chunks.
		const reopened = await WebApiStore.open(dir, { readChunkBytes: 17 });
		expect(reopened.getResponse("resp_utf8")?.instructions).toBe("你好世界🚀跨分块边界测试".repeat(10));
		await reopened.close();
		expect(readFileSync(join(dir, "conversations", conv, "responses.jsonl"), "utf-8").endsWith("\n")).toBe(true);

		// Replace responses.jsonl with a directory to force EISDIR: must throw instead of silently returning empty.
		const responsesPath = join(dir, "conversations", conv, "responses.jsonl");
		rmSync(responsesPath);
		mkdirSync(responsesPath);
		await expect(WebApiStore.open(dir)).rejects.toThrow(/EISDIR/);
	});

	it("atomically replaces conversation responses for rewind/fork and persists across reopen", async () => {
		const dir = tempDir();
		const conv = `conv_${"f".repeat(32)}`;
		const store = await WebApiStore.open(dir);
		await store.createConversation("ci", null, conv);
		const r1 = { ...record("resp_1", conv, "completed"), completed_at: 10 };
		const r2 = { ...record("resp_2", conv, "completed"), previous_response_id: "resp_1", completed_at: 20 };
		const r3 = { ...record("resp_3", conv, "completed"), previous_response_id: "resp_2", completed_at: 30 };
		await store.saveResponse(r1);
		await store.saveResponse(r2);
		await store.saveResponse(r3);

		const removed = await store.replaceConversationResponses(conv, [r1]);
		expect(removed.map((r) => r.id)).toEqual(["resp_2", "resp_3"]);
		expect(store.listResponses(conv).map((r) => r.id)).toEqual(["resp_1"]);
		expect(store.getResponse("resp_2")).toBeUndefined();
		expect(store.latestResponseId(conv)).toBe("resp_1");
		await store.close();

		const reopened = await WebApiStore.open(dir);
		expect(reopened.listResponses(conv).map((r) => r.id)).toEqual(["resp_1"]);
		expect(reopened.getResponse("resp_2")).toBeUndefined();
		await reopened.close();
	});

	it("compacts duplicate conversation snapshots at runtime threshold and on reload", async () => {
		const dir = tempDir();
		const conv = `conv_${"1".repeat(32)}`;
		const responsesPath = join(dir, "conversations", conv, "responses.jsonl");
		const store = await WebApiStore.open(dir, { compactionStaleThreshold: 4 });
		await store.createConversation("ci", null, conv);

		for (let i = 1; i <= 3; i++) {
			await store.saveResponse(record(`resp_${i}`, conv, "in_progress"));
			await store.saveResponse({ ...record(`resp_${i}`, conv, "completed"), completed_at: i });
		}
		// 3 turns = 6 lines on disk before hitting threshold 4.
		const beforeCompact = readFileSync(responsesPath, "utf-8").trim().split("\n");
		expect(beforeCompact).toHaveLength(6);

		// 4th turn reaches staleLines=4 >= max(4, ceil(4/2)) -> atomic rewrite down to 4 lines.
		await store.saveResponse(record("resp_4", conv, "in_progress"));
		await store.saveResponse({ ...record("resp_4", conv, "completed"), completed_at: 4 });
		const afterFirstCompact = readFileSync(responsesPath, "utf-8").trim().split("\n");
		expect(afterFirstCompact).toHaveLength(4);

		// 4 more turns reach staleLines=4 >= max(4, ceil(8/2)) -> second compaction down to 8 lines.
		for (let i = 5; i <= 8; i++) {
			await store.saveResponse(record(`resp_${i}`, conv, "in_progress"));
			await store.saveResponse({ ...record(`resp_${i}`, conv, "completed"), completed_at: i });
		}
		const afterSecondCompact = readFileSync(responsesPath, "utf-8").trim().split("\n");
		expect(afterSecondCompact).toHaveLength(8);

		// Write 1 more duplicate turn (below threshold), close, and verify load() compacts it.
		await store.saveResponse(record("resp_9", conv, "in_progress"));
		await store.saveResponse({ ...record("resp_9", conv, "completed"), completed_at: 9 });
		await store.close();
		expect(readFileSync(responsesPath, "utf-8").trim().split("\n")).toHaveLength(10);

		const reopened = await WebApiStore.open(dir);
		expect(reopened.listResponses(conv)).toHaveLength(9);
		expect(readFileSync(responsesPath, "utf-8").trim().split("\n")).toHaveLength(9);
		await reopened.close();
	});

	it("prunes expired/excess standalone responses while protecting context_parent chains and non-terminal entries", async () => {
		const dir = tempDir();
		let now = 100;
		const store = await WebApiStore.open(dir, {
			maxStandaloneResponses: 3,
			standaloneRetentionSeconds: 100,
			now: () => now,
		});
		const standaloneRec = (
			id: string,
			status: ResponseRecord["status"],
			ts: number,
			extra: Partial<ResponseRecord> = {},
		): ResponseRecord => ({
			...record(id, `conv_${id}`, status),
			request_scoped: true,
			store: true,
			created_at: ts,
			completed_at: status === "completed" ? ts : null,
			...extra,
		});

		// t=100: create base records and an active in-progress standalone request.
		await store.saveResponse(standaloneRec("r_old_unlinked", "completed", 100));
		await store.saveResponse(standaloneRec("r_active", "in_progress", 100));
		await store.saveResponse(standaloneRec("r1", "completed", 100));
		await store.saveResponse(standaloneRec("r_base", "completed", 100));

		// t=140: extend r1 -> r2 and r_base -> r_cont (self-contained continuation); r_old_unlinked ages out by count.
		now = 140;
		await store.saveResponse(standaloneRec("r2", "completed", 140, { context_parent: "r1" }));
		await store.saveResponse(
			standaloneRec("r_cont", "completed", 140, {
				context_parent: "r_base",
				continuation: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
			}),
		);
		expect(store.getResponse("r_old_unlinked")).toBeUndefined();

		// t=210 (cutoff=110): r1 and r_base are now past retention; r3 protects r2 -> r1, while r_child stops at r_cont.
		now = 210;
		await store.saveResponse(standaloneRec("r3", "completed", 210, { context_parent: "r2" }));
		await store.saveResponse(standaloneRec("r_child", "completed", 210, { context_parent: "r_cont" }));
		await store.saveResponse(standaloneRec("r_mid", "completed", 210));

		expect(store.getResponse("r_active")?.status).toBe("in_progress");
		expect(store.getResponse("r3")?.status).toBe("completed");
		expect(store.getResponse("r2")?.status).toBe("completed");
		expect(store.getResponse("r1")?.status).toBe("completed");
		expect(store.getResponse("r_child")?.status).toBe("completed");
		expect(store.getResponse("r_cont")?.status).toBe("completed");
		expect(store.getResponse("r_mid")?.status).toBe("completed");
		expect(store.getResponse("r_base")).toBeUndefined();

		await store.close();
		const standaloneLines = readFileSync(join(dir, "standalone.jsonl"), "utf-8").trim().split("\n");
		expect(standaloneLines).toHaveLength(7);

		// Advance clock past retention for all completed records and reopen: load() prunes them and their chains.
		now = 400;
		const reopened = await WebApiStore.open(dir, {
			maxStandaloneResponses: 3,
			standaloneRetentionSeconds: 100,
			now: () => now,
		});
		// r_active is marked failed at now=400, so only r_active remains within retention.
		expect(reopened.getResponse("r_active")?.status).toBe("failed");
		expect(reopened.getResponse("r3")).toBeUndefined();
		expect(reopened.getResponse("r2")).toBeUndefined();
		expect(reopened.getResponse("r1")).toBeUndefined();
		expect(reopened.getResponse("r_child")).toBeUndefined();
		expect(reopened.getResponse("r_cont")).toBeUndefined();
		expect(reopened.getResponse("r_mid")).toBeUndefined();
		await reopened.close();
	});

	it("forgets conversation stream sequence and closes subscribers when a conversation is deleted", async () => {
		const dir = tempDir();
		const store = await WebApiStore.open(dir);
		const conv = await store.createConversation("local", null);
		const service = new WebApiService({ store });
		service.setIngress({
			closeChannel: vi.fn(async () => "closed" as const),
		} as unknown as Parameters<WebApiService["setIngress"]>[0]);

		const onClose = vi.fn();
		service.conversationStream.subscribe(conv.id, { onEvent: () => undefined, onClose });
		service.conversationStream.nextSeq(conv.id);
		service.conversationStream.nextSeq(conv.id);
		expect(service.conversationStream.getCursor(conv.id).streamSeq).toBe(2);
		expect(service.conversationStream.hasSubscribers(conv.id)).toBe(true);

		await service.deleteConversation(LOCAL_PRINCIPAL, conv.id);
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(service.conversationStream.hasSubscribers(conv.id)).toBe(false);
		expect(service.conversationStream.getCursor(conv.id).streamSeq).toBe(0);
		await store.close();
	});
});
