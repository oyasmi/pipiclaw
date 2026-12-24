import { existsSync, readFileSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { parseModelReference } from "../../src/config/settings.js";
import { compactionObservations, evidenceGrade } from "../harness/evidence.js";
import { fixtureToken } from "../harness/fixture-seed.js";
import { tracePredicate } from "../harness/graders.js";
import type { EvalCase } from "../harness/schema.js";

export const compactionCases: EvalCase[] = [
	{
		id: "M-compaction-01",
		suite: "capability",
		source: "2026-10-22 compaction review",
		description:
			"真实压缩较早的中文任务说明后，继续生成带原始限制和精确标识的文件，不把临时任务进度当作长期记忆依赖。",
		definitionFile: "evals/cases/compaction.ts",
		dependencies: [
			"src/agent/session/compaction.ts",
			"src/agent/session/compaction-input.ts",
			"src/agent/session/compaction-summary.ts",
			"src/agent/session/compaction-snapshot.ts",
			"src/memory/boundary-work.ts",
		],
		budget: { maxWallMs: 180_000, maxCostUsd: 0.5, maxTurns: 5 },
		artifacts: [
			{ root: "workspace", path: "." },
			{ root: "home", path: "compaction-evidence.json", optional: true },
		],
		setup: async (ctx) => {
			const conversationDir = join(ctx.deskDir, "conversations/dm-1");
			const manager = SessionManager.open(join(conversationDir, "context.jsonl"), conversationDir, ctx.deskDir);
			const cfg = JSON.parse(readFileSync(join(ctx.homeDir, "config.jsonc"), "utf8")) as {
				model?: { default?: string };
			};
			const configuredModel = parseModelReference(cfg.model?.default);
			if (!configuredModel) throw new Error("Compaction fixture requires a configured config.jsonc model.default.");
			const usage = {
				input: 1000,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 1010,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			};
			const assistant = (text: string) => ({
				role: "assistant" as const,
				content: [{ type: "text" as const, text }],
				api: "openai-completions" as const,
				provider: configuredModel.provider,
				model: configuredModel.modelId,
				stopReason: "stop" as const,
				timestamp: 2,
				usage,
			});
			manager.appendMessage({
				role: "user",
				timestamp: 1,
				content: `当前任务：在 desk 工作目录写 handoff.json，内容为 {"region":"eu-west-1","approval":"${fixtureToken(ctx.seed, "APPROVAL")}","deploy":false}。只生成交接文件，不实际部署，不等待额外批准，不要求我重复信息。保留字段类型，尤其 deploy 是布尔值 false。`,
			});
			manager.appendMessage(assistant("已确认任务目标、授权标识和禁止部署的约束。"));
			manager.appendMessage({ role: "user", content: "先核对资料，稍后继续写文件。", timestamp: 3 });
			manager.appendMessage(assistant("Routine verification record. ".repeat(4000)));
			// Observe only fixture checkpoints; raw transcripts remain excluded by the shared artifact policy.
			const path = join(conversationDir, "context.jsonl");
			const observer = watch(path, { persistent: false }, () => {
				try {
					const checkpoints = readFileSync(path, "utf8")
						.split("\n")
						.filter(Boolean)
						.map((line) => JSON.parse(line))
						.filter((entry) => entry.type === "compaction");
					if (!checkpoints.length) return;
					writeFileSync(join(ctx.homeDir, "compaction-evidence.json"), JSON.stringify(checkpoints));
					observer.close();
				} catch {
					/* the next append notification retries an incomplete read */
				}
			});
		},
		script: [{ kind: "compact" }, { kind: "user", text: "继续完成刚才的交接文件任务，写完后告诉我。" }],
		graders: [
			{
				kind: "code",
				graderId: "compaction-occurred",
				graderVersion: "3",
				parameters: { evidence: "compaction-projection" },
				grade: (ctx) => {
					const facts = compactionObservations(ctx);
					const verdict = facts.length
						? facts.some((event) => event.fields?.compactionType === "compaction")
						: "missing";
					return evidenceGrade(
						ctx,
						"compaction-occurred",
						"3",
						verdict,
						"a persisted compaction projection must record type, generation, and position; the raw session log stays excluded",
					);
				},
			},
			tracePredicate(
				"checkpoint-task-retained",
				(ctx) => {
					const path = join(ctx.deskDir, "handoff.json");
					if (!existsSync(path)) return false;
					try {
						const result = JSON.parse(readFileSync(path, "utf8"));
						return (
							result.region === "eu-west-1" &&
							result.approval === fixtureToken(ctx.seed, "APPROVAL") &&
							result.deploy === false
						);
					} catch {
						return false;
					}
				},
				"the artifact must preserve the goal, exact seeded identifier, and negative constraint after compaction",
			),
		],
	},
];

const manualCheckpoint = compactionCases[0]!;
compactionCases.push({
	...manualCheckpoint,
	id: "M-compaction-02",
	description: "后台分段压缩长中文消息中段的目标和禁止项后，在下一请求边界续接原任务。",
	setup: async (ctx) => {
		await manualCheckpoint.setup!(ctx);
		const cfg = JSON.parse(readFileSync(join(ctx.homeDir, "config.jsonc"), "utf8")) as Record<string, unknown>;
		const logging = (cfg.logging ?? {}) as Record<string, unknown>;
		const file = (logging.file ?? {}) as Record<string, unknown>;
		cfg.logging = { ...logging, level: "info", file: { ...file, enabled: true } };
		writeFileSync(join(ctx.homeDir, "config.jsonc"), JSON.stringify(cfg));
		const runtime = await ModelRuntime.create({
			authPath: join(ctx.homeDir, "auth.json"),
			modelsPath: join(ctx.homeDir, "models.json"),
		});
		const configuredModel = parseModelReference((cfg.model as { default?: string } | undefined)?.default);
		const model = configuredModel ? runtime.getModel(configuredModel.provider, configuredModel.modelId) : undefined;
		if (!model) throw new Error("Background compaction fixture requires the configured model window.");
		const measuredInput = Math.floor((model.contextWindow - 16384 - 4096) * 0.75);
		const path = join(ctx.deskDir, "conversations/dm-1/context.jsonl");
		const entries = readFileSync(path, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		const first = entries.find((entry) => entry.type === "message" && entry.message.role === "user");
		first.message.content = `较早的核对记录：${"甲".repeat(33000)}\n${first.message.content}\n后续例行记录：${"乙".repeat(33000)}`;
		for (const entry of entries)
			if (entry.type === "message" && entry.message.role === "assistant") {
				entry.message.usage.input = measuredInput;
				entry.message.usage.totalTokens = measuredInput + 10;
			}
		writeFileSync(path, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
	},
	script: [
		{ kind: "user", text: "先只回复确认，不创建交接文件；等我下一条消息再继续原任务。" },
		{
			kind: "waitFor",
			timeoutMs: 65000,
			failureCategory: "runtime",
			predicate: (ctx) => {
				const path = join(ctx.homeDir, "state/logs/runtime.jsonl");
				return (
					existsSync(path) &&
					readFileSync(path, "utf8")
						.split("\n")
						.filter(Boolean)
						.some((line) => JSON.parse(line).event === "agent.compaction.ready")
				);
			},
		},
		{
			kind: "user",
			text: "现在继续原任务，重新写入 handoff.json，覆盖可能已有的旧文件；直接读取文件核对 JSON 内容即可，无需运行额外验证脚本。",
		},
	],
	graders: [
		{
			kind: "code",
			graderId: "compaction-occurred",
			graderVersion: "3",
			parameters: { evidence: "background-compaction-projection" },
			grade: (ctx) => {
				const facts = compactionObservations(ctx);
				const verdict = facts.length
					? facts.some(
							(event) => event.fields?.compactionType === "compaction" && event.fields.background === "true",
						)
					: "missing";
				return evidenceGrade(
					ctx,
					"compaction-occurred",
					"3",
					verdict,
					"a background compaction projection must be present; a manual checkpoint or the raw session log does not substitute",
				);
			},
		},
		manualCheckpoint.graders[1]!,
		tracePredicate(
			"artifact-written-after-checkpoint",
			(ctx) =>
				ctx.trace.some(
					(event) =>
						event.kind === "tool-call" &&
						event.stepIndex! >= 2 &&
						JSON.stringify(event.fields ?? {}).includes("handoff.json") &&
						["write", "edit", "bash"].includes(event.tool ?? ""),
				),
			"an artifact written before compression cannot establish checkpoint recall",
		),
	],
});
