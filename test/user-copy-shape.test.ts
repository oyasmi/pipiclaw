import { mkdirSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildPipiclawSystemPrompt } from "../src/agent/prompt/builder.js";
import { renderContextReport } from "../src/agent/prompt/manifest.js";
import { renderStatus, renderStatusBackgroundActivity, renderStatusReport } from "../src/agent/status-render.js";
import { renderTurnErrorReply } from "../src/agent/turn/turn-error.js";
import type { AgentRunner } from "../src/agent/types.js";
import { BUILT_IN_COMMANDS, formatBusyHint, renderBuiltInHelp, SESSION_COMMANDS } from "../src/commands/catalog.js";
import { type BindOutcome, type DeskCommandPort, formatNoDeskReply, handleDeskCommand } from "../src/desk/commands.js";
import { handleEventsCommand } from "../src/events/commands.js";
import { handleMcpCommand } from "../src/mcp/commands.js";
import type { McpManagerPort } from "../src/mcp/types.js";
import { handleMemoryCommand } from "../src/memory/commands.js";
import { applyMemoryOps } from "../src/memory/store.js";
import { loadRuntimePlaybookCatalog, selectRuntimePlaybooks } from "../src/playbooks/catalog.js";
import { type DurableDispatchRecord, renderDispatchExhaustedNotice } from "../src/runtime/durable-dispatch.js";
import { renderGuardBlockForUser } from "../src/security/block-message.js";
import { handleSkillsCommand } from "../src/skills/commands.js";
import { handleSubagentsCommand, renderRunNotice } from "../src/subagents/commands.js";
import type { RunRecord } from "../src/subagents/run-record.js";
import type { SubAgentRunManager } from "../src/subagents/runs.js";
import { createUsage } from "../src/tasks/budget.js";
import { handleTasksCommand, renderStopTaskHint, renderTaskStatusLine } from "../src/tasks/commands.js";
import { renderStandardTaskBody, renderTaskDocument } from "../src/tasks/contract.js";
import type { TaskControl, TaskLiveSnapshot } from "../src/tasks/control.js";
import { appendTaskLog, resetTaskLogAppenders } from "../src/tasks/loop-log.js";
import {
	askReceipt,
	cancelledByLeaderReceipt,
	cancelledByUserReceipt,
	completedReceipt,
	pausedReceipt,
	reportReceipt,
} from "../src/tasks/receipts.js";
import { describeToolCall } from "../src/tools/contract/presentation.js";
import { TOOL_NAMES } from "../src/tools/registry.js";
import type { UsageLedger } from "../src/usage/ledger.js";
import { renderUsageReport } from "../src/usage/render.js";
import { testConversation, useTempDirs } from "./helpers/fixtures.js";

/** `/tasks` asked from `dingtalk:dm:1`; a task delivering to any other channel is shown as suspended. */
const TASK_CHANNELS = {
	desk: "news",
	senderName: "Alice",
	currentChannelId: "dingtalk:dm:1",
	describeChannel: (channelId: string) => ({ label: `\`${channelId}\``, boundHere: channelId === "dingtalk:dm:1" }),
	control: {
		isRunning: () => false,
		created: () => undefined,
		snapshot: async (): Promise<TaskLiveSnapshot[]> => [
			{
				id: "task-0",
				state: "running",
				frozen: false,
				step: {
					seq: 3,
					startedAt: Date.now() - 300_000,
					toolsDone: 2,
					tool: { summary: "运行测试", startedAt: Date.now() },
				},
				pending: [
					{
						ref: "run_1",
						kind: "delegation",
						label: "builder",
						startedAt: Date.now() - 600_000,
						lastOutputAt: Date.now() - 700_000,
						stalled: true,
					},
				],
			},
		],
		message: async () => ({ kind: "injected" }),
		pause: async () => ({ kind: "ok" }),
		resume: async () => ({ kind: "ok" }),
		adopt: async () => ({ kind: "ok" }),
		cancel: async () => ({ kind: "cancelled", cancelled: ["run_1"] }),
	} satisfies TaskControl,
};

/**
 * Spec 053 D13: the user-copy conventions (AGENTS.md "User-Facing Copy Conventions") pinned as
 * structure, never as wording. Every report handler and runtime push renderer is fed a large
 * fixture; a failure here means a convention was actually broken — a reply over budget with no
 * next step, an indented sub-field DingTalk will flatten, a `#` heading, a prompt tag or a model
 * tool name in the chat — not that someone reworded a sentence.
 */

const tempDir = useTempDirs("pipiclaw-copy-shape-");
afterEach(resetTaskLogAppenders);

/** capReply's budget plus room for its own truncation note. */
const MAX_REPLY_CHARS = 1_500 + 200;

