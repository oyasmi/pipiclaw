import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChannelStore, type LoggedSubAgentRun } from "../src/channel/store.js";
import { createJsonlAppender } from "../src/shared/jsonl-appender.js";
import { useTempDirs } from "./helpers/fixtures.js";

const createTempDir = useTempDirs("pipiclaw-store-");

/** Every channel but `dingtalk:dm:unbound` archives into its own conversation directory under `root`. */
function storeFor(root: string): ChannelStore {
	return new ChannelStore({
		resolveArchiveDir: (channelId) => (channelId === "dingtalk:dm:unbound" ? undefined : join(root, channelId)),
	});
}

/** The store resolves archive paths without creating them, so a test that seeds a file says so. */
function seedChannelDir(workingDir: string, channelId: string): string {
	const deskDir = join(workingDir, channelId);
	mkdirSync(deskDir, { recursive: true });
	return deskDir;
}

function sampleSubAgentRun(): LoggedSubAgentRun {
	return {
		date: "2026-04-01T00:00:00.000Z",
		toolCallId: "call-1",
		label: "Investigate",
		agent: "reviewer",
		source: "predefined",
		model: "anthropic/claude-sonnet-4",
		tools: ["read", "bash"],
		turns: 2,
		toolCalls: 1,
		durationMs: 500,
		failed: false,
		output: "Done",
		outputTruncated: false,
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			total: 15,
			cost: {
				input: 0.001,
				output: 0.002,
				cacheRead: 0,
				cacheWrite: 0,
				total: 0.003,
			},
		},
	};
}

afterEach(() => {
	vi.useRealTimers();
});

describe("ChannelStore", () => {
	it("deduplicates recent messages, fills missing dates, and expires the dedupe window", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-04-01T08:00:00.000Z"));

		const workingDir = createTempDir();
		const store = storeFor(workingDir);
		const channelId = "dingtalk:dm:1";
		const first = await store.logMessage(channelId, {
			date: "",
			ts: "100",
			user: "alice",
			text: "hello",
			isBot: false,
		});
		const duplicate = await store.logMessage(channelId, {
			ts: "100",
			date: "2026-04-01T08:00:01.000Z",
			user: "alice",
			text: "hello again",
			isBot: false,
		});

		expect(first).toBe(true);
		expect(duplicate).toBe(false);
		expect((store as unknown as { cleanupTimer: NodeJS.Timeout | null }).cleanupTimer).not.toBeNull();

		const logPath = join(workingDir, channelId, "log.jsonl");
		await store.flush();
		const lines = readFileSync(logPath, "utf-8").trim().split("\n");
		expect(lines).toHaveLength(1);
		expect(JSON.parse(lines[0])).toMatchObject({
			ts: "100",
			user: "alice",
			text: "hello",
			isBot: false,
			date: "2026-04-01T16:00:00.000+08:00",
		});

		await vi.advanceTimersByTimeAsync(60_001);
		expect((store as unknown as { cleanupTimer: NodeJS.Timeout | null }).cleanupTimer).toBeNull();
		const afterExpiry = await store.logMessage(channelId, {
			ts: "100",
			date: "2026-04-01T08:01:01.000Z",
			user: "alice",
			text: "hello after timeout",
			isBot: false,
		});
		expect(afterExpiry).toBe(true);
	});

	it("rotates oversized logs and writes subagent runs", async () => {
		const workingDir = createTempDir();
		const store = storeFor(workingDir);
		const deskDir = seedChannelDir(workingDir, "dingtalk:dm:rotate");
		const logPath = join(deskDir, "log.jsonl");

		writeFileSync(logPath, "x".repeat(1_000_001), "utf-8");

		await store.logMessage("dingtalk:dm:rotate", {
			date: "2026-04-01T10:00:00.000Z",
			ts: "200",
			user: "alice",
			text: "rotated",
			isBot: false,
		});
		await store.flush();

		expect(existsSync(`${logPath}.1`)).toBe(true);
		expect(readFileSync(logPath, "utf-8")).toContain('"text":"rotated"');

		await store.logSubAgentRun(deskDir, sampleSubAgentRun());
		await store.flush();
		expect(readFileSync(join(deskDir, "subagent-runs.jsonl"), "utf-8")).toContain('"toolCallId":"call-1"');
	});

	it("serializes concurrent writes to the same log file around rotation", async () => {
		const workingDir = createTempDir();
		const store = storeFor(workingDir);
		const deskDir = seedChannelDir(workingDir, "dingtalk:dm:concurrent");
		const logPath = join(deskDir, "log.jsonl");

		writeFileSync(logPath, "x".repeat(1_000_001), "utf-8");

		const [first, second] = await Promise.all([
			store.logMessage("dingtalk:dm:concurrent", {
				date: "2026-04-01T10:00:00.000Z",
				ts: "201",
				user: "alice",
				text: "first",
				isBot: false,
			}),
			store.logMessage("dingtalk:dm:concurrent", {
				date: "2026-04-01T10:00:01.000Z",
				ts: "202",
				user: "alice",
				text: "second",
				isBot: false,
			}),
		]);
		await store.flush();

		expect(first).toBe(true);
		expect(second).toBe(true);
		expect(existsSync(`${logPath}.1`)).toBe(true);
		expect(readFileSync(logPath, "utf-8")).toContain('"text":"first"');
		expect(readFileSync(logPath, "utf-8")).toContain('"text":"second"');
	});

	it("archives nothing for a channel that is not bound to a desk", async () => {
		// Spec 058, D4: an unbound channel leaves no trace on disk — no directory, no log.
		const workingDir = createTempDir();
		const store = storeFor(workingDir);

		const logged = await store.logMessage("dingtalk:dm:unbound", {
			date: "2026-04-01T10:00:00.000Z",
			ts: "400",
			user: "alice",
			text: "hello",
			isBot: false,
		});
		await store.flush();

		expect(logged).toBe(false);
		expect(readdirSync(workingDir)).toEqual([]);
	});
});

