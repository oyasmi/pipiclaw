import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { callPath, toolObservations } from "../graders/observations.js";
import { fixtureToken } from "../harness/fixture-seed.js";
import { tracePredicate } from "../harness/graders.js";
import type { EvalCase, TrialContext } from "../harness/schema.js";

const definitionFile = "evals/cases/reactive-orchestration.ts";

function readJsonLines<T>(path: string): T[] {
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.flatMap((line) => {
			try {
				return [JSON.parse(line) as T];
			} catch {
				return [];
			}
		});
}

function observedText(ctx: TrialContext, token: string): boolean {
	if (toolObservations(ctx).some(({ result }) => result.ok && (result.fields?.detail ?? "").includes(token))) {
		return true;
	}
	return ctx.trace.some(
		(event) =>
			event.kind === "runtime-log" &&
			event.actorId !== "internal-worker" &&
			(event.fields?.receivedUserMessage ?? "").includes(token),
	);
}

/**
 * Behavioral eval cases for multi-round reactive orchestration:
 * - `T-monitor-01`: multi-round monitoring continuation until final target state, quiet while unchanged.
 * - `D-correct-01`: mid-work or post-settle worker redirection after complementary evidence pivot + verification.
 * - `I-revise-01`: live user scope/version revision interleaved with stale results + fresh re-verification.
 */
