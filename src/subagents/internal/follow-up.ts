/**
 * Unified internal sub-agent continuation (`subagent_run op=follow_up`):
 * - Running internal run -> delivers live mid-run steering guidance in-place (same `runId`),
 *   inside the per-run serial lock so state transitions cannot race.
 * - Terminal internal run -> cold-resumes from `<artifactDir>/session.jsonl` under a new `runId`
 *   with fresh turn/tool/wall-time budgets, preserving working directory, task binding, and lease
 *   guards without re-injecting the initial delegation envelope.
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
import { acquireWorkspaceLease, formatWorkspaceLeaseConflict } from "../workspace-lease.js";
import { snapshotWorkspace } from "../workspace-summary.js";
import { dispatchInternalRun } from "./run.js";
import {
	appendSteerAuditEvent,
	getInternalSteerHandle,
	loadInternalSessionMessages,
	loadInternalSystemPrompt,
} from "./session.js";

export type InternalFollowUpOutcome =
	| { kind: "steered"; runId: string }
	| { kind: "resumed"; newRunId: string; resumedFrom: string };

export async function followUpInternalRun(params: {
	runManager: SubAgentRunManager;
	runId: string;
	task: string;
	channelId: string;
	subAgentOptions?: SubAgentToolOptions;
}): Promise<InternalFollowUpOutcome> {
	const { runManager, runId, task, channelId, subAgentOptions } = params;

	// Atomic check-and-steer under the per-run serial lock: if the run settles while this call is
	// queued, we observe its terminal state and seamlessly transition to cold resume instead of failing.
	const decision = await runManager.runLocked(runId, async (record) => {
		if (!record) {
			throw new RecoverableToolError(`Run "${runId}" was not found in this desk.`);
		}
		if (record.status === "running") {
			const steer = getInternalSteerHandle(runManager, record.runId);
			if (!steer) {
				throw new RecoverableToolError(
					`Internal run ${record.runId} is marked running but has no active worker handle in this process; cancel it or wait for it to settle.`,
				);
			}
			steer(task);
			await appendSteerAuditEvent(record.artifactDir, task);
			return { kind: "steered" as const, runId: record.runId };
		}
		return { kind: "resume" as const, record };
	});

	if (decision.kind === "steered") {
		return decision;
	}

	const prior: RunRecord = decision.record;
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
		config = savedSystemPrompt ? { ...resolved.config, systemPrompt: savedSystemPrompt } : resolved.config;
	} else {
		const resolved = resolveInlineAgent(
			availableModels,
			currentModel,
			{
				systemPrompt: savedSystemPrompt ?? "Continue assisting with the delegated task.",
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

	const workspaceBaseline = config.mutates === "write" ? await snapshotWorkspace(prior.workingDirectory) : undefined;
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
		params: { task, workingDirectory: prior.workingDirectory, purpose: prior.purpose, item: prior.item },
		signal: undefined,
		runManager,
		workspaceBaseline,
		seedMessages: priorMessages,
		resumedFrom: prior.runId,
		skipInitialEnvelope: true,
		alwaysAsync: true,
	});

	return { kind: "resumed", newRunId, resumedFrom: prior.runId };
}