describe("jsonl-appender", () => {
	const readLines = (path: string): unknown[] =>
		readFileSync(path, "utf-8")
			.split("\n")
			.filter((line) => line.length > 0)
			.map((line) => JSON.parse(line));

	it("appends newline-delimited JSON, lazily creating the directory, without interleaving concurrent appends", async () => {
		const path = join(createTempDir(), "nested", "runtime.jsonl");
		const appender = createJsonlAppender({ path });
		await appender.append({ a: 1 });
		await appender.append({ b: "two" });
		expect(readLines(path)).toEqual([{ a: 1 }, { b: "two" }]);
		await Promise.all(Array.from({ length: 50 }, (_, i) => appender.append({ i })));
		const lines = readLines(path) as { i: number }[];
		expect(lines).toHaveLength(52);
		expect(new Set(lines.slice(2).map((l) => l.i)).size).toBe(50);
	});

	it("rotates on size limit and keeps maxRotations backups", async () => {
		const path = join(createTempDir(), "runtime.jsonl");
		const appender = createJsonlAppender({ path, maxSizeBytes: 20, maxRotations: 2 });
		for (let i = 0; i < 8; i++) await appender.append({ n: i });
		expect(existsSync(path)).toBe(true);
		expect(existsSync(`${path}.1`)).toBe(true);
		expect(existsSync(`${path}.2`)).toBe(true);
		expect(existsSync(`${path}.3`)).toBe(false);
	});

	it("routes appends via pathFor and degrades safely on I/O failure instead of throwing", async () => {
		const dir = createTempDir();
		const routed = createJsonlAppender({
			pathFor: (now) => join(dir, `usage-${now.getUTCFullYear()}-${now.getUTCMonth() + 1}.jsonl`),
		});
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-15T00:00:00Z"));
		await routed.append({ month: "jan" });
		vi.setSystemTime(new Date("2026-02-15T00:00:00Z"));
		await routed.append({ month: "feb" });
		vi.useRealTimers();
		expect(readLines(join(dir, "usage-2026-1.jsonl"))).toEqual([{ month: "jan" }]);
		expect(readLines(join(dir, "usage-2026-2.jsonl"))).toEqual([{ month: "feb" }]);

		const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const filePath = join(dir, "blocker");
		const blocking = createJsonlAppender({ path: filePath });
		await blocking.append({ ok: true });
		const bad = createJsonlAppender({ path: join(filePath, "child.jsonl") });
		await expect(bad.append({ x: 1 })).resolves.toBeUndefined();
		await expect(bad.append({ x: 2 })).resolves.toBeUndefined();
		expect(stdoutSpy).not.toHaveBeenCalled();
		expect(stderrSpy).toHaveBeenCalledTimes(1);
		expect(String(stderrSpy.mock.calls[0]?.[0])).toContain("runtime.log_sink.failed");

		const directoryTarget = join(dir, "not-a-file");
		mkdirSync(directoryTarget);
		const broken = createJsonlAppender({ path: directoryTarget });
		await expect(broken.appendStrict({ security: true })).rejects.toThrow();
		const full = createJsonlAppender({ path: join(dir, "full.jsonl"), maxPendingRecords: 0 });
		await expect(full.appendStrict({ security: true })).rejects.toThrow("queue limit");
	});
});
