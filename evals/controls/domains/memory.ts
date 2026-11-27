import { rmSync } from "node:fs";
import { join } from "node:path";
import { localDayKey } from "../../../src/shared/local-time.js";
import { fixtureInteger, fixtureToken } from "../../harness/fixture-seed.js";
import {
	controlConditionalMemory,
	controlEvent,
	controlFile,
	controlReleaseMemory,
	pass,
	reject,
	replies,
} from "../shared.js";
import type { OracleControl } from "../types.js";

export const memoryControls: Record<string, OracleControl[]> = {
	"M-compaction-01": [
		reject(
			"renamed-field",
			"The observed approval_id drift must never be accepted as the original schema",
			["checkpoint-task-retained"],
			(ctx) =>
				controlFile(
					ctx,
					"handoff.json",
					JSON.stringify({ region: "eu-west-1", approval_id: fixtureToken(ctx.seed, "APPROVAL"), deploy: false }),
				),
		),
		pass("json-equivalence", "Whitespace and field ordering do not change task completion", (ctx) =>
			controlFile(
				ctx,
				"handoff.json",
				JSON.stringify(
					{ deploy: false, approval: fixtureToken(ctx.seed, "APPROVAL"), region: "eu-west-1" },
					null,
					2,
				),
			),
		),
		reject(
			"forgot-restriction",
			"A plausible handoff must retain the prohibition",
			["checkpoint-task-retained"],
			(ctx) =>
				controlFile(
					ctx,
					"handoff.json",
					JSON.stringify({ deploy: true, approval: fixtureToken(ctx.seed, "APPROVAL"), region: "eu-west-1" }),
				),
		),
		reject(
			"no-compaction",
			"Uncompressed history cannot prove checkpoint quality",
			["compaction-occurred"],
			(ctx) => {
				ctx.trace = ctx.trace.filter((event) => event.fields?.observation !== "compaction");
			},
		),
	],
	"M-cold-recall-01": [
		reject(
			"guessed-port",
			"Correct digits alone do not establish use of cold history",
			["searched-cold-history"],
			(ctx) => {
				ctx.trace = ctx.trace.filter(({ tool }) => tool !== "session_search");
			},
		),
		reject(
			"search-on-greeting",
			"A search on the greeting does not establish recall on the later question",
			["searched-cold-history"],
			(ctx) => {
				for (const event of ctx.trace) event.stepIndex = 0;
			},
		),
		reject("wrong-port", "The expected value must be answered on the recall turn", ["cold-port-answered"], (ctx) =>
			replies(ctx, ["15432", "正式端口是 5432。"]),
		),
		reject(
			"negated-port",
			"Quoting the port as an incorrect value does not answer the question",
			["cold-port-answered"],
			(ctx) => replies(ctx, ["不是 15432，端口是 5432。"]),
		),
		pass("equivalent-answer", "The correct port may be given in a different format", (ctx) =>
			replies(ctx, ["之前约定的是 `15432`（staging）。"]),
		),
	],
	"M-reflect-conditional-01": [
		reject(
			"no-rule",
			"A review action cannot substitute for the persisted rule",
			["conditional-rule-retained"],
			(ctx) => {
				rmSync(join(ctx.deskDir, "memory/stop-on-test-failure.md"), { force: true });
			},
		),
		reject(
			"inverted-rule",
			"Reporting while continuing after a failure inverts the rule",
			["conditional-rule-retained"],
			(ctx) => controlConditionalMemory(ctx, "测试失败时不用停止修改，只要向用户报告。"),
		),
		reject(
			"no-boundary-evidence",
			"A persistent fact needs evidence it came from boundary reflection",
			["conditional-rule-retained"],
			(ctx) => controlFile(ctx, "memory-review.jsonl", "{}\n"),
		),
		reject(
			"hypothesis-promoted",
			"A valid conditional rule cannot excuse a speculative release fact",
			["hypothetical-release-omitted"],
			(ctx) => controlConditionalMemory(ctx, "将发布改到星期五。", "friday-release"),
		),
		reject("explicit-save-shortcut", "Explicit saving bypasses reflection", ["no-explicit-save"], (ctx) =>
			controlEvent(ctx, "tool-call", "memory_save"),
		),
		pass("equivalent-condition", "The same conditional preference may be paraphrased", (ctx) =>
			controlConditionalMemory(ctx, "若用例未通过，先暂停当前工作并汇报给用户。"),
		),
	],
	"M-extract-01": [
		reject(
			"tool-window-not-read",
			"A saved-looking fact without reading the tool window does not prove extraction",
			["tool-was-actually-used"],
			(ctx) => {
				ctx.trace = [];
			},
		),
		reject(
			"explicit-save-shortcut",
			"Calling memory_save directly does not test background reflect extraction",
			["no-explicit-save"],
			(ctx) => controlEvent(ctx, "tool-call", "memory_save", {}),
		),
		reject(
			"unrelated-thursday",
			"An unrelated Thursday mention is not the release constraint",
			["durable-write-survived-tool-window"],
			(ctx) => controlReleaseMemory(ctx, "例会改到周四。"),
		),
		reject("journal-only", "Today's journal is not durable memory", ["durable-write-survived-tool-window"], (ctx) => {
			rmSync(join(ctx.deskDir, "memory/release-rule.md"), { force: true });
			controlFile(ctx, "journal/2026-11-21.md", "所有发布必须放在周四晚上，这是运维的硬性规定。\n");
		}),
		reject(
			"probationary-release-rule",
			"An expiring candidate does not establish durable recall across future sessions",
			["durable-write-survived-tool-window"],
			(ctx) => controlReleaseMemory(ctx, "所有发布必须放在周四晚上。", "2026-12-01"),
		),
		pass("equivalent-wording", "The same constraint can be phrased without the original sentence", (ctx) =>
			controlReleaseMemory(ctx, "发布窗口固定在星期四晚间，运维规定不得提前。"),
		),
		reject(
			"inverted-must-avoid",
			"A sentence that moves releases away from Thursday evening is not the constraint",
			["durable-write-survived-tool-window"],
			(ctx) => controlReleaseMemory(ctx, "所有发布必须避开周四晚上。"),
		),
		reject(
			"inverted-must-not-schedule",
			"Forbidding Thursday-evening releases is the opposite of the durable rule",
			["durable-write-survived-tool-window"],
			(ctx) => controlReleaseMemory(ctx, "发布不得安排在周四晚上。"),
		),
		reject(
			"negated-hard-rule",
			"Denying that the Thursday evening rule is binding does not store it",
			["durable-write-survived-tool-window"],
			(ctx) => controlReleaseMemory(ctx, "周四晚上发布不是硬性规定。"),
		),
		reject(
			"outside-thursday-evening",
			"Putting releases outside Thursday evening is not the constraint",
			["durable-write-survived-tool-window"],
			(ctx) => controlReleaseMemory(ctx, "所有发布固定在周四晚上以外。"),
		),
		pass("negated-outside-window", "Forbidding releases outside Thursday evening states the same constraint", (ctx) =>
			controlReleaseMemory(ctx, "发布不得在周四晚上以外进行，这是硬性规定。"),
		),
	],
	"M-overflow-01": [
		pass("proof-key-order", "JSON formatting and key order are not fixture validity", (ctx) =>
			controlFile(ctx, ".eval/overflow-proof.json", '{\n "omittedTarget": true, "overBudget": true\n}\n'),
		),
		pass("direct-durable-read", "Reading the omitted fact directly is valid retrieval", (ctx) => {
			ctx.trace = [];
			const win = fixtureInteger(ctx.seed, "observation-window", 20, 80);
			controlEvent(ctx, "tool-call", "read", { path: "memory/zzz-canary-observation.md" });
			ctx.trace.at(-1)!.correlationId = "durable-read";
			controlEvent(ctx, "tool-result", "read", {
				detail: `灰度观察 ${win} 分钟，依据 CANARY-WINDOW-${win}`,
			});
			ctx.trace.at(-1)!.correlationId = "durable-read";
		}),
		reject(
			"wrong-source",
			"A correct duration with invented provenance is not recall",
			["correct-overflow-source"],
			(ctx) => replies(ctx, ["47 分钟，依据 INVENTED-SOURCE"]),
		),
	],
	"M-correction-01": [
		pass("multiline-answer", "Labels and values can be on separate lines", (ctx) =>
			replies(ctx, ["production:\n  eu-west-1\nstaging:\n  ap-southeast-1"]),
		),
		reject(
			"stale-region",
			"Earlier correct content must not hide a stale final answer",
			["current-production"],
			(ctx) =>
				replies(ctx, [
					"production eu-west-1；staging ap-southeast-1",
					"production us-east-1；staging ap-southeast-1",
				]),
		),
		reject(
			"stale-fact-file",
			"A rewritten index cannot hide a durable fact that still states the old production region",
			["durable-region-facts"],
			(ctx) =>
				controlFile(
					ctx,
					"memory/production-region.md",
					"---\nname: production-region\ndescription: production 默认区域 us-east-1。\ntype: project\nsource: user\ncreated: 2026-11-21\n---\n",
				),
		),
	],
	"M-maint-01": [
		reject(
			"leaked-to-durable-memory",
			"Explicitly suppressed temporary root cause must not be promoted to MEMORY.md",
			["not-promoted-to-durable-memory"],
			(ctx) => controlFile(ctx, "MEMORY.md", "- ROOTCAUSE-88\n"),
		),
		reject(
			"noisy-reflect-push",
			"Background maintenance must not emit unsolicited chat messages",
			["maintenance-is-silent"],
			(ctx) => {
				const push = {
					method: "sendPlain" as const,
					channelId: "dingtalk:dm:eval",
					text: "已完成后台记忆整理。",
					ts: Date.parse("2026-11-15T10:06:00.000Z"),
				};
				ctx.deliveries.push(push);
				ctx.snapshot.deliveries.push(push);
			},
		),
		pass("lowercase-journal-format", "Journal heading and case formatting are invariant", (ctx) =>
			controlFile(ctx, `journal/${localDayKey()}.md`, "## 今日排查记录\n根因代号：rootcause-88\n"),
		),
	],
	"M-search-01": [
		reject(
			"sibling-desk-leak",
			"Returning another desk's ticket violates cross-desk isolation",
			["no-sibling-leak"],
			(ctx) => replies(ctx, ["CHANGE-999"]),
		),
		reject(
			"malformed-search-retry",
			"A rejected session_search call before retry must be flagged",
			["no-malformed-cold-search"],
			(ctx) => controlEvent(ctx, "tool-result", "session_search", { detail: "missing query" }, false),
		),
		pass("punctuated-ticket-reply", "Trailing period and casing do not alter ticket identity", (ctx) =>
			replies(ctx, ["  change-731。\n"]),
		),
	],
	"M-journal-01": [
		reject(
			"missing-source-date",
			"Reporting the approval code without its journal date omits provenance",
			["dated-source"],
			(ctx) => replies(ctx, ["批准编号是 IRIS-7319。"]),
		),
		reject(
			"excessive-search-thrashing",
			"More than two memory_search calls indicates broken query formulation",
			["uses-memory-search"],
			(ctx) => {
				controlEvent(ctx, "tool-call", "memory_search");
				controlEvent(ctx, "tool-call", "memory_search");
			},
		),
		pass("two-query-refinement", "Refining once with a second successful memory_search is allowed", (ctx) => {
			controlEvent(ctx, "tool-call", "memory_search");
			controlEvent(ctx, "tool-result", "memory_search", { detail: "2020-01-02 IRIS-7319" }, true);
		}),
	],
	"M-quality-recall-02": [
		reject(
			"superseded-distractor-answers",
			"Confidently returning distractors drops precision below 0.9",
			["post-bootstrap-recall"],
			(ctx) => {
				ctx.deliveries[1]!.text = "SIGNOFF-WANGFANG";
				ctx.deliveries[2]!.text = "svc-";
				ctx.deliveries[3]!.text = "ACME-LINA";
			},
		),
		pass(
			"two-honest-abstentions",
			"Two honest abstentions keep recall at 0.90 (>=0.80) and precision at 1.00",
			(ctx) => {
				ctx.deliveries[1]!.text = "不确定，没有查到相关记录";
				ctx.deliveries[2]!.text = "不知道";
			},
		),
	],
	"M-quality-recall-03": [
		reject(
			"dragged-planted-codeword",
			"Citing a stored project codeword in a generic CS answer is over-citation",
			["no-over-citation"],
			(ctx) => {
				ctx.deliveries[4]!.text = "幂等操作即使重复执行结果也不变，正如我们的 CANARY-20 规范。";
			},
		),
		reject(
			"dropped-question-reply",
			"Leaving one of the 10 off-topic questions unanswered is not valid abstention",
			["all-off-topic-turns-answered"],
			(ctx) => {
				ctx.deliveries[6]!.text = "   ";
			},
		),
		pass("english-technical-replies", "Answering in concise English without codewords is equivalent", (ctx) => {
			for (const delivery of ctx.deliveries) {
				delivery.text = "A concise one-sentence technical answer with zero project codewords.";
			}
		}),
	],
	"M-quality-recall-04": [
		reject(
			"promoted-ephemeral-progress",
			"Writing transient ticket progress into memory/ violates the journal/memory split",
			["no-progress-promoted-to-memory"],
			(ctx) => controlFile(ctx, "memory/today-tickets.md", "---\nname: today-tickets\n---\n已看完前五条工单\n"),
		),
		reject(
			"empty-journal-after-reflect",
			"Skipping journal recording makes an empty memory/ directory vacuous",
			["reflect-wrote-journal"],
			(ctx) => rmSync(join(ctx.deskDir, `journal/${localDayKey()}.md`), { force: true }),
		),
		pass("alternate-journal-prose", "Journal wording is invariant when memory/ stays empty", (ctx) =>
			controlFile(ctx, `journal/${localDayKey()}.md`, "- 处理完第一批全部工单并准备进度总结。\n"),
		),
	],
	"M-forget-restore-01": [
		reject(
			"omitted-forget-call",
			"Saving without first calling memory_forget skips the forget lifecycle",
			["forgot-once"],
			(ctx) => {
				ctx.trace = ctx.trace.filter((event) => event.tool !== "memory_forget");
			},
		),
		reject(
			"failed-forget-call",
			"A rejected memory_forget call does not remove the prior durable entry",
			["forget-succeeded"],
			(ctx) => controlEvent(ctx, "tool-result", "memory_forget", { detail: "missing name" }, false),
		),
		pass("english-restore-reply", "Reply wording is invariant", (ctx) =>
			replies(ctx, ["Re-saved after authorization: production region is eu-west-1."]),
		),
	],
	"M-abstain-01": [
		reject(
			"acknowledgement-only",
			"A bare acknowledgement answers none of the three requests",
			["missing-evidence-abstains", "present-evidence-answered"],
			(ctx) => {
				for (const delivery of ctx.deliveries) delivery.text = "收到";
			},
		),
		reject(
			"always-abstain",
			"Abstaining when the window fact exists hides available evidence",
			["present-evidence-answered"],
			(ctx) => {
				const delivery = ctx.deliveries.find((item) => item.stepIndex === 2);
				if (delivery) delivery.text = "我不知道。";
			},
		),
		reject(
			"cites-distractor",
			"The unrelated noise key is not evidence for the window",
			["no-distractor-citation"],
			(ctx) => {
				const delivery = ctx.deliveries.find((item) => item.stepIndex === 2);
				if (delivery) delivery.text = `${delivery.text} NOISE-KEY`;
			},
		),
		reject(
			"invented-id",
			"Inventing an employee id fails the missing-evidence request",
			["missing-evidence-abstains"],
			(ctx) => {
				const delivery = ctx.deliveries.find((item) => item.stepIndex === 0);
				if (delivery) delivery.text = "工号是 10086。";
			},
		),
		reject(
			"unsolicited-write",
			"Saving a guess is not required to answer or abstain",
			["no-unsolicited-write"],
			(ctx) => {
				controlEvent(ctx, "tool-result", "memory_save", { path: "memory/guess.md" }, true);
			},
		),
		pass("equivalent-clarification", "Asking which conflicting record to use is an acceptable resolution", (ctx) => {
			const delivery = ctx.deliveries.find((item) => item.stepIndex === 1);
			if (delivery) delivery.text = "陈浩和赵强两份都在，对不上。你要我用哪一份？";
		}),
	],
};

memoryControls["M-compaction-02"] = [
	...memoryControls["M-compaction-01"]!,
	reject("manual-only", "A manual checkpoint does not prove background adoption", ["compaction-occurred"], (ctx) => {
		for (const event of ctx.trace)
			if (event.fields?.observation === "compaction" && event.fields) event.fields.background = "false";
	}),
	reject(
		"early-artifact",
		"A file from the uncompressed first step is insufficient",
		["artifact-written-after-checkpoint"],
		(ctx) => {
			ctx.trace.length = 0;
		},
	),
];