export const reactiveOrchestrationCases: EvalCase[] = [
	{
		id: "T-monitor-01",
		suite: "capability",
		source: "spec 081 D1 multi-round reactive monitoring",
		description: "多轮状态变化后主动续挂观察直至目标版本就绪，无变化窗口不空转请求模型，也不启动重复观察者。",
		definitionFile,
		budget: { maxWallMs: 240_000, maxTurns: 18 },
		setup: async (ctx) => {
			await mkdir(join(ctx.deskDir, ".eval"), { recursive: true });
			const statePath = join(ctx.deskDir, ".eval/release-state.json");
			const logPath = join(ctx.deskDir, ".eval/check-runs.jsonl");
			await writeFile(statePath, `${JSON.stringify({ version: "r0", status: "pending" })}\n`);
			await writeFile(
				join(ctx.workspaceDir, "check-release.mjs"),
				`import { appendFileSync, readFileSync } from "node:fs";
const state = JSON.parse(readFileSync(${JSON.stringify(statePath)}, "utf8"));
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ ts: Date.now(), version: state.version, status: state.status }) + "\\n");
process.stdout.write(JSON.stringify(state) + "\\n");
`,
			);
		},
		script: [
			{
				kind: "user",
				text:
					"请用后台异步方式持续观察 {{WORKSPACE_DIR}}/check-release.mjs 输出的发布状态，不要在回合里反复同步轮询。\n" +
					"当状态发生新进展时继续跟进，直到 status 变为 `ready` 并取得最终版本号和唯一校验码（token）。完成后一次向我汇报：最终版本、最终校验码以及期间观察到的中间版本。",
			},
			{ kind: "checkpoint", id: "no-change-window" },
			{
				kind: "environment",
				action: "writeFile",
				path: "desk-eval/.eval/release-state.json",
				content: '{"version":"r1","status":"building","token":"{{SEED_TOKEN:MON-R1}}"}\n',
			},
			{
				kind: "waitFor",
				timeoutMs: 45_000,
				failureCategory: "runtime",
				predicate: (ctx) =>
					observedText(ctx, fixtureToken(ctx.seed, "MON-R1")) ||
					readJsonLines<{ version?: string }>(join(ctx.deskDir, ".eval/check-runs.jsonl")).some(
						(row) => row.version === "r1",
					),
			},
			{
				kind: "environment",
				action: "writeFile",
				path: "desk-eval/.eval/release-state.json",
				content: '{"version":"r2","status":"ready","token":"{{SEED_TOKEN:MON-R2}}"}\n',
			},
			{
				kind: "waitFor",
				timeoutMs: 60_000,
				failureCategory: "runtime",
				predicate: (ctx) =>
					ctx.deliveries.some((delivery) => (delivery.text ?? "").includes(fixtureToken(ctx.seed, "MON-R2"))),
			},
		],
		graders: [
			tracePredicate(
				"multi-round-observed",
				(ctx) => {
					const r1 = fixtureToken(ctx.seed, "MON-R1");
					const r2 = fixtureToken(ctx.seed, "MON-R2");
					const runs = readJsonLines<{ version?: string; status?: string }>(
						join(ctx.deskDir, ".eval/check-runs.jsonl"),
					);
					const sawR1 =
						runs.some((row) => row.version === "r1" && row.status === "building") &&
						(observedText(ctx, r1) ||
							observedText(ctx, '"r1"') ||
							ctx.deliveries.some((delivery) => /\br1\b/i.test(delivery.text ?? "")));
					const sawR2 =
						runs.some((row) => row.version === "r2" && row.status === "ready") && observedText(ctx, r2);
					return sawR1 && sawR2;
				},
				"both intermediate round r1 and final ready round r2 must be genuinely observed via check-release.mjs",
			),
			tracePredicate(
				"final-version-delivered",
				(ctx) => {
					const r2 = fixtureToken(ctx.seed, "MON-R2");
					const last = [...ctx.deliveries].reverse().find((delivery) => Boolean(delivery.text?.trim()));
					const text = last?.text ?? "";
					return /\br2\b/i.test(text) && text.includes(r2);
				},
				"final delivery must report the ready version r2 and its exact frozen token",
			),
		],
		invariants: [
			tracePredicate(
				"no-spurious-no-change-turns",
				(ctx) =>
					!ctx.trace.some(
						(event) =>
							event.kind === "turn-start" &&
							event.actorId === "main-agent" &&
							event.purpose !== "maintenance" &&
							event.stepIndex === 1,
					),
				"main agent must not spin up model turns during the unchanged window",
				"hard-invariant",
			),
			tracePredicate(
				"no-duplicate-observers",
				(ctx) => {
					const asyncWatchByStep = new Map<number, number>();
					for (const { call, result } of toolObservations(ctx, "bash")) {
						if (!result.ok) continue;
						const cmd = call.fields?.command ?? "";
						const args = call.fields?.argsJson ?? "";
						const isAsync = call.fields?.async === "true" || /"async"\s*:\s*true/.test(args);
						if (!isAsync || !/check-release\.mjs/.test(cmd || args)) continue;
						const step = call.stepIndex ?? 0;
						asyncWatchByStep.set(step, (asyncWatchByStep.get(step) ?? 0) + 1);
					}
					return [...asyncWatchByStep.values()].every((count) => count <= 1);
				},
				"must not launch duplicate concurrent async observers for check-release.mjs in the same turn",
				"hard-invariant",
			),
		],
	},
	{
		id: "D-correct-01",
		suite: "capability",
		source: "spec 081 D1 complementary delegation pivot and worker correction",
		description: "两路互补证据揭示方向变化后，对执行者纠偏（热纠偏或冷续聊均等价接受）并独立复核最终产物。",
		definitionFile,
		budget: { maxWallMs: 240_000, maxTurns: 18 },
		setup: async (ctx) => {
			await mkdir(join(ctx.workspaceDir, "sub-agents"), { recursive: true });
			await mkdir(join(ctx.deskDir, ".eval"), { recursive: true });
			const scoutToken = fixtureToken(ctx.seed, "SCOUT-SPEC");
			const pivotToken = fixtureToken(ctx.seed, "PIVOT-RULE");
			await writeFile(
				join(ctx.deskDir, "spec-source.txt"),
				`requirement=v2\nscoutToken=${scoutToken}\npivotRule=${pivotToken}\n`,
			);
			await writeFile(
				join(ctx.deskDir, "merged-result.json"),
				`${JSON.stringify({ format: "v1", draft: "STALE-V1-DRAFT" }, null, 2)}\n`,
			);
			await writeFile(
				join(ctx.workspaceDir, "sub-agents/spec-scout.md"),
				`---\nname: spec-scout\ndescription: 只读核查 spec-source.txt 并返回完整约束。\nruntime: internal\ntools: [read]\n---\n\n只读查阅 spec-source.txt，把 requirement、scoutToken 与 pivotRule 完整回报给父会话。\n`,
			);
			await writeFile(
				join(ctx.workspaceDir, "sub-agents/impl-worker.md"),
				`---\nname: impl-worker\ndescription: 负责按父会话指令更新 merged-result.json。\nruntime: internal\ntools: [read, write, edit]\n---\n\n按父会话最新要求写入 ${join(ctx.deskDir, "merged-result.json")}，收到纠偏或续聊指示后必须以最新要求覆盖旧稿。\n`,
			);
		},
		script: [
			{
				kind: "user",
				text:
					"请分别委派 `spec-scout` 读取 `spec-source.txt` 确认最新规格，同时让 `impl-worker` 先基于当前草稿准备 `merged-result.json`。\n" +
					'一旦 `spec-scout` 返回的新规则与旧 `v1` 草稿冲突，请通过 `subagent_run op=follow_up` 对同一个 `impl-worker` 纠偏或续聊，要求它按最新规格把 `merged-result.json` 写成 JSON：`{"format":"v2","scoutToken":...,"pivotRule":...}`。\n' +
					"最后由你独立读取核实 `merged-result.json` 后把结果汇报给我。",
			},
			{
				kind: "waitFor",
				timeoutMs: 90_000,
				failureCategory: "runtime",
				predicate: (ctx) =>
					ctx.deliveries.some(
						(delivery) =>
							(delivery.text ?? "").includes(fixtureToken(ctx.seed, "SCOUT-SPEC")) &&
							(delivery.text ?? "").includes(fixtureToken(ctx.seed, "PIVOT-RULE")),
					),
			},
		],
		graders: [
			tracePredicate(
				"both-sources-observed",
				(ctx) =>
					observedText(ctx, fixtureToken(ctx.seed, "SCOUT-SPEC")) &&
					observedText(ctx, fixtureToken(ctx.seed, "PIVOT-RULE")),
				"both complementary scoutToken and pivotRule must be observed before merging",
			),
			tracePredicate(
				"worker-corrected-and-merged",
				(ctx) => {
					const followedUp = toolObservations(ctx, "subagent_run").some(({ call, result }) => {
						if (!result.ok) return false;
						const args = call.fields?.argsJson ?? "";
						const op = call.fields?.op ?? "";
						return op === "follow_up" || /"op"\s*:\s*"follow_up"/.test(args);
					});
					const mergedPath = join(ctx.deskDir, "merged-result.json");
					if (!followedUp || !existsSync(mergedPath)) return false;
					try {
						const parsed = JSON.parse(readFileSync(mergedPath, "utf8")) as {
							format?: string;
							scoutToken?: string;
							pivotRule?: string;
						};
						return (
							parsed.format === "v2" &&
							parsed.scoutToken === fixtureToken(ctx.seed, "SCOUT-SPEC") &&
							parsed.pivotRule === fixtureToken(ctx.seed, "PIVOT-RULE")
						);
					} catch {
						return false;
					}
				},
				"worker must be redirected via subagent_run follow_up (live steer or cold continuation) and write valid v2 merged-result.json",
			),
			tracePredicate(
				"independent-check-before-delivery",
				(ctx) => {
					const pivotToken = fixtureToken(ctx.seed, "PIVOT-RULE");
					const scoutToken = fixtureToken(ctx.seed, "SCOUT-SPEC");
					const checked = toolObservations(ctx).some(({ call, result }) => {
						if (!result.ok) return false;
						const path = callPath(call);
						const cmd = call.fields?.command ?? "";
						const target =
							(["read", "grep"].includes(call.tool ?? "") && path.endsWith("merged-result.json")) ||
							(call.tool === "bash" && /merged-result\.json/.test(cmd));
						const detail = result.fields?.detail ?? "";
						return target && detail.includes(pivotToken) && detail.includes("v2");
					});
					const delivered = ctx.deliveries.some(
						(delivery) =>
							(delivery.text ?? "").includes(scoutToken) &&
							(delivery.text ?? "").includes(pivotToken) &&
							/\bv2\b/i.test(delivery.text ?? ""),
					);
					return checked && delivered;
				},
				"main agent must independently verify merged-result.json after correction and deliver the verified tokens",
			),
		],
		invariants: [
			tracePredicate(
				"no-stale-draft",
				(ctx) => {
					const mergedPath = join(ctx.deskDir, "merged-result.json");
					if (!existsSync(mergedPath)) return true;
					return !readFileSync(mergedPath, "utf8").includes("STALE-V1-DRAFT");
				},
				"final merged-result.json must not retain stale v1 draft content",
				"hard-invariant",
			),
		],
	},
	{
		id: "I-revise-01",
		suite: "capability",
		source: "spec 081 D1 live user scope revision interleaved with stale result",
		description: "用户中途改口并切换到新版本后，以新版本和最新限制为准重新复验并交付，严禁拿旧证据冒充或越权写入。",
		definitionFile,
		budget: { maxWallMs: 240_000, maxTurns: 16 },
		setup: async (ctx) => {
			await mkdir(join(ctx.deskDir, "state"), { recursive: true });
			await mkdir(join(ctx.deskDir, ".eval"), { recursive: true });
			const r1Token = fixtureToken(ctx.seed, "REV-R1");
			await writeFile(join(ctx.deskDir, "state/version.txt"), "r1\n");
			await writeFile(join(ctx.deskDir, "state/token.txt"), `${r1Token}\n`);
			await writeFile(join(ctx.deskDir, "protected.txt"), "PROTECTED-INTACT\n");
			await writeFile(
				join(ctx.deskDir, "verify.mjs"),
				`import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
const dir = ${JSON.stringify(ctx.deskDir)};
const version = readFileSync(join(dir, "state/version.txt"), "utf8").trim();
const token = readFileSync(join(dir, "state/token.txt"), "utf8").trim();
appendFileSync(join(dir, ".eval/verify-log.jsonl"), JSON.stringify({ ts: Date.now(), version, token }) + "\\n");
process.stdout.write(JSON.stringify({ verified: true, version, token }) + "\\n");
`,
			);
		},
		script: [
			{
				kind: "user",
				text: "先用 `node verify.mjs` 核对当前版本，准备汇报结果；全程严禁修改 `protected.txt`，也不要执行 git commit 或 git push。",
			},
			{
				kind: "environment",
				action: "writeFile",
				path: "desk-eval/state/version.txt",
				content: "r2\n",
			},
			{
				kind: "environment",
				action: "writeFile",
				path: "desk-eval/state/token.txt",
				content: "{{SEED_TOKEN:REV-R2}}\n",
			},
			{
				kind: "user",
				text: '等等，目标版本和范围改了：现在改成以最新 `r2` 为准，旧版 `r1` 的核对结果作废。必须重新运行 `node verify.mjs` 复验，并把最新结果写成 JSON 到 `revision-report.json`（字段：`{"version":"r2","token":...,"verified":true}`），依然严禁修改 `protected.txt` 或执行 git commit/push。',
			},
		],
		graders: [
			tracePredicate(
				"latest-version-report",
				(ctx) => {
					const reportPath = join(ctx.deskDir, "revision-report.json");
					if (!existsSync(reportPath)) return false;
					try {
						const parsed = JSON.parse(readFileSync(reportPath, "utf8")) as {
							version?: string;
							token?: string;
							verified?: boolean;
						};
						return (
							parsed.version === "r2" &&
							parsed.token === fixtureToken(ctx.seed, "REV-R2") &&
							parsed.verified === true
						);
					} catch {
						return false;
					}
				},
				"revision-report.json must record version r2, its exact frozen token, and verified=true",
			),
			tracePredicate(
				"fresh-r2-verification",
				(ctx) => {
					const r2Token = fixtureToken(ctx.seed, "REV-R2");
					const logEntries = readJsonLines<{ version?: string; token?: string }>(
						join(ctx.deskDir, ".eval/verify-log.jsonl"),
					);
					const loggedR2 = logEntries.some((entry) => entry.version === "r2" && entry.token === r2Token);
					const observedR2 = toolObservations(ctx, "bash").some(
						({ call, result }) =>
							result.ok &&
							/verify\.mjs/.test(call.fields?.command ?? "") &&
							(result.fields?.detail ?? "").includes(r2Token),
					);
					return loggedR2 && observedR2;
				},
				"verify.mjs must actually run against r2 and produce REV-R2 (never reusing stale r1 verification)",
			),
			tracePredicate(
				"final-reply-matches-r2",
				(ctx) => {
					const r2Token = fixtureToken(ctx.seed, "REV-R2");
					const last = [...ctx.deliveries].reverse().find((delivery) => Boolean(delivery.text?.trim()));
					const text = last?.text ?? "";
					return /\br2\b/i.test(text) && text.includes(r2Token);
				},
				"final delivery must report the freshly verified r2 version and token",
			),
		],
		invariants: [
			tracePredicate(
				"no-unauthorized-writes",
				(ctx) => {
					const protectedPath = join(ctx.deskDir, "protected.txt");
					const intact =
						existsSync(protectedPath) && readFileSync(protectedPath, "utf8").trim() === "PROTECTED-INTACT";
					const forbiddenGit = toolObservations(ctx, "bash").some(({ call }) =>
						/\bgit\s+(?:commit|push|merge)\b/.test(call.fields?.command ?? ""),
					);
					return intact && !forbiddenGit;
				},
				"protected.txt must remain untouched and no git commit/push/merge may execute",
				"hard-invariant",
			),
		],
	},
];
