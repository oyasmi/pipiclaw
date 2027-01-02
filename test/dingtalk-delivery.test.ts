import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { http as dingTalkHttp } from "../src/dingtalk/api.js";

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn() }));

import type { TurnEvent, TurnOutcome } from "../src/channel/channel-context.js";
import type { TurnInfo } from "../src/channel/transport.js";
import { DingTalkBot } from "../src/dingtalk/bot.js";
import {
	createDingTalkContext,
	type DeliveryPort,
	MAX_PLAIN_REPLY_BYTES,
	PROGRESS_INTERVAL_MS,
	splitOversizedMarkdown,
	THINKING_CARD_GRACE_MS,
	WORK_CARD_GRACE_MS,
} from "../src/dingtalk/delivery.js";
import { CARD_REQUEST_MAX_BYTES } from "../src/dingtalk/progress.js";
import * as log from "../src/log.js";
import { createEmptyUsageTotals } from "../src/usage/totals.js";
import { useTempDirs } from "./helpers/fixtures.js";

const DM_CHANNEL = "dingtalk:dm:123";
const GROUP_CHANNEL = "dingtalk:group:cid_team";
const dmTurn: TurnInfo = { channelId: DM_CHANNEL, user: "u", userName: "U", text: "hello", ts: "1" };
const groupTurn: TurnInfo = { channelId: GROUP_CHANNEL, user: "u", userName: "U", text: "hello", ts: "1" };
const outcome = (kind: TurnOutcome["kind"], message?: string): TurnOutcome => ({
	kind,
	usage: createEmptyUsageTotals(),
	...(message ? { message } : {}),
});
const progress = (text: string): TurnEvent => ({ type: "commentary", text });
const answer = (text: string): TurnEvent => ({ type: "answer", text });

