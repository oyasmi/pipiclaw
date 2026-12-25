import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import type { SecurityConfig } from "../security/types.js";
import { RecoverableToolError } from "../shared/recoverable-error.js";
import { dispatchExternalFollowUp } from "../subagents/external/dispatch.js";
import { blocksExternalFollowUp, formatFailureGuidance } from "../subagents/external/failure-classify.js";
import { readLastOutputAt, readRecentProgressLabels, STALL_THRESHOLD_MS } from "../subagents/external/progress-tail.js";
import { formatCost, formatRunDuration, harnessLabel } from "../subagents/format.js";
import { followUpInternalRun } from "../subagents/internal/follow-up.js";
import { validateSubAgentTask } from "../subagents/resolve.js";
import type { RunRecord } from "../subagents/run-record.js";
import type { SubAgentRunManager } from "../subagents/runs.js";
import type { SubAgentDiscoveryResult, SubAgentToolOptions } from "../subagents/types.js";

// `subagent_list` is zero-argument and shape-independent (like `task_list`); the
// other three ops all take `runId`, so they stay together in `subagent_run` rather than being
// split per-verb (`cancel` and `show` have identical parameter sets).
const subagentListSchema = Type.Object({});

const subagentRunSchema = Type.Object({
	op: Type.Union([Type.Literal("show"), Type.Literal("cancel"), Type.Literal("follow_up")], {
		description: '"show" full detail for self-diagnosis, "cancel" a running one, or "follow_up" a resumable run.',
	}),
	runId: Type.String({ description: "The run id to operate on." }),
	task: Type.Optional(Type.String({ description: "New instruction. Required for op=follow_up." })),
});

export interface SubAgentManageToolOptions {
	runManager: SubAgentRunManager;
	channelId: string;
	/**
	 * Follow-up uses the app home/workspace for its audit log and the desk directory to locate the
	 * original task's acceptance criteria when resuming a verifier.
	 */
	workspaceDir: string;
	appHomeDir?: string;
	deskDir: string;
	/** Needed only for `follow_up`: re-resolves the role's current config by name. */
	getSubAgentDiscovery?: () => SubAgentDiscoveryResult;
	securityConfig?: SecurityConfig;
	/** Optional internal worker runtime options enabling cold `follow_up` resumption of internal runs. */
	subAgentOptions?: SubAgentToolOptions;
}

interface SubAgentRunArgs {
	op: "cancel" | "follow_up" | "show";
	runId: string;
	task?: string;
}

/** cap on `op=list`'s output — see the call site for why running runs are exempt. */
const LIST_CAP = 50;
/** Matches `/subagents show`'s own cap (`subagents/commands.ts`) — enough to diagnose a
 *  failure without dumping an unbounded log into the model's context. */
const STDERR_TAIL_CHARS = 2_000;

/** `here` is the calling channel: a run another channel of this desk started is labelled with its origin. */
function formatRunLine(record: RunRecord, here: string): string {
	const task = record.taskId ? `, task ${record.taskId}` : "";
	const origin = record.channelId !== here ? `, started in ${record.channelId}` : "";
	const lease = record.leaseKey ? (record.mutates === "read" ? ", read lease held" : ", write lease held") : "";
	const cost = formatCost(record);
	const costPart = cost ? `, ${cost}` : "";
	const header = `- [${record.runId}] ${record.agent} (${harnessLabel(record)}) — "${record.label}" — ${record.status} (${formatRunDuration(record)}${task}${lease}${costPart}${origin})`;
	if (record.status === "failed" && record.failureReason) {
		return `${header}\n  failed: ${record.failureReason}`;
	}
	return header;
}

/**
 * The machine-readable subset of `/subagents show` (`subagents/commands.ts`'s `showRun`):
 * argv, dispatch-time warnings, and the adapter/CLI version pair the model previously had no way
 * to see at all — it could only guess at a failed external run's cause or re-dispatch blindly
 * (review 2026-08-23 §3.4).
 */
