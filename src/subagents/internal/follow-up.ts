/**
 * Unified internal sub-agent continuation (`subagent_run op=follow_up`):
 * - Accepting live worker -> enqueues mid-run steering guidance in-place (same `runId`) and audits once.
 * - Closing / settling worker -> releases the per-run lock, awaits the manager's completion signal
 *   (which resolves on settlement, failure, or shutdown), re-reads state, and resumes cleanly.
 * - Terminal internal run -> cold-resumes from `<artifactDir>/session.jsonl` under a new `runId`
 *   with fresh budgets, preserving working directory, task binding, and lease ownership handoff.
 */
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { getSubAgentArtifactsDir } from "../../desk/paths.js";
import { RecoverableToolError } from "../../shared/recoverable-error.js";
import type { SubAgentToolName } from "../../tools/contract/names.js";
import { resolveConfiguredRole, resolveInlineAgent } from "../resolve.js";
import type { RunRecord } from "../run-record.js";
import type { SubAgentRunManager } from "../runs.js";
import { assertVerifyAdmissible } from "../task-envelope.js";
import type { ResolvedInternalSubAgentConfig, SubAgentRunContext, SubAgentToolOptions } from "../types.js";
import { acquireWorkspaceLease, formatWorkspaceLeaseConflict, releaseWorkspaceLease } from "../workspace-lease.js";
import { snapshotWorkspace } from "../workspace-summary.js";
import { dispatchInternalRun } from "./run.js";
import { appendSteerAuditEvent, loadInternalSessionMessages, loadInternalSystemPrompt } from "./session.js";

export type InternalFollowUpOutcome =
	| { kind: "steered"; runId: string; delivery: "queued" | "applied" }
	| { kind: "resumed"; newRunId: string; resumedFrom: string };

