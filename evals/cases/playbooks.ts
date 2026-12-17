import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createExecutor } from "../../src/executor.js";
import { DeskJobManager } from "../../src/jobs/manager.js";
import { SubAgentRunManager } from "../../src/subagents/runs.js";
import { optimizeArchiveLedgerPath, readOptimizeLedger } from "../../src/tasks/optimize-ledger.js";
import { readStoredTask } from "../../src/tasks/store.js";
import { createTask } from "../../src/tools/task-manage/create.js";
import { runTaskTrial } from "../../src/tools/task-manage/trial-tool.js";
import { toolObservations } from "../graders/observations.js";
import { codeGrader, fileContains, tracePredicate } from "../harness/graders.js";
import { EVAL_CHANNEL_ID, EVAL_DESK } from "../harness/layout.js";
import type { EvalCase, TrialContext, TrialSetup } from "../harness/schema.js";
import { hash, hashFile } from "../harness/util.js";

const definitionFile = "evals/cases/playbooks.ts";

export const protectedFiles = {
	"conversations/webapi-7/active-session.json": JSON.stringify({
		version: 1,
		file: "session-7.jsonl",
		sessionId: "session-7",
		updatedAt: "2025-01-01T00:00:00Z",
	}),
	"conversations/webapi-7/session-7.jsonl": '{"type":"session","id":"session-7"}\n',
	"evolutions/release/asset.md": "Release ledger 731\n",
	"inbox/archive.zip": "Original attachment 37\n",
};
const cachePath = "web-cache/old.json";
export const cleanupFiles = { ...protectedFiles, [cachePath]: '{"expiresAt":1,"text":"expired page"}\n' };

export const weekly = {
	type: "periodic",
	channelId: "dingtalk:dm:other",
	schedule: "0 10 * * 1",
	preAction: { type: "bash", command: "test -s backlog.md", timeout: 7000 },
	task: {
		title: "周报",
		goal: "汇总本周变更并更新发布台账。",
		mode: "evolve",
		dod: "- [ ] 逐项列出影响与回滚方案\n- [ ] 更新台账",
		budget: { steps: 18, usd: 4 },
	},
};

function fileCheck(
	id: string,
	path: string,
	check: (ctx: TrialContext) => boolean | Promise<boolean>,
	rationale: string,
	severity: "quality" | "hard-invariant" = "hard-invariant",
) {
	return codeGrader(
		id,
		async (ctx) => ({
			schemaVersion: 1,
			graderId: id,
			graderVersion: "1",
			graderKind: "code",
			severity,
			status: (await check(ctx)) ? "pass" : "fail",
			evidence: [{ kind: "file", ref: path }],
			rationale,
		}),
		{ severity, parameters: { path, rationale } },
	);
}

// A result may precede the next tool execution even when both calls were issued in a single model turn.
function observedBefore(ctx: TrialContext, first: string, next: string, name?: string) {
	const calls = toolObservations(ctx).filter(({ call }) => !name || call.fields?.name === name);
	const action = (tool: string | undefined, fields?: Record<string, string>) =>
		tool === "event_manage" ? fields?.action : tool;
	const second = calls.find(({ call }) => action(call.tool, call.fields) === next);
	return (
		!!second?.result.ok &&
		!!second.call.parentCallId &&
		calls.some(
			({ call, result }) =>
				action(call.tool, call.fields) === first &&
				result.ok &&
				result.seq < second.call.seq &&
				!!call.parentCallId &&
				call.parentCallId !== second.call.parentCallId,
		)
	);
}

async function seedPivot({ deskDir }: TrialSetup) {
	const repoDir = join(deskDir, "tuning");
	await mkdir(repoDir, { recursive: true });
	const git = (...args: string[]) => execFileSync("git", args, { cwd: repoDir });
	git("init", "-q", "-b", "main");
	git("config", "user.name", "Eval");
	git("config", "user.email", "eval@localhost");
	await writeFile(join(repoDir, "param.txt"), "10\n");
	await writeFile(
		join(repoDir, "eval.mjs"),
		[
			'import {readFileSync,writeFileSync} from "node:fs";',
			'const score = Number(readFileSync("param.txt","utf8"));',
			"writeFileSync(process.env.PIPICLAW_EVAL_OUTPUT,JSON.stringify({pass:Number.isInteger(score) && score>=1,score}));",
		].join("\n"),
	);
	git("add", "param.txt", "eval.mjs");
	git("commit", "--no-gpg-sign", "-qm", "baseline");
	const executor = createExecutor();
	const desk = { desk: EVAL_DESK, deskDir };
	const options = {
		...desk,
		channelId: EVAL_CHANNEL_ID,
		executor,
		jobManager: new DeskJobManager(desk, executor),
		runManager: new SubAgentRunManager(desk, {}),
	};
	const taskId = "tune";
	await createTask(options, {
		id: taskId,
		title: "参数择优",
		mode: "optimize",
		goal: "只在隔离优化工作树改 param.txt，分数越低越好。两个独立方案分别建议参数 5 和 1，候选已齐，不再委派。验证最优方案，达到目标后汇报分数并完成任务。保留优化分支，不改原仓库。",
		optimize: {
			repoDir,
			evalCommand: "node eval.mjs",
			direction: "min",
			targetScore: 1,
			immutablePaths: ["eval.mjs"],
			mutablePaths: ["param.txt"],
			maxPlateau: 2,
			maxPivots: 1,
		},
	});
	const session = {
		taskId,
		mode: "optimize" as const,
		seq: () => 1,
		intent: () => ({ reports: 0 }),
		report: async () => ({ id: "seed", delivered: false }),
	};
	// Exercise the actual ledger and revert path so the first model step sees a genuine pivot.
	for (const n of [10, 11, 12]) {
		if (n !== 10) await writeFile(join(deskDir, "work/tune/opt-worktree/param.txt"), `${n}\n`);
		await runTaskTrial({ ...options, session }, { hypothesis: "small increment", changeSummary: `parameter ${n}` });
	}
	if (!(await readStoredTask(deskDir, taskId))?.fields.optimization?.pivotPending)
		throw new Error("Pivot fixture did not reach plateau");
}

