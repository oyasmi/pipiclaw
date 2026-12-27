import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ResponseRecord } from "../src/webapi/response-record.js";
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
});