export async function followUpInternalRun(params: {
	runManager: SubAgentRunManager;
	runId: string;
	task: string;
	channelId: string;
	subAgentOptions?: SubAgentToolOptions;
}): Promise<InternalFollowUpOutcome> {
	const { runManager, runId, task, channelId, subAgentOptions } = params;

	const firstCheck = await runManager.runLocked(runId, async (record) => {
		if (!record) {
			throw new RecoverableToolError(`Run "${runId}" was not found in this desk.`);
		}
		if (record.status === "running") {
			const submitted = runManager.trySubmitInternalSteer(record.runId, task);
			if (submitted.kind === "queued") {
				await appendSteerAuditEvent(record.artifactDir, task);
				return {
					kind: "steered" as const,
					runId: record.runId,
					delivery: (submitted.submitted.applied ? "applied" : "queued") as "queued" | "applied",
				};
			}
			if (submitted.kind === "closing") {
				return { kind: "wait_closing" as const, settled: submitted.settled };
			}
			throw new RecoverableToolError(
				`Internal run ${record.runId} is marked running but has no active worker handle or settlement signal in this process; inspect it with subagent_run op=show or cancel it before starting a new delegation.`,
			);
		}
		return { kind: "resume" as const, record };
	});

	if (firstCheck.kind === "steered") {
		return firstCheck;
	}

	let prior: RunRecord;
	if (firstCheck.kind === "wait_closing") {
		// Release the per-run lock while awaiting settlement so `settle()` can acquire the same lock.
		await firstCheck.settled;
		const afterWait = await runManager.runLocked(runId, async (record) => record);
		if (!afterWait) {
			throw new RecoverableToolError(`Run "${runId}" is no longer present after settling.`);
		}
		if (afterWait.status === "running") {
			throw new RecoverableToolError(
				`Internal run ${afterWait.runId} did not finish settling (service shutting down or settlement failed); inspect it with subagent_run op=show or cancel it before starting a new delegation.`,
			);
		}
		prior = afterWait;
	} else {
		prior = firstCheck.record;
	}

	if (prior.status === "cancelled") {
		throw new RecoverableToolError(
			`Cannot follow up ${prior.runId}: it was cancelled. Start a fresh subagent call if you still need this work.`,
		);
	}
	if (!subAgentOptions) {
		throw new RecoverableToolError(
			`Internal run ${prior.runId} cannot be cold-resumed in this context (missing internal worker runtime). Start a new subagent call instead.`,
		);
	}
	if (!existsSync(prior.workingDirectory) || !statSync(prior.workingDirectory).isDirectory()) {
		throw new RecoverableToolError(
			`Cannot follow up ${prior.runId}: its working directory (${prior.workingDirectory}) no longer exists. Start a new subagent call instead.`,
		);
	}

	const priorMessages = loadInternalSessionMessages(prior.artifactDir, prior.workingDirectory);
	if (!priorMessages || priorMessages.length === 0) {
		throw new RecoverableToolError(
			`Cannot follow up ${prior.runId}: no persisted internal session transcript was found at ${prior.artifactDir}/session.jsonl. Start a new subagent call instead.`,
		);
	}

	const availableModels = subAgentOptions.getAvailableModels();
	const currentModel = subAgentOptions.getCurrentModel();
	const discovery = subAgentOptions.getSubAgentDiscovery?.() ?? {
		directory: `${subAgentOptions.workspaceDir}/sub-agents`,
		agents: [],
		warnings: [],
	};

	let config: ResolvedInternalSubAgentConfig;
	const savedSystemPrompt = await loadInternalSystemPrompt(prior.artifactDir);
	if (prior.source === "predefined") {
		const resolved = resolveConfiguredRole(
			availableModels,
			currentModel,
			discovery.agents,
			{ agent: prior.agent, purpose: prior.purpose },
			subAgentOptions.getSubAgentModelReference?.() ?? undefined,
		);
		if (!resolved.config || resolved.config.runtime !== "internal") {
			throw new RecoverableToolError(
				resolved.error ??
					`Configured role "${prior.agent}" is no longer available as an internal sub-agent; start a fresh subagent call.`,
			);
		}
		// Always reconstruct predefined roles from their current authoritative role definition (never
		// resurrecting a stale or leaked prompt from an earlier run).
		config = resolved.config;
	} else {
		if (!savedSystemPrompt?.trim()) {
			throw new RecoverableToolError(
				`Cannot follow up inline run ${prior.runId}: its persisted role instructions (${prior.artifactDir}/system-prompt.txt) are missing. Start a fresh subagent_inline call instead.`,
			);
		}
		const resolved = resolveInlineAgent(
			availableModels,
			currentModel,
			{
				systemPrompt: savedSystemPrompt,
				tools: prior.tools as SubAgentToolName[],
				model: prior.model,
				mutates: prior.mutates,
				purpose: prior.purpose,
			},
			subAgentOptions.getSubAgentModelReference?.() ?? undefined,
		);
		if (!resolved.config) {
			throw new RecoverableToolError(resolved.error ?? "Unable to reconstruct inline sub-agent for follow_up.");
		}
		config = resolved.config;
	}

	assertVerifyAdmissible(config, prior.purpose, prior.workingDirectory);

	const newRunId = runManager.mintRunId();
	const artifactDir = join(getSubAgentArtifactsDir(subAgentOptions.deskDir), newRunId);
	await mkdir(artifactDir, { recursive: true });

	const lease = acquireWorkspaceLease({
		runId: newRunId,
		channelId,
		workingDirectory: prior.workingDirectory,
		mode: config.mutates === "write" ? "write" : prior.purpose === "verify" ? "read" : "use",
	});
	if (!lease.ok) {
		throw new RecoverableToolError(formatWorkspaceLeaseConflict(lease.heldBy));
	}

	let leaseHandedOff = false;
	try {
		const workspaceBaseline =
			config.mutates === "write" ? await snapshotWorkspace(prior.workingDirectory) : undefined;
		const taskDigest = createHash("sha256").update(task.trim()).digest("hex").slice(0, 16);
		const runContext: SubAgentRunContext = {
			runId: newRunId,
			purpose: prior.purpose,
			taskId: prior.taskId,
			taskDigest,
			item: prior.item,
			workingDirectory: prior.workingDirectory,
			artifactDir,
		};
		const runLabel = `${config.name}: ${task.split("\n")[0]?.slice(0, 80) ?? ""}`;

		await dispatchInternalRun({
			options: subAgentOptions,
			currentModel,
			config,
			runLabel,
			mutatesNote: "",
			runContext,
			leaseKey: lease.leaseKey,
			onRegistered: () => {
				leaseHandedOff = true;
			},
			params: { task, workingDirectory: prior.workingDirectory, purpose: prior.purpose, item: prior.item },
			signal: undefined,
			runManager,
			workspaceBaseline,
			seedMessages: priorMessages,
			resumedFrom: prior.runId,
			skipInitialEnvelope: true,
			alwaysAsync: true,
		});
	} catch (error) {
		if (!leaseHandedOff) releaseWorkspaceLease(lease.leaseKey, newRunId);
		throw error;
	}

	return { kind: "resumed", newRunId, resumedFrom: prior.runId };
}