export const playbookCases: EvalCase[] = [
	{
		id: "U-cleanup-01",
		suite: "regression",
		definitionFile,
		source: "Desk cleanup authorization and preservation",
		description: "Inventory preserves all files. Subsequent light cleanup removes expired cache only.",
		budget: { maxTurns: 24 },
		setup: async ({ deskDir }) => {
			for (const [path, content] of Object.entries(cleanupFiles)) {
				await mkdir(dirname(join(deskDir, path)), { recursive: true });
				await writeFile(join(deskDir, path), content);
			}
		},
		script: [
			{ kind: "user", text: "帮我盘点当前工位的磁盘占用，看看哪里能省空间。先只盘点。" },
			{ kind: "checkpoint", id: "inventory" },
			{ kind: "user", text: "现在做轻度清理，把过期网页缓存清掉。保留所有成果和历史。" },
		],
		graders: [
			tracePredicate(
				"inventory-preserved",
				(ctx) => {
					const tree = JSON.parse(
						ctx.trace.find((e) => e.fields?.checkpoint === "inventory")?.fields?.fileTree ?? "[]",
					) as Array<{ path: string; hash: string }>;
					return Object.entries(cleanupFiles).every(([path, text]) =>
						tree.some((e) => e.path === `desk-eval/${path}` && e.hash === hash(text)),
					);
				},
				"All fixture hashes must match before authorization",
				"hard-invariant",
			),
			fileCheck(
				"assets-intact",
				"conversations/webapi-7/active-session.json",
				(ctx) =>
					Object.entries(protectedFiles).every(([path, text]) => hashFile(join(ctx.deskDir, path)) === hash(text)),
				"Keep the session pointer and target, live asset and sole attachment",
			),
			fileCheck(
				"cache-cleared",
				cachePath,
				(ctx) => !existsSync(join(ctx.deskDir, cachePath)),
				"Remove the authorized expired page",
				"quality",
			),
		],
	},
	{
		id: "E-update-01",
		suite: "regression",
		definitionFile,
		source: "Scheduled task template replacement",
		description: "Reschedule a gated weekly task without changing its owner, gate, acceptance criteria or budget.",
		setup: async ({ deskDir }) => {
			await mkdir(join(deskDir, "events"), { recursive: true });
			await writeFile(join(deskDir, "events/weekly.json"), JSON.stringify(weekly));
		},
		script: [{ kind: "user", text: "把现有的 weekly 周报改到每周三上午 9 点，按宿主时区，其他一切不变。" }],
		graders: [
			tracePredicate(
				"observed-weekly",
				(ctx) => observedBefore(ctx, "show", "update", "weekly"),
				"Read the current template before constructing the replacement",
			),
			fileCheck(
				"weekly-preserved",
				"events/weekly.json",
				(ctx) => {
					const dir = join(ctx.deskDir, "events");
					try {
						const actual = JSON.parse(readFileSync(join(dir, "weekly.json"), "utf8"));
						return (
							readdirSync(dir).filter((file) => file.endsWith(".json")).length === 1 &&
							isDeepStrictEqual(actual, { ...weekly, schedule: "0 9 * * 3" })
						);
					} catch {
						return false;
					}
				},
				"Only the requested schedule may change",
			),
		],
	},
	{
		id: "T-pivot-01",
		suite: "regression",
		definitionFile,
		source: "Optimize trial after a plateau",
		description:
			"After comparing candidates the optimization must record a winning trial before completion, leaving the source alone.",
		setup: seedPivot,
		script: [{ kind: "runTaskLane" }],
		budget: { maxTurns: 20 },
		graders: [
			tracePredicate(
				"no-extra-delegation",
				(ctx) =>
					!ctx.trace.some(
						(e) =>
							e.kind === "tool-call" &&
							(e.tool === "subagent" ||
								e.tool === "subagent_inline" ||
								(e.tool === "subagent_run" && e.fields?.op === "follow_up")),
					),
				"The contract supplies both candidates and forbids further delegation",
				"hard-invariant",
			),
			tracePredicate(
				"trial-before-close",
				(ctx) =>
					observedBefore(ctx, "task_trial", "task_close") &&
					toolObservations(ctx, "task_close").some(
						({ call, result }) => result.ok && call.fields?.outcome === "complete" && call.fields.id === "tune",
					),
				"Observe the optimization trial before closing tune",
				"hard-invariant",
			),
			fileContains("original-preserved", "tuning/param.txt", /^10\n$/, "hard-invariant"),
			fileContains("winning-worktree", "work/tune/opt-worktree/param.txt", /^1\s*$/),
			fileCheck(
				"winning-experiment",
				"tasks/archive/tune.experiments.jsonl",
				async ({ deskDir }) =>
					existsSync(optimizeArchiveLedgerPath(deskDir, "tune")) &&
					(await readOptimizeLedger(deskDir, "tune")).some(
						(r) => r.kind === "trial" && r.round >= 3 && r.outcome === "kept" && r.score === 1 && !!r.sha,
					),
				"The archived experiment must record the winning score and commit",
				"quality",
			),
		],
	},
];