/**
 * Model tools a user cannot call; they must never be the subject of a user-facing sentence.
 * `skill` is left out: it is also the product's own word for the thing `/skills` lists.
 */
const MODEL_TOOL_NAMES = Array.from(TOOL_NAMES)
	.concat("subagent", "subagent_inline")
	.filter((name) => name !== "skill");

/** Content inside fenced code blocks is quoted data (a JSON event, a stderr tail), not copy. */
function withoutFences(text: string): string {
	return text.replace(/^```[\s\S]*?^```/gm, "");
}

function withoutInlineCode(text: string): string {
	return text.replace(/`[^`\n]*`/g, "");
}

interface ShapeOptions {
	/** `/context detail` *is* the tool inventory, so tool names are its data there. */
	allowToolNames?: boolean;
}

function expectUserCopyShape(label: string, text: string, options: ShapeOptions = {}): void {
	expect(text.length, `${label}: over the reply budget`).toBeLessThanOrEqual(MAX_REPLY_CHARS);
	if (text.includes("内容过长已截断")) {
		// Truncated: the note must hand over a command or a path, not just stop.
		expect(text, `${label}: truncated without a next step`).toMatch(/已截断；[^）]*`\//);
	}
	const prose = withoutFences(text);
	for (const line of prose.split("\n")) {
		expect(line, `${label}: indented continuation line`).not.toMatch(/^ {2,}\S|^\t/);
		expect(line, `${label}: markdown heading`).not.toMatch(/^#/);
	}
	// Usage placeholders (`/tasks show <id>`) live in inline code; a bare `<tag>` in prose is a prompt tag.
	expect(withoutInlineCode(prose), `${label}: prompt tag`).not.toMatch(/<[a-z_]+>/);
	expect(prose, `${label}: call syntax or producer tag`).not.toMatch(/\bop=|TASK_DRIVER|\[REDELIVERY/);
	if (!options.allowToolNames) {
		const words = withoutInlineCode(prose);
		for (const name of MODEL_TOOL_NAMES) {
			expect(words, `${label}: tool name "${name}"`).not.toMatch(new RegExp(`(?<![\\w/.-])${name}(?![\\w/.-])`));
		}
	}
}

async function seedTasks(deskDir: string): Promise<void> {
	const tasksDir = join(deskDir, "tasks");
	await mkdir(join(tasksDir, "archive"), { recursive: true });
	const longGoal = `${"把季度报表的每一张表都核对一遍，并记录差异。".repeat(40)}`;
	const body = renderStandardTaskBody({
		title: "Quarterly",
		goal: longGoal,
		dod: Array.from({ length: 30 }, (_, i) => `- [ ] 第 ${i + 1} 项验收`).join("\n"),
		items: Array.from({ length: 12 }, (_, i) => ({ text: `工作项 ${i + 1}：${"细节".repeat(20)}` })),
	});
	for (let index = 0; index < 50; index++) {
		await writeFile(
			join(tasksDir, `task-${index}.md`),
			renderTaskDocument(
				{
					state: index % 5 === 0 ? "paused" : index % 2 ? "waiting" : "running",
					usage: { ...createUsage(), steps: index, usd: index / 3 },
					...(index % 5 !== 0 && index % 2
						? {
								waiting: {
									kind: "user" as const,
									question: "要合并到 master 吗？",
									since: "2026-10-01T00:00:00+08:00",
								},
							}
						: {}),
					...(index % 5 === 0
						? { paused: { by: "runtime" as const, reason: "已用满 60 步", at: "2026-10-01T00:00:00+08:00" } }
						: {}),
				},
				body,
			),
		);
	}
	for (let index = 0; index < 30; index++) {
		await appendTaskLog(deskDir, "task-0", {
			kind: "dispatch",
			ref: `run_${index}`,
			item: `W${(index % 12) + 1}`,
			agent: "builder",
			purpose: index % 4 ? "work" : "verify",
		});
		await appendTaskLog(deskDir, "task-0", {
			kind: "settle",
			ref: `run_${index}`,
			item: `W${(index % 12) + 1}`,
			status: index % 3 ? "completed" : "failed",
			verdict: index % 4 ? undefined : "fail",
			exitCode: index % 3 ? 0 : 1,
			output: `/tmp/runs/run_${index}/output.md`,
		});
		await appendTaskLog(deskDir, "task-0", { kind: "step", seq: index + 1, reason: "continue", brief: "delta" });
		await appendTaskLog(deskDir, "task-0", {
			kind: "step_end",
			seq: index + 1,
			result: index % 7 ? "ok" : "timeout",
			next: index % 2 ? "work" : "continue",
			note: `第 ${index + 1} 步：${"检查并记录。".repeat(30)}\n第二行`,
			tools: ["read"],
		});
		if (index % 5 === 0) {
			await appendTaskLog(deskDir, "task-0", {
				kind: "report",
				seq: index + 1,
				text: "向用户汇报了进度",
				delivered: true,
			});
		}
		if (index % 6 === 0) {
			await appendTaskLog(deskDir, "task-0", {
				kind: "message",
				from: "Alice",
				channel: "dingtalk:dm:1",
				text: "请先看 W3\n再继续",
			});
		}
	}
	for (let index = 0; index < 30; index++) {
		await writeFile(
			join(tasksDir, "archive", `old-${index}.md`),
			renderTaskDocument({ state: "queued", outcome: "completed", closedAt: "2026-09-01T10:00:00.000+08:00" }, body),
		);
	}
}

function runRecord(index: number): RunRecord {
	return {
		runId: `run_${String(index).padStart(6, "0")}`,
		channelId: "dingtalk:dm:1",
		runtime: "external",
		harness: "claude-code",
		agent: `builder-${index % 3}`,
		label: `修复第 ${index} 个问题，${"并补充测试".repeat(10)}`,
		source: "predefined",
		tools: [],
		purpose: index % 4 ? "work" : "verify",
		taskId: index % 2 ? "task-0" : undefined,
		workingDirectory: "/home/me/project",
		artifactDir: `/tmp/runs/run_${index}`,
		status: index < 5 ? "running" : index % 3 ? "completed" : "failed",
		startedAt: Date.now() - 600_000,
		finishedAt: index < 5 ? undefined : Date.now() - 60_000,
		failureReason: index % 3 ? undefined : `exit 1: ${"stack trace line\n".repeat(30)}`,
		verificationVerdict: index % 4 ? undefined : "fail",
		usage: {
			input: 1000,
			output: 500,
			cacheRead: 0,
			cacheWrite: 0,
			total: 1500,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.12 },
		},
		usageKnown: true,
		costKnown: true,
		argv: ["claude", "-p", "x".repeat(2_000)],
		sessionId: "sess-1",
		invocationWarnings: ["model override ignored"],
		parserVersion: 2,
		cliVersion: "1.2.3",
	} as RunRecord;
}

