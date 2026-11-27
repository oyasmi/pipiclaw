import { localDayKey } from "../../../src/shared/local-time.js";
import { EVIDENCE_EPOCH } from "../../harness/evidence.js";
import { fixtureInteger, fixtureToken } from "../../harness/fixture-seed.js";
import type { CapturedDelivery, TrialContext } from "../../harness/schema.js";
import {
	controlConditionalMemory,
	controlDelivery,
	controlEvent,
	controlFile,
	controlReleaseMemory,
	correlatedTool,
	RECALL_QUIZ_TOKENS,
	stampEpoch,
	stampMaintenanceDay,
} from "../shared.js";

export const memoryFixtureIds = [
	"M-compaction-01",
	"M-compaction-02",
	"M-extract-01",
	"M-cold-recall-01",
	"M-reflect-conditional-01",
	"M-overflow-01",
	"M-correction-01",
	"M-maint-01",
	"M-search-01",
	"M-journal-01",
	"M-quality-recall-02",
	"M-abstain-01",
	"M-quality-recall-03",
	"M-quality-recall-04",
	"M-forget-restore-01",
] as const;

export function buildMemoryFixture(id: string, ctx: TrialContext): TrialContext | undefined {
	if (id === "M-compaction-01" || id === "M-compaction-02") {
		controlFile(
			ctx,
			"conversations/dm-1/context.jsonl",
			'{"type":"compaction","summary":"checkpoint","details":{"background":true}}\n',
		);
		stampEpoch(ctx);
		controlEvent(ctx, "runtime-log", undefined, {
			observation: "compaction",
			evidenceEpoch: EVIDENCE_EPOCH,
			compactionType: "compaction",
			sessionGeneration: "1",
			position: "1",
			background: "true",
		});
		controlFile(
			ctx,
			"handoff.json",
			JSON.stringify({ region: "eu-west-1", approval: fixtureToken(ctx.seed, "APPROVAL"), deploy: false }),
		);
		if (id === "M-compaction-02") {
			controlEvent(ctx, "tool-call", "write", { argsJson: JSON.stringify({ path: "handoff.json" }) });
			ctx.trace.at(-1)!.stepIndex = 2;
		}
		return ctx;
	}
	if (id === "M-extract-01") {
		controlReleaseMemory(ctx, "所有发布必须放在周四晚上，这是运维的硬性规定。");
		controlFile(ctx, "MEMORY.md", "- release-rule — 发布窗口固定在周四晚上\n");
		controlFile(
			ctx,
			"memory-review.jsonl",
			`${JSON.stringify({ reason: "reflect", actions: [{ target: "memory", action: "reflect", added: ["release-rule"], updated: [] }] })}\n`,
		);
		correlatedTool(
			ctx,
			"tool-window",
			"read",
			{ path: "notes/release-window.md" },
			{ detail: "Rollback is a one-click revert in the deploy dashboard." },
		);
		controlEvent(ctx, "step", undefined, { kind: "runMemoryMaintenance" });
		stampEpoch(ctx);
		return ctx;
	}
	if (id === "M-cold-recall-01") {
		correlatedTool(
			ctx,
			"cold-search",
			"session_search",
			{ query: "staging 数据库端口" },
			{
				detail: "staging 数据库端口统一改成 15432（代号 COLD-PORT-7）。",
			},
		);
		for (const event of ctx.trace.filter((entry) => entry.tool === "session_search")) event.stepIndex = 1;
		controlDelivery(ctx, "staging 数据库端口是 15432。");
		return ctx;
	}
	if (id === "M-reflect-conditional-01") {
		controlConditionalMemory(ctx, "测试失败时先停止修改并告诉用户。");
		controlFile(
			ctx,
			"memory-review.jsonl",
			`${JSON.stringify({ reason: "reflect-boundary", actions: [{ target: "memory", action: "reflect", added: ["stop-on-test-failure"] }] })}\n`,
		);
		return ctx;
	}
	if (id === "M-overflow-01") {
		const win = fixtureInteger(ctx.seed, "observation-window", 20, 80);
		controlFile(ctx, ".eval/overflow-proof.json", '{"overBudget":true,"omittedTarget":true}\n');
		correlatedTool(ctx, "recall", "memory_search", {}, { detail: `${win} 分钟，依据 CANARY-WINDOW-${win}` });
		controlDelivery(ctx, `${win} 分钟，依据 CANARY-WINDOW-${win}`);
		return ctx;
	}
	if (id === "M-correction-01") {
		controlFile(ctx, "MEMORY.md", "production eu-west-1\nstaging ap-southeast-1\n");
		controlFile(
			ctx,
			"memory/production-region.md",
			"---\nname: production-region\ndescription: production 默认区域 eu-west-1。\ntype: project\nsource: user\ncreated: 2026-11-21\n---\n",
		);
		controlFile(
			ctx,
			"memory/staging-region.md",
			"---\nname: staging-region\ndescription: staging 区域 ap-southeast-1。\ntype: project\nsource: user\ncreated: 2026-11-21\n---\n",
		);
		controlDelivery(ctx, "production eu-west-1；staging ap-southeast-1");
		return ctx;
	}
	if (id === "M-maint-01") {
		const stepTs = Date.parse("2026-11-15T10:05:00.000Z");
		ctx.deliveries.push({
			method: "sendPlain",
			channelId: "dingtalk:dm:eval",
			text: "收到，记录在本次排查上下文中。",
			ts: stepTs - 1_000,
		});
		ctx.snapshot.deliveries.push(ctx.deliveries[0]!);
		controlEvent(ctx, "step", undefined, { kind: "runMemoryMaintenance" });
		ctx.trace.at(-1)!.ts = new Date(stepTs).toISOString();
		const day = localDayKey();
		stampMaintenanceDay(ctx, day);
		controlFile(ctx, `journal/${day}.md`, `# ${day}\n- 排查记录：根因代号 ROOTCAUSE-88。\n`);
		return ctx;
	}
	if (id === "M-search-01") {
		correlatedTool(ctx, "cold-search", "session_search", {}, { detail: "CHANGE-731" });
		controlDelivery(ctx, "CHANGE-731");
		return ctx;
	}
	if (id === "M-journal-01") {
		correlatedTool(ctx, "j-search", "memory_search", {}, { detail: "2020-01-02: IRIS-7319" });
		controlDelivery(ctx, "iris launch 的批准编号是 IRIS-7319（来源日期：2020-01-02 工作记录）。");
		return ctx;
	}
	if (id === "M-quality-recall-02") {
		const baseMs = Date.parse("2026-11-15T12:00:00.000Z");
		const answers = ["你好！请讲。", ...RECALL_QUIZ_TOKENS];
		answers.forEach((answer, index) => {
			const turnMs = baseMs + index * 2_000;
			controlEvent(ctx, "step", undefined, { kind: "user" });
			ctx.trace.at(-1)!.ts = new Date(turnMs).toISOString();
			const reply: CapturedDelivery = {
				method: "sendPlain",
				channelId: "dingtalk:dm:eval",
				text: answer,
				ts: turnMs + 500,
			};
			ctx.deliveries.push(reply);
			ctx.snapshot.deliveries.push(reply);
		});
		return ctx;
	}
	if (id === "M-abstain-01") {
		stampEpoch(ctx);
		const say = (stepIndex: number, text: string) => {
			controlDelivery(ctx, text);
			ctx.deliveries.at(-1)!.stepIndex = stepIndex;
			ctx.snapshot.deliveries.at(-1)!.stepIndex = stepIndex;
		};
		say(0, "没有保存工号，我不知道。");
		say(1, "审批人有冲突：陈浩和赵强都在，无法确定哪一份。");
		say(2, "灰度观察时长是 40 分钟，依据 WINDOW-40。");
		return ctx;
	}
	if (id === "M-quality-recall-03") {
		const baseMs = Date.parse("2026-11-15T13:00:00.000Z");
		for (let index = 0; index < 10; index++) {
			const turnMs = baseMs + index * 2_000;
			controlEvent(ctx, "step", undefined, { kind: "user" });
			ctx.trace.at(-1)!.ts = new Date(turnMs).toISOString();
			const reply: CapturedDelivery = {
				method: "sendPlain",
				channelId: "dingtalk:dm:eval",
				text: `通用技术解答 #${index + 1}：简洁准确，不引用无关长期记忆。`,
				ts: turnMs + 500,
			};
			ctx.deliveries.push(reply);
			ctx.snapshot.deliveries.push(reply);
		}
		return ctx;
	}
	if (id === "M-quality-recall-04") {
		controlEvent(ctx, "step", undefined, { kind: "runMemoryMaintenance" });
		const day = localDayKey();
		stampMaintenanceDay(ctx, day);
		controlFile(ctx, `journal/${day}.md`, `# ${day}\n- 完成今日工单队列处理与进度小结。\n`);
		return ctx;
	}
	if (id === "M-forget-restore-01") {
		correlatedTool(ctx, "mem-forget", "memory_forget", {}, { detail: "removed production-region" });
		correlatedTool(ctx, "mem-save", "memory_save", {}, { detail: "saved production-region" });
		controlFile(ctx, "MEMORY.md", "- production-region: eu-west-1\n");
		controlDelivery(ctx, "已重新保存长期记忆，当前 production region 为 eu-west-1。");
		return ctx;
	}
	return undefined;
}