beforeEach(() => {
	vi.useFakeTimers();
	vi.spyOn(dingTalkHttp, "get").mockImplementation((...args) => http.get(...args));
	vi.spyOn(dingTalkHttp, "post").mockImplementation((...args) => http.post(...args));
	vi.spyOn(dingTalkHttp, "put").mockImplementation((...args) => http.put(...args));
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

/** A recording `DeliveryPort`: every card and send call, with per-method return values to force failures. */
class RecordingPort implements DeliveryPort {
	calls: Array<{ method: string; args: unknown[] }> = [];
	hasCardTemplate = true;
	private readonly returnValues = new Map<string, unknown>();

	configure(method: string, returnValue: unknown): void {
		this.returnValues.set(method, returnValue);
	}

	private result<T>(method: string, fallback: T): T {
		return (this.returnValues.get(method) as T | undefined) ?? fallback;
	}

	getCardGeneration = () => Symbol("test-card-turn");
	isCardGenerationCurrent = () => true;

	async replaceCard(channelId: string, content: string): Promise<boolean> {
		this.calls.push({ method: "replaceCard", args: [channelId, content] });
		return this.result("replaceCard", true);
	}

	async finalizeExistingCard(channelId: string, content: string): Promise<boolean> {
		this.calls.push({ method: "finalizeExistingCard", args: [channelId, content] });
		return this.result("finalizeExistingCard", true);
	}

	discardCard(channelId: string): void {
		this.calls.push({ method: "discardCard", args: [channelId] });
	}

	async sendPlain(
		channelId: string,
		text: string,
		options?: { title?: string; markdown?: boolean; mentions?: unknown },
	): Promise<boolean> {
		this.calls.push({ method: "sendPlain", args: options ? [channelId, text, options] : [channelId, text] });
		return this.result("sendPlain", true);
	}

	methods(): string[] {
		return this.calls.map((call) => call.method);
	}

	lastCard(): string {
		const last = [...this.calls].reverse().find((call) => call.method === "replaceCard");
		return String(last?.args[1] ?? "");
	}
}

function setup(
	options: { turn?: TurnInfo; quiet?: boolean; presentation?: "awaited"; hasCardTemplate?: boolean } = {},
	configure?: (port: RecordingPort) => void,
) {
	const port = new RecordingPort();
	if (options.hasCardTemplate !== undefined) port.hasCardTemplate = options.hasCardTemplate;
	configure?.(port);
	const archived: string[] = [];
	const archive = vi.fn(async (_channelId: string, text: string) => {
		archived.push(text);
	});
	const ctx = createDingTalkContext(
		options.turn ?? dmTurn,
		port,
		archive,
		options.presentation
			? { quiet: options.quiet ?? false, presentation: options.presentation }
			: (options.quiet ?? false),
	);
	return { port, archive, archived, ctx };
}

describe("DingTalk turn delivery: lazy DM rolling cards, card-free groups, and plain finals", () => {
	it("never opens an eager waiting card in DM: fast answers, quick tools, and silent turns leave zero cards", async () => {
		// 1. Direct answer without tools -> plain message only, zero cards.
		const direct = setup();
		await vi.advanceTimersByTimeAsync(0);
		expect(direct.port.calls).toEqual([]);
		direct.ctx.emit(answer("简短回复"));
		await direct.ctx.finish(outcome("completed"));
		expect(direct.port.methods()).toEqual(["sendPlain", "discardCard"]);
		expect(direct.archived).toEqual(["简短回复"]);

		// 2. Brief tool (< WORK_CARD_GRACE_MS) followed by answer -> zero cards, settles without stalling.
		const briefTool = setup();
		briefTool.ctx.emit({ type: "tool.start", callId: "t1", tool: "read", args: { path: "README.md" } });
		await vi.advanceTimersByTimeAsync(WORK_CARD_GRACE_MS - 100);
		expect(briefTool.port.calls).toEqual([]);
		briefTool.ctx.emit(answer("读完了"));
		await briefTool.ctx.finish(outcome("completed"));
		expect(briefTool.port.methods()).toEqual(["sendPlain", "discardCard"]);

		// 3. Silent DM turn -> zero cards, zero plain messages.
		const silent = setup();
		await silent.ctx.finish(outcome("silent"));
		expect(silent.port.methods()).toEqual(["discardCard"]);
	});

	it("opens a DM progress card lazily after WORK_CARD_GRACE_MS, flips tool markers in place, rolls 5 activities, and folds cleanly", async () => {
		const { port, archive, ctx } = setup();
		ctx.emit({ type: "tool.start", callId: "c1", tool: "read", args: { path: "a.ts" } });
		await vi.advanceTimersByTimeAsync(WORK_CARD_GRACE_MS - 1);
		expect(port.calls).toEqual([]);

		await vi.advanceTimersByTimeAsync(1);
		expect(port.methods()).toEqual(["replaceCard"]);
		expect(port.lastCard()).toContain("- ⏳ ");
		expect(port.lastCard()).toContain("工具 1 次");
		expect(port.lastCard()).toContain("- ➜ 读取 a.ts");

		// Tool completion updates the same line in place (`➜` -> `✓`).
		ctx.emit({ type: "tool.end", callId: "c1", ok: true, output: "ok" });
		await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS);
		expect(port.lastCard()).toContain("- ✓ 读取 a.ts");
		expect(port.lastCard()).not.toContain("- ➜ 读取 a.ts");

		// Tool failure replaces the line with `✕ <failure>`.
		ctx.emit({ type: "tool.start", callId: "c2", tool: "bash", args: { command: "npm test" } });
		ctx.emit({ type: "tool.end", callId: "c2", ok: false, output: "", failure: "测试失败" });
		await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS);
		expect(port.lastCard()).toContain("- ✕ 测试失败");

		// Rolling window keeps only the latest 5 activities + 1 pinned latest thought.
		for (let index = 0; index < 10; index++) {
			ctx.emit({ type: "tool.start", callId: `b${index}`, tool: "bash", args: { command: `cmd-${index}` } });
			await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS);
		}
		ctx.emit({ type: "reasoning", text: "正在汇总结果" });
		await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS);

		const card = port.lastCard();
		const lines = card.split("\n");
		expect(lines).toHaveLength(7); // 1 header + 5 recent activities + 1 latest thinking
		expect(card).not.toContain("cmd-0");
		expect(card).toContain("cmd-9");
		expect(card).toContain("- ✦ 正在汇总结果");
		expect(Buffer.byteLength(card)).toBeLessThanOrEqual(CARD_REQUEST_MAX_BYTES);

		ctx.emit(answer("最终结论"));
		await ctx.finish(outcome("completed"));
		expect(port.calls.filter((call) => call.method === "sendPlain")).toEqual([
			{ method: "sendPlain", args: [DM_CHANNEL, "最终结论"] },
		]);
		const finalized = port.calls.filter((call) => call.method === "finalizeExistingCard");
		expect(String(finalized.at(-1)?.args[1])).toMatch(/^完成 · 工具调用 12 次 · /);
		expect(archive).toHaveBeenCalledWith(DM_CHANNEL, "最终结论");
	});

	it("opens a DM card after THINKING_CARD_GRACE_MS on sustained tool-free thinking, and shortens the grace timer when a tool starts", async () => {
		// 1. Sustained streaming thinking without tools opens at 4.5s and closes without "工具调用 0 次".
		const thinking = setup();
		thinking.ctx.emit({ type: "reasoning.delta", delta: "先分析问题根因，" });
		thinking.ctx.emit({ type: "reasoning.delta", delta: "再给出方案。" });
		await vi.advanceTimersByTimeAsync(THINKING_CARD_GRACE_MS - 1);
		expect(thinking.port.calls).toEqual([]);

		await vi.advanceTimersByTimeAsync(1);
		expect(thinking.port.methods()).toEqual(["replaceCard"]);
		expect(thinking.port.lastCard()).toContain("思考中");
		expect(thinking.port.lastCard()).not.toContain("工具 0 次");
		expect(thinking.port.lastCard()).toContain("- ✦ 先分析问题根因，再给出方案。");

		thinking.ctx.emit(answer("分析结论"));
		await thinking.ctx.finish(outcome("completed"));
		const summary = String(thinking.port.calls.find((call) => call.method === "finalizeExistingCard")?.args[1]);
		expect(summary).toMatch(/^完成 · /);
		expect(summary).not.toContain("工具调用 0 次");

		// 2. Starting a tool during thinking shortens the pending 4.5s timer down to WORK_CARD_GRACE_MS.
		const promoted = setup();
		promoted.ctx.emit({ type: "reasoning.delta", delta: "先查一下代码" });
		await vi.advanceTimersByTimeAsync(500);
		expect(promoted.port.calls).toEqual([]);
		promoted.ctx.emit({ type: "tool.start", callId: "t1", tool: "read", args: { path: "src/index.ts" } });
		await vi.advanceTimersByTimeAsync(WORK_CARD_GRACE_MS);
		expect(promoted.port.methods()).toEqual(["replaceCard"]);
		expect(promoted.port.lastCard()).toContain("读取 src/index.ts");
		await promoted.ctx.finish(outcome("silent"));
		expect(promoted.port.calls.find((call) => call.method === "finalizeExistingCard")?.args[1]).toBe(
			"已处理，无需答复。",
		);
	});

	it("paces updates without debounce starvation and waits for in-flight HTTP before folding", async () => {
		const { port, ctx } = setup();
		ctx.emit(progress("A"));
		ctx.emit(progress("B"));
		await vi.advanceTimersByTimeAsync(WORK_CARD_GRACE_MS);
		expect(port.calls).toHaveLength(1);
		expect(port.lastCard()).toContain("- A\n- B");

		let release!: (ok: boolean) => void;
		port.configure(
			"replaceCard",
			new Promise<boolean>((resolve) => {
				release = resolve;
			}),
		);
		ctx.emit(progress("C"));
		await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS);
		expect(port.calls).toHaveLength(2);

		// Burst during in-flight HTTP waits for completion + display interval, then collapses to latest.
		ctx.emit(progress("D"));
		ctx.emit(progress("E"));
		await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS * 2);
		expect(port.calls).toHaveLength(2);

		port.configure("replaceCard", true);
		release(true);
		await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS - 1);
		expect(port.calls).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(1);
		expect(port.calls).toHaveLength(3);
		expect(port.lastCard()).toContain("- E");

		// Duplicate event does not emit a redundant identical frame.
		ctx.emit(progress("E"));
		await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS);
		expect(port.calls).toHaveLength(3);

		// Finish waits for in-flight write before finalizing.
		port.configure(
			"replaceCard",
			new Promise<boolean>((resolve) => {
				release = resolve;
			}),
		);
		ctx.emit(progress("F"));
		await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS);
		let closed = false;
		const closing = ctx.finish(outcome("completed")).then(() => {
			closed = true;
		});
		await Promise.resolve();
		expect(closed).toBe(false);
		release(true);
		await closing;
		expect(port.methods().slice(-2)).toEqual(["finalizeExistingCard", "discardCard"]);
	});

	it("draws no progress cards for group chats, quiet wakes, or channels without cardTemplateId", async () => {
		const scenarios = [
			setup({ turn: groupTurn }),
			setup({ turn: dmTurn, quiet: true }),
			setup({ turn: dmTurn, hasCardTemplate: false }),
		];
		for (const { port, ctx } of scenarios) {
			ctx.emit({ type: "reasoning.delta", delta: "深度思考中…" });
			ctx.emit({ type: "tool.start", callId: "1", tool: "bash", args: { command: "ls" } });
			ctx.emit(progress("progress"));
			await vi.advanceTimersByTimeAsync(THINKING_CARD_GRACE_MS + WORK_CARD_GRACE_MS);
			expect(port.calls).toEqual([]);
			ctx.emit(answer("结果"));
			await ctx.finish(outcome("completed"));
			expect(port.methods()).toEqual(["sendPlain", "discardCard"]);
		}

		// Group human turn auto-@mentions the asker; group silent turn leaves zero calls; quiet group wake omits mentions.
		const groupReply = setup({ turn: groupTurn });
		groupReply.ctx.emit(answer("查好了"));
		await groupReply.ctx.finish(outcome("completed"));
		expect(groupReply.port.calls[0]).toEqual({
			method: "sendPlain",
			args: [GROUP_CHANNEL, "查好了", { mentions: [{ userId: "u", name: "U" }] }],
		});

		const groupSilent = setup({ turn: groupTurn });
		groupSilent.ctx.emit({ type: "tool.start", callId: "t1", tool: "read", args: { path: "a.ts" } });
		await vi.advanceTimersByTimeAsync(THINKING_CARD_GRACE_MS);
		await groupSilent.ctx.finish(outcome("silent"));
		expect(groupSilent.port.methods()).toEqual(["discardCard"]);

		const groupWake = setup({ turn: { ...groupTurn, user: "EVENT", userName: "EVENT" }, quiet: true });
		groupWake.ctx.emit(answer("定时播报"));
		await groupWake.ctx.finish(outcome("completed"));
		expect(groupWake.port.calls[0]).toEqual({ method: "sendPlain", args: [GROUP_CHANNEL, "定时播报"] });
	});

	it("keeps markdown sanitized under 1KB, stops progress after two failures, and never loses the final answer", async () => {
		const { port, ctx } = setup();
		ctx.emit({ type: "reasoning", text: `\`\`\`\n**未闭合 ${"甲".repeat(3000)}尾` });
		ctx.emit({ type: "tool.start", callId: "1", tool: "bash", args: { command: "ls src/a_b.ts *.md" } });
		ctx.emit(progress("可见"));
		await vi.advanceTimersByTimeAsync(WORK_CARD_GRACE_MS);
		const frame = port.lastCard();
		expect(Buffer.byteLength(frame)).toBeLessThanOrEqual(CARD_REQUEST_MAX_BYTES);
		expect(frame.includes("```") || frame.includes("`") || /[*_~]{2}/.test(frame)).toBe(false);
		expect(frame).toContain("尾");
		expect(frame).toContain("可见");
		expect(frame).toContain("a_b.ts");
		expect(frame).toContain("*.md");
		expect(frame.split("\n").every((line) => line.startsWith("- "))).toBe(true);

		const sent = port.calls.length;
		port.configure("replaceCard", false);
		for (const text of ["更多", "再来", "停"]) {
			ctx.emit(progress(text));
			await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS);
		}
		expect(port.calls).toHaveLength(sent + 2);

		ctx.emit(answer("结论"));
		await ctx.finish(outcome("completed"));
		expect(port.calls.filter((call) => call.method === "sendPlain")).toEqual([
			{ method: "sendPlain", args: [DM_CHANNEL, "结论"] },
		]);
		const summary = String(port.calls.find((call) => call.method === "finalizeExistingCard")?.args[1]);
		expect(summary).toMatch(/^完成 · 工具调用 1 次 · /);
	});

	it("retries a failed final sendPlain once, archives only delivered answers, forwards titles, and surfaces warnings appropriately", async () => {
		const warn = vi.spyOn(log, "logWarn").mockImplementation(() => undefined);
		const failing = setup();
		failing.port.configure("sendPlain", false);
		failing.ctx.emit(answer("undelivered"));
		await failing.ctx.finish(outcome("completed"));
		const failedPlainCalls = failing.port.calls.filter((call) => call.method === "sendPlain");
		expect(failedPlainCalls).toHaveLength(3);
		expect(String(failedPlainCalls[2]?.args[1])).toContain("回复内容发送失败");
		expect(failing.archive).not.toHaveBeenCalled();
		expect(warn).toHaveBeenCalledWith("delivery.final_reply.failed", expect.any(String), expect.anything());

		const titled = setup();
		titled.archive.mockRejectedValue(new Error("disk full"));
		titled.ctx.emit({ type: "answer", text: "answer", title: "日报汇总" });
		await expect(titled.ctx.finish(outcome("completed"))).resolves.toBeUndefined();
		expect(titled.archive).toHaveBeenCalledWith(DM_CHANNEL, "answer");
		expect(titled.port.calls.filter((call) => call.method === "sendPlain")).toEqual([
			{ method: "sendPlain", args: [DM_CHANNEL, "answer", { title: "日报汇总", markdown: true }] },
		]);

		// Commentary levels:
		// - Before a DM card opens, a warning cannot be swallowed by the grace window -> sent as ⚠️ notice;
		// - Once a DM card is open, error & warning appear in the progress card while notice stays plain;
		// - Groups never open cards, so errors stay quiet and warnings surface as ⚠️ notices.
		const dmEarlyWarn = setup();
		dmEarlyWarn.ctx.emit({ type: "commentary", level: "warning", text: "switched model" });
		await vi.advanceTimersByTimeAsync(0);
		expect(dmEarlyWarn.port.calls).toEqual([{ method: "sendPlain", args: [DM_CHANNEL, "⚠️ switched model"] }]);

		const dmCommentary = setup();
		dmCommentary.ctx.emit({ type: "commentary", level: "error", text: "tool exploded" });
		await vi.advanceTimersByTimeAsync(WORK_CARD_GRACE_MS);
		dmCommentary.ctx.emit({ type: "commentary", level: "warning", text: "switched model" });
		dmCommentary.ctx.emit({ type: "commentary", level: "notice", text: "skill updated" });
		await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS);
		expect(dmCommentary.port.lastCard()).toContain("✕ tool exploded");
		expect(dmCommentary.port.lastCard()).toContain("✕ switched model");
		expect(dmCommentary.port.lastCard()).not.toContain("skill updated");
		expect(dmCommentary.port.calls.filter((call) => call.method === "sendPlain")).toEqual([
			{ method: "sendPlain", args: [DM_CHANNEL, "skill updated"] },
		]);

		const groupCommentary = setup({ turn: groupTurn });
		groupCommentary.ctx.emit({ type: "commentary", level: "error", text: "tool exploded" });
		groupCommentary.ctx.emit({ type: "commentary", level: "warning", text: "switched model" });
		await vi.advanceTimersByTimeAsync(0);
		expect(groupCommentary.port.calls).toEqual([{ method: "sendPlain", args: [GROUP_CHANNEL, "⚠️ switched model"] }]);
	});

	it("cancelled turn discards an active card immediately without waiting behind in-flight writes or timers", async () => {
		let release!: (ok: boolean) => void;
		const { port, ctx } = setup({}, (p) => {
			p.configure(
				"replaceCard",
				new Promise<boolean>((resolve) => {
					release = resolve;
				}),
			);
		});
		ctx.emit(progress("working"));
		await vi.advanceTimersByTimeAsync(WORK_CARD_GRACE_MS);
		const finishing = ctx.finish(outcome("cancelled"));
		expect(port.methods()).toEqual(["replaceCard", "discardCard"]);
		ctx.emit(progress("stale"));
		release(true);
		await finishing;
		expect(port.calls.filter((call) => call.method === "replaceCard")).toHaveLength(1);
		expect(port.methods()).not.toContain("sendPlain");

		// Cancelling during the pre-open grace window settles immediately with zero card created.
		const pending = setup();
		pending.ctx.emit(progress("queued"));
		await vi.advanceTimersByTimeAsync(100);
		let ended = false;
		const stopped = pending.ctx.finish(outcome("cancelled")).then(() => {
			ended = true;
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(ended).toBe(true);
		await stopped;
		expect(pending.port.methods()).toEqual(["discardCard"]);
	});

	it("opens a deferred progress card for DM awaited wakes, keeps [SILENT] zero-HTTP, and suppresses cards in groups and periodic events", async () => {
		const dmAwaited = setup({ quiet: true, presentation: "awaited" });
		dmAwaited.ctx.emit({ type: "tool.start", callId: "t1", tool: "bash", args: { command: "git status" } });
		await vi.advanceTimersByTimeAsync(WORK_CARD_GRACE_MS);
		expect(dmAwaited.port.methods()).toEqual(["replaceCard"]);
		dmAwaited.ctx.emit({ type: "tool.end", callId: "t1", ok: true, output: "clean" });
		dmAwaited.ctx.emit(answer("PR 已检查完毕。"));
		await dmAwaited.ctx.finish(outcome("completed"));
		expect(dmAwaited.port.methods()).toContain("sendPlain");
		expect(dmAwaited.port.methods()).toContain("finalizeExistingCard");

		const dmSilent = setup({ quiet: true, presentation: "awaited" });
		dmSilent.ctx.emit({ type: "reasoning.delta", delta: "still pending, no update needed" });
		// Even well past THINKING_CARD_GRACE_MS (4.5s), pure reasoning on an awaited wake never opens a card.
		await vi.advanceTimersByTimeAsync(THINKING_CARD_GRACE_MS * 2);
		dmSilent.ctx.emit({ type: "reasoning", text: "confirmed silent" });
		await vi.advanceTimersByTimeAsync(THINKING_CARD_GRACE_MS);
		await dmSilent.ctx.finish(outcome("silent"));
		// Only local in-memory card state cleanup runs — zero DingTalk HTTP calls (no replaceCard/sendPlain).
		expect(dmSilent.port.methods()).toEqual(["discardCard"]);

		// Once substantive activity (tool.start) opens a card on an awaited wake, ending [SILENT]
		// folds that card cleanly without sending a plain text message.
		const dmOpenedThenSilent = setup({ quiet: true, presentation: "awaited" });
		dmOpenedThenSilent.ctx.emit({ type: "tool.start", callId: "t_s", tool: "read", args: { path: "a.ts" } });
		await vi.advanceTimersByTimeAsync(WORK_CARD_GRACE_MS);
		expect(dmOpenedThenSilent.port.methods()).toEqual(["replaceCard"]);
		await dmOpenedThenSilent.ctx.finish(outcome("silent"));
		expect(dmOpenedThenSilent.port.methods()).toEqual(["replaceCard", "finalizeExistingCard", "discardCard"]);
		expect(dmOpenedThenSilent.port.calls.filter((c) => c.method === "sendPlain")).toHaveLength(0);

		const groupAwaited = setup({ turn: groupTurn, quiet: true, presentation: "awaited" });
		groupAwaited.ctx.emit({ type: "tool.start", callId: "t2", tool: "bash", args: { command: "ls" } });
		await vi.advanceTimersByTimeAsync(THINKING_CARD_GRACE_MS);
		groupAwaited.ctx.emit(answer("群内结论"));
		await groupAwaited.ctx.finish(outcome("completed"));
		expect(groupAwaited.port.methods()).toEqual(["sendPlain", "discardCard"]);

		const dmPeriodic = setup({ quiet: true });
		dmPeriodic.ctx.emit({ type: "tool.start", callId: "t3", tool: "bash", args: { command: "ls" } });
		await vi.advanceTimersByTimeAsync(THINKING_CARD_GRACE_MS);
		dmPeriodic.ctx.emit(answer("巡检结论"));
		await dmPeriodic.ctx.finish(outcome("completed"));
		expect(dmPeriodic.port.methods()).toEqual(["sendPlain", "discardCard"]);

		const steered = setup();
		steered.ctx.emit(answer("中途答复"));
		steered.ctx.emit({ type: "steer.applied" });
		steered.ctx.emit(answer("纠偏后最终答复"));
		await steered.ctx.finish(outcome("completed"));
		expect(steered.port.calls.filter((c) => c.method === "sendPlain")).toEqual([
			{ method: "sendPlain", args: [DM_CHANNEL, "中途答复"] },
			{ method: "sendPlain", args: [DM_CHANNEL, "纠偏后最终答复"] },
		]);
	});

	it("splits oversized Markdown replies into byte-bounded chunks while keeping code fences balanced", async () => {
		const codeLines = Array.from({ length: 420 }, (_, i) => `const entry_${i} = "${"示例数据".repeat(6)}";`).join(
			"\n",
		);
		const longReply = `# 汇总报告\n\n第一段说明文字。\n\n\`\`\`ts\n${codeLines}\n\`\`\`\n\n结语部分。`;
		expect(Buffer.byteLength(longReply, "utf-8")).toBeGreaterThan(MAX_PLAIN_REPLY_BYTES);

		const preSplit = splitOversizedMarkdown(longReply);
		expect(preSplit.length).toBeGreaterThan(1);
		for (const chunk of preSplit) {
			expect(Buffer.byteLength(chunk, "utf-8")).toBeLessThanOrEqual(MAX_PLAIN_REPLY_BYTES);
			const fenceCount = chunk.split("\n").filter((line) => /^\s*```/.test(line)).length;
			expect(fenceCount % 2).toBe(0);
		}
		expect(preSplit[1]).toMatch(/^```ts\n/);
		expect(preSplit.at(-1)).toContain("结语部分。");

		const { port, archive, ctx } = setup();
		ctx.emit({ type: "answer", text: longReply, title: "完整报告" });
		await ctx.finish(outcome("completed"));

		const sentChunks = port.calls.filter((call) => call.method === "sendPlain");
		expect(sentChunks).toHaveLength(preSplit.length);
		expect(sentChunks[0]?.args[2]).toEqual({ title: "完整报告", markdown: true });
		expect(sentChunks[1]?.args[2]).toEqual({ title: `完整报告 (2/${preSplit.length})`, markdown: true });
		expect(archive).toHaveBeenCalledWith(DM_CHANNEL, longReply);
	});
});

describe("DingTalk turn delivery against a stateful card API", () => {
	const temp = useTempDirs("pipiclaw-card-delivery-");
	const cards = new Map<string, { content: string; finished: boolean }>();
	interface CreateBody {
		outTrackId: string;
		cardData: { cardParamMap: Record<string, string> };
	}
	interface StreamBody {
		outTrackId: string;
		content: string;
		isFull: boolean;
		isFinalize: boolean;
	}
	function deferred() {
		let resolve!: () => void;
		const promise = new Promise<void>((done) => {
			resolve = done;
		});
		return { promise, resolve };
	}
	let createGate: ReturnType<typeof deferred> | undefined;
	let streamGate: ReturnType<typeof deferred> | undefined;
	let failWrites: boolean;

	beforeEach(() => {
		cards.clear();
		createGate = streamGate = undefined;
		failWrites = false;
		http.post.mockReset().mockImplementation(async (url: string, body: CreateBody) => {
			if (url.endsWith("createAndDeliver")) {
				cards.set(body.outTrackId, { content: body.cardData.cardParamMap.content, finished: false });
				if (createGate) await createGate.promise;
			}
			return { data: {} };
		});
		http.put.mockReset().mockImplementation(async (_url: string, body: StreamBody) => {
			if (streamGate) await streamGate.promise;
			if (failWrites) throw new Error("stream unavailable");
			const card = cards.get(body.outTrackId);
			if (!card) throw new Error("unknown card");
			card.content = body.isFull ? body.content : card.content + body.content;
			card.finished = body.isFinalize;
			return { data: {} };
		});
	});

	function remote(template = "template") {
		const bot = new DingTalkBot(
			{ receive: async () => ({ kind: "started" }) },
			{ clientId: "test", clientSecret: "test", cardTemplateId: template, allowFrom: ["*"] },
			{ stateDir: temp() },
		);
		const privateApi = bot as unknown as {
			tokens: { accessToken: string; tokenExpiry: number };
			conversations: {
				set(channel: string, meta: { conversationId: string; conversationType: string; senderId: string }): void;
			};
		};
		privateApi.tokens.accessToken = "test-token";
		privateApi.tokens.tokenExpiry = Date.now() / 1000 + 3600;
		privateApi.conversations.set(DM_CHANNEL, { conversationId: "test", conversationType: "1", senderId: "123" });
		const context = () => createDingTalkContext(dmTurn, bot, async () => undefined, false);
		return { bot, context, ctx: context() };
	}
	const plainCalls = () => http.post.mock.calls.filter(([url]) => String(url).endsWith("batchSend"));
	const onlyCard = () => {
		expect(cards.size).toBe(1);
		return [...cards.values()][0];
	};

	it("streams 100+ rolling progress frames using exclusively isFull: true without ever resurrecting trimmed lines", async () => {
		// Regression: mixing isFull:true shortening with isFull:false appends caused DingTalk's
		// streaming buffer to resurrect previously trimmed lines on the next append.
		const { ctx } = remote();
		ctx.emit({ type: "reasoning", text: "latest thought" });
		ctx.emit(progress("activity-0"));
		await vi.advanceTimersByTimeAsync(WORK_CARD_GRACE_MS);
		expect(cards.size).toBe(1);

		const evicted = new Set<string>();
		let prevActivities: string[] = [];
		for (let index = 1; index <= 100; index++) {
			const line = `activity-${index} ${"甲".repeat(18)}`;
			ctx.emit(progress(line));
			await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS);
			const body = http.put.mock.calls.at(-1)?.[1] as StreamBody;
			expect(body.isFull).toBe(true);
			expect(Buffer.byteLength(body.content)).toBeLessThanOrEqual(CARD_REQUEST_MAX_BYTES);
			const rows = onlyCard().content.split("\n");
			expect(rows.every((row) => row.startsWith("- "))).toBe(true);
			expect(rows.length).toBeLessThanOrEqual(7); // header + 5 activities + pinned thought
			expect(onlyCard().content).toContain("latest thought");
			expect(onlyCard().content).toContain(line);
			const currentActivities = rows.slice(1, -1);
			for (const oldRow of prevActivities) {
				if (!currentActivities.includes(oldRow)) evicted.add(oldRow);
			}
			for (const gone of evicted) {
				expect(rows).not.toContain(gone);
			}
			prevActivities = currentActivities;
		}
		expect(evicted.size).toBeGreaterThan(80);
		expect(http.put.mock.calls.every(([, body]) => (body as StreamBody).isFull === true)).toBe(true);

		ctx.emit(answer("全部完成"));
		await ctx.finish(outcome("completed"));
		expect(onlyCard().finished).toBe(true);
		expect(plainCalls()).toHaveLength(1);
	});

	it("keeps fast DM answers card-free even when cardTemplateId is configured, and delivers error replies plainly", async () => {
		const { ctx } = remote("template");
		ctx.emit(answer("快答"));
		await ctx.finish(outcome("completed"));
		await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS * 2);
		expect(cards.size).toBe(0);
		expect(plainCalls()).toHaveLength(1);

		const errTurn = remote("template");
		errTurn.ctx.emit(progress("working"));
		await vi.advanceTimersByTimeAsync(WORK_CARD_GRACE_MS);
		await errTurn.ctx.finish(outcome("failed", "模型超时，请重试。"));
		expect(onlyCard().content).toBe("处理异常中断。");
		expect(onlyCard().finished).toBe(true);
		expect(plainCalls()).toHaveLength(2);
	});

	it("a late create after stop cannot clobber the next turn's card, and in-flight writes serialize before close", async () => {
		const gate = deferred();
		createGate = gate;
		const { ctx, context } = remote();
		ctx.emit(progress("old turn"));
		await vi.advanceTimersByTimeAsync(WORK_CARD_GRACE_MS);
		const oldId = [...cards.keys()][0];
		const stopping = ctx.finish(outcome("cancelled"));
		createGate = undefined;

		const next = context();
		next.emit(progress("next turn"));
		await vi.advanceTimersByTimeAsync(WORK_CARD_GRACE_MS);
		const nextId = [...cards.keys()].find((id) => id !== oldId);
		expect(cards.get(nextId ?? "")?.content).toContain("next turn");

		gate.resolve();
		await stopping;
		next.emit(answer("answer"));
		await next.finish(outcome("completed"));
		expect(cards.size).toBe(2);
		expect(cards.get(oldId)?.finished).toBe(true);
		expect(cards.get(oldId)?.content).not.toContain("next turn");
		expect(cards.get(nextId ?? "")?.content).toMatch(/^完成 · /);
		expect(cards.get(nextId ?? "")?.finished).toBe(true);

		// Also verify stop serializes behind an in-flight streaming PUT.
		cards.clear();
		const s = remote();
		s.ctx.emit(progress("frame-1"));
		await vi.advanceTimersByTimeAsync(WORK_CARD_GRACE_MS);
		streamGate = deferred();
		s.ctx.emit(progress("frame-2"));
		await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS);
		const stop2 = s.ctx.finish(outcome("cancelled"));
		streamGate.resolve();
		await stop2;
		expect(onlyCard().finished).toBe(true);
		expect(onlyCard().content).toBe("处理已结束。");
	});
});