async function formatRunShow(record: RunRecord, manager: SubAgentRunManager): Promise<string> {
	const lines = [
		`Run ${record.runId}: ${record.agent} (${harnessLabel(record)}, ${record.source}) — ${record.status} (${formatRunDuration(record)})`,
		`purpose=${record.purpose}, workingDirectory=${record.workingDirectory}, artifactDir=${record.artifactDir}`,
	];
	if (record.failureReason) lines.push(`failureReason: ${record.failureReason}`);
	if (record.failureKind) {
		const phase = record.failurePreExecution ? " (pre-execution, no side effects observed)" : "";
		lines.push(`failureKind: ${record.failureKind}${phase}`);
		const guidance = formatFailureGuidance(record.failureKind, record.failurePreExecution);
		if (guidance) lines.push(guidance);
	}
	if (record.verificationVerdict) {
		const missingNote = record.verdictMissing ? " (no VERDICT line at end of output)" : "";
		lines.push(`verification: ${record.verificationVerdict.toUpperCase()}${missingNote}`);
	}
	if (record.taskId) lines.push(`taskId: ${record.taskId}${record.item ? ` item: ${record.item}` : ""}`);
	if (record.leaseKey) {
		lines.push(record.mutates === "read" ? "holds read lease: yes" : "holds write lease: yes");
	}
	if (record.worktree) {
		const w = record.worktree;
		lines.push(
			w.cleaned
				? `worktree: ${w.path} (cleaned up, headSha=${w.headSha})`
				: `worktree: ${w.path} (branch=${w.branch ?? "detached"}, headSha=${w.headSha}${w.dirty ? ", dirty" : ""}, changedFiles=${w.changedFiles.join(", ") || "(none)"})`,
		);
	}
	if (record.model) lines.push(`model: ${record.model}`);
	if (record.executionSummary) lines.push(`execution: ${record.executionSummary}`);
	const cost = formatCost(record);
	lines.push(`usage: input=${record.usage.input} output=${record.usage.output}${cost ? ` cost=${cost}` : ""}`);
	if (record.argv) lines.push(`argv: ${JSON.stringify(record.argv)}`);
	if (record.parserVersion !== undefined || record.cliVersion) {
		const parts: string[] = [];
		if (record.parserVersion !== undefined) parts.push(`parserVersion=${record.parserVersion}`);
		parts.push(`cliVersion=${record.cliVersion ?? "(unknown)"}`);
		lines.push(`adapter/CLI: ${parts.join(", ")}`);
	}
	if (record.invocationWarnings?.length) {
		lines.push("dispatch warnings:", ...record.invocationWarnings.map((warning) => `- ${warning}`));
	}
	if (record.sessionId) {
		const resumeHint = blocksExternalFollowUp(record.failureKind) ? "" : " (usable with subagent_run op=follow_up)";
		lines.push(`sessionId: ${record.sessionId}${resumeHint}`);
	}
	if (record.runtime === "internal" && record.resumable) {
		lines.push("resumable: yes (subagent_run op=follow_up steers while running or resumes after exit)");
	}
	if (record.resumedFrom) {
		lines.push(`resumedFrom: ${record.resumedFrom}`);
	}
	if (record.runtime === "external" && record.status === "running") {
		// The one signal that tells a long, busy run apart from a stuck one without reading its logs.
		const lastOutputAt = await readLastOutputAt(record.artifactDir);
		const silentMs = Date.now() - (lastOutputAt ?? record.processStartedAt ?? record.startedAt);
		let observation = "";
		if (silentMs >= STALL_THRESHOLD_MS) {
			if (manager.isExternalCpuActive(record.runId)) {
				observation = " (process group CPU active — likely running a long build or test)";
			} else if (manager.isExternalStalled(record.runId)) {
				observation = " — possibly stalled; cancel if it should have progressed";
			}
		}
		lines.push(`last output: ${Math.round(silentMs / 1000)}s ago${observation}`);
	}
	if (record.runtime === "external" && record.harness) {
		const recentSteps = await readRecentProgressLabels(record.artifactDir, record.harness, 6);
		if (recentSteps.length > 0) {
			lines.push(`recent activity (latest ${recentSteps.length}):`, ...recentSteps.map((step) => `- ${step}`));
		}
	}
	if (record.runtime === "external") {
		const stderrTail = await readFile(join(record.artifactDir, "stderr.log"), "utf-8")
			.then((text) => text.slice(-STDERR_TAIL_CHARS))
			.catch(() => undefined);
		if (stderrTail?.trim()) lines.push("", "stderr (tail):", stderrTail);
	}
	return lines.join("\n");
}