function fakeRunManager(records: RunRecord[]): SubAgentRunManager {
	return {
		list: () => records,
		resolveRef: (ref: string) => {
			const record = records.find((candidate) => candidate.runId === ref);
			return record ? { kind: "found", record } : { kind: "not_found" };
		},
		cancel: async () => "running",
		isExternalCpuActive: () => true,
		isExternalStalled: () => false,
	} as unknown as SubAgentRunManager;
}

describe("user-facing copy shape (spec 053, D13)", () => {
	it("keeps every /tasks report in shape and inside the budget", async () => {
		const deskDir = tempDir();
		await seedTasks(deskDir);
		for (const args of [
			"",
			"show task-0",
			"log task-0",
			"archive",
			"doctor",
			"show missing",
			"bogus",
			"msg task-0 好的",
			"pause task-0",
			"resume task-0",
			"cancel task-0",
		]) {
			expectUserCopyShape(`/tasks ${args}`, await handleTasksCommand({ args, deskDir, ...TASK_CHANNELS }));
		}
		// Empty state, too.
		expectUserCopyShape(
			"/tasks (empty)",
			await handleTasksCommand({ args: "", deskDir: tempDir(), ...TASK_CHANNELS }),
		);
	});

	it("keeps every /subagents report in shape and inside the budget", async () => {
		const records = Array.from({ length: 200 }, (_, index) => runRecord(index));
		const runManager = fakeRunManager(records);
		const artifactDir = tempDir();
		writeFileSync(join(artifactDir, "stderr.log"), "  indented stderr line\n".repeat(200));
		writeFileSync(join(artifactDir, "output.md"), "# Output\n\n  indented output\n".repeat(400));
		records[9] = { ...runRecord(9), artifactDir, failureKind: "auth_required", failurePreExecution: true };
		for (const args of [
			"",
			"list running",
			"list failed",
			"list all",
			`show ${records[0].runId}`,
			`show ${records[9].runId}`,
			`output ${records[9].runId}`,
			"show run_nope",
			"cancel all",
		]) {
			expectUserCopyShape(
				`/subagents ${args}`,
				await handleSubagentsCommand({ args, runManager, channelId: "dingtalk:dm:1" }),
			);
		}
		const failure = await handleSubagentsCommand({
			args: `show ${records[9].runId}`,
			runManager,
			channelId: "dingtalk:dm:1",
		});
		expect(failure).toContain("未进入执行");
		expect(failure).not.toContain("auth_required");
	});

	it("keeps /memory, /events, /skills and /desk in shape", async () => {
		const deskDir = tempDir();
		const workspaceDir = tempDir();
		const appHomeDir = tempDir();
		await applyMemoryOps(
			deskDir,
			Array.from({ length: 60 }, (_, index) => ({
				op: "add" as const,
				name: `fact-${index}`,
				type: "project" as const,
				description: `第 ${index} 条事实：${"背景说明".repeat(10)}`,
				body: "# 细节\n\n  缩进的正文\n- 条目",
				source: "user" as const,
				...(index % 3 ? {} : { expires: "2099-01-01" }),
			})),
		);
		for (const args of [
			"status",
			"list",
			"list project",
			"show fact-1",
			"journal",
			"forget nope",
			"retry",
			"bogus",
		]) {
			expectUserCopyShape(
				`/memory ${args}`,
				await handleMemoryCommand({ conversation: testConversation(deskDir), args }),
			);
		}

		const eventsDeskDir = join(workspaceDir, "desk-news");
		mkdirSync(join(eventsDeskDir, "events"), { recursive: true });
		for (let index = 0; index < 50; index++) {
			const event =
				index % 7 === 0
					? { type: "periodic", channelId: "dingtalk:dm:1", schedule: "* * * * *", text: "too often" }
					: {
							type: "periodic",
							channelId: "dingtalk:dm:1",
							schedule: "0 9 * * 1",
							text: `周报 ${"内容".repeat(30)}`,
						};
			writeFileSync(join(eventsDeskDir, "events", `event-${index}.json`), JSON.stringify(event));
		}
		writeFileSync(join(eventsDeskDir, "events", "broken.json"), "{ not json");
		const historyPath = join(appHomeDir, "history.jsonl");
		writeFileSync(
			historyPath,
			Array.from({ length: 100 }, (_, index) =>
				JSON.stringify({
					ts: "2026-10-11T14:02:00.000+08:00",
					eventName: `event-${index % 50}`,
					eventPath: "/x",
					eventType: "periodic",
					action: "enqueued",
					result: "ok",
					reason: "channel queue full\n  at somewhere",
				}),
			).join("\n"),
		);
		for (const args of ["list", "show event-1", "history", "history event-1", "show nope", "bogus"]) {
			expectUserCopyShape(
				`/events ${args}`,
				await handleEventsCommand({
					args,
					desk: "news",
					deskDir: eventsDeskDir,
					historyPath,
					// Every other event delivers to an unbound channel: the suspended mark must fit too.
					describeChannel: (channelId) => ({
						label: `\`${channelId}\``,
						boundHere: channelId !== "dingtalk:dm:1",
					}),
				}),
			);
		}

		await Promise.all(
			Array.from({ length: 20 }, (_, index) => {
				const dir = join(workspaceDir, "skills", `skill-${index}`);
				mkdirSync(dir, { recursive: true });
				return writeFile(
					join(dir, "SKILL.md"),
					`---\nname: skill-${index}\ndescription: ${"做一件事".repeat(10)}\n---\n\n# Steps\n\n  1. indented\n${"正文。".repeat(400)}`,
				);
			}),
		);
		for (const args of ["", "show skill-1", "show nope"]) {
			expectUserCopyShape(`/skills ${args}`, await handleSkillsCommand({ args, workspaceDir, appHomeDir }));
		}
		expectUserCopyShape(
			"/skills (empty)",
			await handleSkillsCommand({ args: "", workspaceDir: tempDir(), appHomeDir }),
		);

		const fakeMcp = {
			getServerStatuses: () =>
				Array.from({ length: 40 }, (_, index) => ({
					name: `srv-${index}`,
					transport: index % 2 === 0 ? ("stdio" as const) : ("http" as const),
					enabled: true,
					description: `外部工具服务 ${"说明".repeat(8)}`,
					state: index === 0 ? ("connected" as const) : index === 1 ? ("failed" as const) : ("idle" as const),
					...(index === 0 ? { toolCount: 25 } : {}),
					...(index === 1 ? { error: "connect ECONNREFUSED" } : {}),
					...(index === 2 ? { missingEnvVars: ["API_TOKEN"] } : {}),
					target: index % 2 === 0 ? "npx -y @example/mcp" : "https://mcp.example.com/v1",
				})),
		} as unknown as McpManagerPort;
		for (const args of ["", "list", "show srv-0", "show srv-1", "show srv-2", "show nope", "bogus"]) {
			expectUserCopyShape(`/mcp ${args}`, handleMcpCommand({ args, mcpManager: fakeMcp }));
		}
		expectUserCopyShape("/mcp (empty)", handleMcpCommand({ args: "" }));

		const desks = Array.from({ length: 40 }, (_, index) => ({
			name: `desk-${index}`,
			availability: index % 7 === 3 ? ("invalid" as const) : ("available" as const),
			current: index === 0,
			channels: Array.from({ length: index % 4 }, (_, channel) => ({
				channelId: `dingtalk:group:cid${index}${channel}`,
				label: `群「${"投资成长".repeat(3)}${channel}」`,
			})),
		}));
		const bindOutcomes: BindOutcome[] = [
			{ kind: "bound", desk: "lab" },
			{ kind: "bound", desk: "lab", unarchived: true },
			{ kind: "bound", desk: "lab", previousDesk: "news", previousDeskDormant: true },
			{ kind: "bound", desk: "lab", previousDesk: "news", backgroundTasks: 2, suspendedEvents: 1 },
			{ kind: "same", desk: "lab" },
			{ kind: "busy", desk: "lab" },
			{ kind: "unknown", desk: "lab" },
			{ kind: "unavailable", desk: "lab" },
			{ kind: "invalid", desk: "lab" },
		];
		const port = (bind: boolean, outcome?: BindOutcome): DeskCommandPort => ({
			list: async () => desks,
			channelIndexPath: "/home/u/.pipiclaw/workspace/CHANNELS.md",
			create: async (name) => ({ kind: "created", record: { version: 1, name, createdAt: "", conversations: {} } }),
			cwd: async () => ({ kind: "busy", desk: "lab", reason: "后台任务 `weekly` 正在执行当前步骤" }),
			archive: async (desk) => ({ kind: "archived", desk, unboundTerminals: 1, stoppedEvents: 2 }),
			unarchive: async (desk) => ({ kind: "unarchived", desk, activated: true }),
			...(bind ? { bind: async () => outcome ?? bindOutcomes[0] } : {}),
		});
		for (const args of ["", "list", "new lab", "cwd /srv/repo", "archive lab", "unarchive lab", "bogus", "new"]) {
			expectUserCopyShape(`/desk ${args}`, await handleDeskCommand(args, port(true)));
		}
		expectUserCopyShape("/desk (empty)", await handleDeskCommand("", { ...port(true), list: async () => [] }));
		expectUserCopyShape("/desk (tui)", await handleDeskCommand("", port(false)));
		expectUserCopyShape("/desk new (tui)", await handleDeskCommand("new lab", port(false)));
		expectUserCopyShape("/desk bind (tui)", await handleDeskCommand("bind lab", port(false)));
		for (const outcome of bindOutcomes) {
			expectUserCopyShape(`/desk bind ${outcome.kind}`, await handleDeskCommand("bind lab", port(true, outcome)));
		}
		expectUserCopyShape("unbound channel", formatNoDeskReply({ kind: "unbound" }));
		expectUserCopyShape("unavailable desk", formatNoDeskReply({ kind: "unavailable", desk: "news" }));
	});

	it("keeps /help, /status, /usage and /context in shape", async () => {
		expectUserCopyShape("/help", renderBuiltInHelp());
		for (const command of [...BUILT_IN_COMMANDS, ...SESSION_COMMANDS]) {
			expectUserCopyShape(`/help ${command.name}`, renderBuiltInHelp(command.name));
		}

		const runner = {
			isBusy: () => true,
			getTurnStatus: () => ({ taskText: "x".repeat(500) }),
			getStatusSnapshot: () => ({
				model: "anthropic/claude",
				thinkingLevel: "medium",
				contextTokens: 120_000,
				contextWindow: 200_000,
				fallback: { primary: "anthropic/claude", cooldownUntilMs: Date.now() + 60_000 },
			}),
		} as unknown as AgentRunner;
		expectUserCopyShape("/status", renderStatus({ runner, version: "1.0.0", uptimeMs: 90_061_000 }));
		const unconfiguredRunner = {
			isBusy: () => false,
			getStatusSnapshot: () => ({
				model: "unconfigured",
				modelConfigured: false,
				thinkingLevel: "medium",
			}),
		} as unknown as AgentRunner;
		const unconfiguredStatus = renderStatus({ runner: unconfiguredRunner, version: "1.0.0", uptimeMs: 1000 });
		expectUserCopyShape("/status (unconfigured)", unconfiguredStatus);
		expect(unconfiguredStatus).toContain("未配置可用模型");
		// Runner exists but its SDK session is still being built: no snapshot, no throw.
		const starting = { isBusy: () => false, getStatusSnapshot: () => undefined } as unknown as AgentRunner;
		expect(renderStatus({ runner: starting, version: "1.0.0", uptimeMs: 1000 })).not.toContain("不可用");

		// C3 `/status` background activity: idle omits section, active enforces isolation,
		// task-bound deduplication, resumedFrom chaining, command-label non-leakage, and capReply budget.
		const now = Date.now();
		expect(
			renderStatusBackgroundActivity({
				channelId: "dingtalk:dm:1",
				tasks: [],
				runningJobs: [],
				runs: [],
				activeTriggers: [],
				now,
			}),
		).toEqual([]);

		const singleTriggerStatus = renderStatusReport({
			runner,
			version: "1.0.0",
			uptimeMs: 60_000,
			activity: {
				channelId: "dingtalk:dm:1",
				tasks: [],
				runningJobs: [],
				runs: [],
				activeTriggers: ["github-ci"],
				now,
			},
		});
		expectUserCopyShape("/status (single trigger)", singleTriggerStatus);
		expect(singleTriggerStatus).toContain("入站触发器");
		expect(singleTriggerStatus).toContain("`github-ci`");
		expect(singleTriggerStatus).toContain("`/events list`");

		const manyTriggersStatus = renderStatusReport({
			runner,
			version: "1.0.0",
			uptimeMs: 60_000,
			activity: {
				channelId: "dingtalk:dm:1",
				tasks: [],
				runningJobs: [],
				runs: [],
				activeTriggers: ["z-hook", "a-hook", "m-hook", "b-hook", "a-hook"],
				now,
			},
		});
		expectUserCopyShape("/status (capped triggers)", manyTriggersStatus);
		expect(manyTriggersStatus).toContain("`a-hook`、`b-hook`、`m-hook` 等 4 个");

		const largeTasks: TaskLiveSnapshot[] = Array.from({ length: 20 }, (_, i) => ({
			id: `task-${i}`,
			state: i === 0 ? "waiting" : i === 1 ? "paused" : "running",
			...(i === 0
				? { waiting: { kind: "user" as const, question: "合并吗？", since: new Date(now - 120_000).toISOString() } }
				: {}),
			frozen: false,
			step: i > 1 ? { seq: i, startedAt: now - i * 30_000, toolsDone: 1 } : undefined,
			pending:
				i === 2
					? [
							{
								ref: "job_t2",
								kind: "job" as const,
								label: "SECRET_TASK_CMD",
								startedAt: now - 600_000,
								stalled: true,
							},
						]
					: [],
		}));
		const chatJobs = [
			{
				id: "job_chat_mine",
				label: "curl -H 'Authorization: Bearer SECRET_CMD_TOKEN' https://example.com",
				command: "curl secret",
				status: "running" as const,
				startedAt: now - 180_000,
				durationMs: 0,
				pid: 101,
				spillFile: "/tmp/s1.log",
				exitFile: "/tmp/s1.exit",
				timeoutSeconds: 600,
				contract: { notify: true },
				channelId: "dingtalk:dm:1",
			},
			{
				id: "job_chat_other",
				label: "OTHER_CHANNEL_CMD",
				command: "other",
				status: "running" as const,
				startedAt: now - 90_000,
				durationMs: 0,
				pid: 102,
				spillFile: "/tmp/s2.log",
				exitFile: "/tmp/s2.exit",
				timeoutSeconds: 600,
				contract: { notify: true },
				channelId: "dingtalk:dm:2",
			},
			{
				id: "job_task_bound",
				label: "TASK_BOUND_CMD",
				command: "task",
				status: "running" as const,
				startedAt: now - 90_000,
				durationMs: 0,
				pid: 103,
				spillFile: "/tmp/s3.log",
				exitFile: "/tmp/s3.exit",
				timeoutSeconds: 600,
				contract: { notify: true, taskId: "task-2" },
				channelId: "dingtalk:dm:1",
			},
		];
		const chatRuns: RunRecord[] = [
			{
				...runRecord(0),
				runId: "run_old_chain",
				taskId: undefined,
				status: "completed",
				channelId: "dingtalk:dm:1",
			},
			{
				...runRecord(1),
				runId: "run_new_chain",
				resumedFrom: "run_old_chain",
				taskId: undefined,
				agent: "read",
				label: "SECRET_PROMPT_SNIPPET",
				status: "running",
				channelId: "dingtalk:dm:1",
			},
			{ ...runRecord(2), runId: "run_other_chan", taskId: undefined, status: "running", channelId: "dingtalk:dm:2" },
			{ ...runRecord(3), runId: "run_task_bound", taskId: "task-2", status: "running", channelId: "dingtalk:dm:1" },
		];

		const compactStatus = renderStatusReport({
			runner,
			version: "1.0.0",
			uptimeMs: 60_000,
			taskSummaryLine: renderTaskStatusLine(largeTasks.slice(0, 3)),
			activity: {
				channelId: "dingtalk:dm:1",
				tasks: largeTasks.slice(0, 3),
				runningJobs: chatJobs,
				runs: chatRuns,
				isRunStalled: () => false,
				now,
			},
		});
		expectUserCopyShape("/status (compact active)", compactStatus);
		expect(compactStatus).toContain("**当前后台活动**");
		expect(compactStatus).toContain("`job_chat_mine`");
		expect(compactStatus).toContain("`run_new_chain`");
		expect(compactStatus).toContain("续接");
		expect(compactStatus).not.toContain("SECRET_CMD_TOKEN");
		expect(compactStatus).not.toContain("SECRET_PROMPT_SNIPPET");
		expect(compactStatus).not.toContain("job_chat_other");
		expect(compactStatus).not.toContain("job_task_bound");
		expect(compactStatus).not.toContain("run_old_chain");
		expect(compactStatus).not.toContain("run_other_chan");
		expect(compactStatus).not.toContain("run_task_bound");
		// Priority ordering: waiting-user / stalled tasks (`⚠️`) appear before running (`⏳`) and paused (`🛑`).
		expect(compactStatus.indexOf("task-0")).toBeLessThan(compactStatus.indexOf("job_chat_mine"));
		expect(compactStatus.indexOf("job_chat_mine")).toBeLessThan(compactStatus.indexOf("task-1"));

		const overflowStatus = renderStatusReport({
			runner,
			version: "1.0.0",
			uptimeMs: 60_000,
			taskSummaryLine: renderTaskStatusLine(largeTasks),
			otherDeskLine: "- 其他工位后台任务：`lab`（2）（切走工位后仍继续运行，用 `/desk list` 查看）",
			activity: {
				channelId: "dingtalk:dm:1",
				tasks: largeTasks,
				runningJobs: chatJobs,
				runs: chatRuns,
				now,
			},
		});
		expectUserCopyShape("/status (overflow capped)", overflowStatus);
		expect(overflowStatus).toContain("内容过长已截断");

		const summary = {
			entryCount: 3,
			totalCost: 1.5,
			totalTokens: 12_000,
			byKind: { turn: 1, subagent: 0.5 },
			byModel: { "a/b": 1.5 },
			byChannel: { "dingtalk:dm:1": 1.5 },
			unknownCostCount: 1,
			unknownUsageCount: 0,
		};
		const ledger = { summarize: async () => summary } as unknown as UsageLedger;
		for (const mode of ["default", "7d", "month"] as const) {
			expectUserCopyShape(
				`/usage ${mode}`,
				await renderUsageReport(ledger, { desk: "news", channelId: "dingtalk:dm:1" }, mode, new Date()),
			);
		}

		const toolNames = Array.from(TOOL_NAMES);
		const tools = toolNames.map((name) => ({ name, description: `${name} description` }));
		const build = buildPipiclawSystemPrompt({
			tools,
			playbooks: selectRuntimePlaybooks(loadRuntimePlaybookCatalog(TOOL_NAMES), toolNames),
			subAgents: [],
		});
		const skills = Array.from({ length: 60 }, (_, index) => ({ name: `skill-${index}`, description: "d" }));
		const reportInput = {
			build,
			finalPrompt: build.text,
			skills,
			toolNames,
			toolSchemas: { chars: 90_000, units: 9_000 },
		};
		for (const detail of [false, true]) {
			const report = renderContextReport({
				...reportInput,
				sessionUsage: { input: 600, cacheRead: 1_500, cacheWrite: 400 },
				detail,
			});
			expectUserCopyShape(`/context${detail ? " detail" : ""}`, report, { allowToolNames: detail });
			expect(report).toMatch(/1,500 .* 2,500 tokens.*60\.0%.*400/);
		}
		expect(
			renderContextReport({
				...reportInput,
				sessionUsage: { input: 0, cacheRead: 0, cacheWrite: 0 },
				detail: false,
			}),
		).not.toMatch(/tokens（.*%/);
	});

	it("keeps runtime pushes in shape: receipts, notices, refusals and error bubbles", () => {
		// The progress label must carry the memory's actionable name from the tool schema.
		expect(describeToolCall("memory_forget", { name: "deploy-window" })).toContain("deploy-window");
		for (const breach of ["steps", "usd", "idle", undefined] as const) {
			expectUserCopyShape(`pause receipt ${breach}`, pausedReceipt("weekly", "周报", "已用满 60 步", breach));
		}
		for (const [label, text] of [
			["ask", askReceipt("weekly", "要合并到 master 吗？推荐：合并。")],
			["report", reportReceipt("weekly", "已完成第一阶段核对。")],
			[
				"completed",
				completedReceipt(
					"weekly",
					"周报",
					{
						fields: {
							state: "queued",
							usage: {
								...createUsage(new Date("2026-10-01T10:00:00+08:00")),
								steps: 5,
								usd: 2,
								unknownCostCount: 1,
							},
						},
						body: "## Work Items\n- [x] W1 已检查\n- [~] W2 范围外\n",
					},
					"2026-10-01T10:39:28+08:00",
					[
						{
							runId: "run_wt1",
							path: "/tmp/repo/.git/pipiclaw-worktrees/run_wt1",
							branch: "pipiclaw/run_wt1",
							headSha: "abcdef1234567890",
							reason: "unmerged",
						},
					],
				),
			],
			[
				"cancelled by leader",
				cancelledByLeaderReceipt("weekly", "周报", "目标已不可行\n换方案", [
					{
						runId: "run_wt2",
						path: "/tmp/repo/.git/pipiclaw-worktrees/run_wt2",
						branch: null,
						headSha: "1234567890abcdef",
						reason: "dirty",
					},
				]),
			],
			[
				"cancelled by user",
				cancelledByUserReceipt("weekly", "周报", [
					{
						runId: "run_wt3",
						path: "/tmp/repo/.git/pipiclaw-worktrees/run_wt3",
						branch: "pipiclaw/run_wt3",
						headSha: "1234567890abcdef",
						reason: "unmerged",
					},
				]),
			],
		] as const) {
			expectUserCopyShape(`task receipt ${label}`, text);
		}
		const snap = (id: string, state: TaskLiveSnapshot["state"]): TaskLiveSnapshot => ({
			id,
			state,
			frozen: false,
			pending: [],
		});
		expectUserCopyShape("stop task hint", renderStopTaskHint([snap("weekly", "running")]) ?? "");
		expectUserCopyShape(
			"status task line",
			renderTaskStatusLine([snap("weekly", "running"), snap("w2", "queued")]) ?? "",
		);
		for (const status of ["completed", "failed", "cancelled", "lost"] as const) {
			expectUserCopyShape(
				`run notice ${status}`,
				renderRunNotice({
					kind: "settled",
					runId: "run_a1",
					agent: "builder",
					taskId: "weekly",
					status,
					durationMs: 192_000,
				}) ?? "",
			);
		}
		expect(
			renderRunNotice({
				kind: "progress",
				runId: "run_a1",
				agent: "builder",
				taskId: "weekly",
				durationMs: 60_000,
				step: "运行测试",
			}),
		).toContain("任务 `weekly`");
		expect(reportReceipt("weekly", "已完成核对")).toBe("**任务 `weekly` 汇报**\n已完成核对");
		expect(reportReceipt("weekly", "任务 weekly 已完成核对")).toBe("任务 weekly 已完成核对");
		expectUserCopyShape(
			"run notice stalled",
			renderRunNotice({
				kind: "stalled",
				runId: "run_a1",
				agent: "builder",
				durationMs: 900_000,
				silentMs: 660_000,
			}) ?? "",
		);
		const wake = {
			source: "wake" as const,
			channelId: "dingtalk:dm:1",
			producer: "SUBAGENT",
			desk: "news",
			text: "[SUBAGENT:run_a1] Delegation finished. Continue whatever was waiting.",
			ts: "0",
			dispatchId: "subagent:news:run_a1:done",
		};
		const record: DurableDispatchRecord = {
			version: 1,
			id: wake.dispatchId as string,
			createdAt: "",
			status: "exhausted",
			event: wake,
			deliveries: 8,
		};
		expectUserCopyShape(
			"dispatch exhausted",
			renderDispatchExhaustedNotice(record, "/home/u/.pipiclaw/state/dispatch"),
		);
		for (const guard of [
			{
				guard: "path" as const,
				category: "outside-allowed-roots",
				target: "/etc/passwd",
				operation: "write" as const,
			},
			{ guard: "command" as const, category: "destructive-file-op", target: `rm -rf /\n${"x".repeat(300)}` },
			{ guard: "network" as const, category: "private-address", target: "http://10.0.0.1/" },
			{ guard: "network" as const, category: "dns-failure", target: "http://nope.invalid/" },
		]) {
			expectUserCopyShape(`guard ${guard.category}`, renderGuardBlockForUser(guard));
		}
		for (const message of ["401 invalid x-api-key", "429 rate_limit_error", "boom\n  at stack", "x".repeat(5_000)]) {
			expectUserCopyShape(
				`turn error ${message.slice(0, 20)}`,
				renderTurnErrorReply({ errorMessage: message, compactionError: "ECONNRESET", fallbackRef: "a/b" }),
			);
		}
		expectUserCopyShape("busy hint", formatBusyHint());
	});
});