export function createSubAgentListTool(options: SubAgentManageToolOptions): AgentTool<typeof subagentListSchema> {
	const manager = options.runManager;
	return {
		name: "subagent_list",
		label: "subagent_list",
		description:
			"Snapshot of this desk's delegation runs, shared by every channel bound to it. A run's completion wakes the " +
			'channel that started it (a run from another channel is marked "started in <channel>"); inspect when a ' +
			"decision needs current status, not in a polling loop.",
		parameters: subagentListSchema,
		execute: async () => {
			// Spec 042 D9: this used to return every run on the channel, unbounded, in both the
			// text and `details.runs` — a long-lived channel could dump thousands of historical
			// records into a single tool result. Running runs (the ones a decision might depend
			// on) are never dropped; only the terminal tail is capped, newest first.
			const allRuns = manager.list();
			const running = allRuns.filter((record) => record.status === "running");
			const terminal = allRuns
				.filter((record) => record.status !== "running")
				.sort((a, b) => (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt));
			const shownTerminal = terminal.slice(0, Math.max(0, LIST_CAP - running.length));
			const runs = [...running, ...shownTerminal];
			const lines =
				runs.length === 0
					? ["No delegation runs."]
					: runs.map((record) => formatRunLine(record, options.channelId));
			if (runs.length < allRuns.length) {
				lines.push(
					`… showing ${runs.length} of ${allRuns.length} runs (all running + most recently finished). Ask about a specific runId if you need an older one not shown here.`,
				);
			}
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { op: "list", runs },
			};
		},
	};
}

export function createSubAgentRunTool(options: SubAgentManageToolOptions): AgentTool<typeof subagentRunSchema> {
	const manager = options.runManager;

	return {
		name: "subagent_run",
		label: "subagent_run",
		description:
			"Operate on one run by runId: show details, cancel running run, or follow_up (steers a running internal sub-agent or resumes a finished resumable run).",
		parameters: subagentRunSchema,
		execute: async (_toolCallId: string, { op, runId, task }: SubAgentRunArgs) => {
			const resolution = manager.resolveRef(runId);
			if (resolution.kind === "ambiguous") {
				throw new RecoverableToolError(
					`"${runId}" matches multiple runs in this desk: ${resolution.candidates.map((candidate) => candidate.runId).join(", ")}. Use the full runId.`,
				);
			}
			if (resolution.kind === "not_found") {
				throw new RecoverableToolError(`Run "${runId}" was not found in this desk.`);
			}
			const resolvedRunId = resolution.record.runId;

			if (op === "show") {
				const text = await formatRunShow(resolution.record, manager);
				return {
					content: [{ type: "text", text }],
					details: { op, runId: resolvedRunId },
				};
			}

			if (op === "cancel") {
				const status = await manager.cancel(resolvedRunId);
				return {
					content: [{ type: "text", text: `Cancel requested for run ${resolvedRunId}: ${status}` }],
					details: { op, runId: resolvedRunId, status },
				};
			}

			// follow_up: validate parameters in the adapter, then delegate domain orchestration.
			if (!task || !task.trim()) {
				throw new RecoverableToolError("follow_up requires task.");
			}
			const taskLengthError = validateSubAgentTask(task);
			if (taskLengthError) {
				throw new RecoverableToolError(taskLengthError);
			}
			if (resolution.record.runtime === "internal") {
				const outcome = await followUpInternalRun({
					runManager: manager,
					runId: resolvedRunId,
					task,
					channelId: options.channelId,
					subAgentOptions: options.subAgentOptions,
				});
				if (outcome.kind === "steered") {
					const text =
						outcome.delivery === "applied"
							? `Mid-run guidance applied to running sub-agent ${outcome.runId}.`
							: `Queued mid-run guidance for running sub-agent ${outcome.runId}; it will apply at its next step.`;
					return {
						content: [{ type: "text", text }],
						details: { op, runId: outcome.runId, steered: true, delivery: outcome.delivery },
					};
				}
				return {
					content: [
						{
							type: "text",
							text: `Follow-up dispatched as runId=${outcome.newRunId} (resuming ${outcome.resumedFrom}). Whoever dispatched it (this chat, or the task whose step did) will be woken when it finishes.`,
						},
					],
					details: { op, runId: outcome.newRunId, resumedFrom: outcome.resumedFrom },
				};
			}

			const { newRunId } = await dispatchExternalFollowUp({
				runManager: manager,
				record: resolution.record,
				task,
				channelId: options.channelId,
				workspaceDir: options.workspaceDir,
				appHomeDir: options.appHomeDir,
				deskDir: options.deskDir,
				discovery: options.getSubAgentDiscovery?.(),
				securityConfig: options.securityConfig,
			});

			return {
				content: [
					{
						type: "text",
						text: `Follow-up dispatched as runId=${newRunId} (resuming ${resolvedRunId}). Whoever dispatched it (this chat, or the task whose step did) will be woken when it finishes.`,
					},
				],
				details: { op, runId: newRunId, resumedFrom: resolvedRunId },
			};
		},
	};
}
