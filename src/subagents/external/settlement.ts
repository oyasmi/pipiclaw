import { createReadStream } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import type { RunHarness, RunMutates, SettleInput } from "../run-record.js";
import { inspectVerificationVerdict } from "../verification-outcome.js";
import { changedPathsSummary, type WorkspaceBaseline } from "../workspace-summary.js";
import { classifyExternalFailure, isPreExecutionFailure } from "./failure-classify.js";
import {
	classifyExternalOutcome,
	type ExternalHarness,
	type ExternalOutcome,
	type ExternalOutcomeParserInput,
	formatExecutionDigest,
} from "./harness.js";
import { getExternalHarness } from "./registry.js";

/**
 * Single settlement funnel translating an external run's artifacts into a `SettleInput` and
 * optional verify verdict. Shared by both the live post-exit path (`external/run.ts`) and restart
 * reconciliation (`external/reconciliation.ts`) so both judge every run identically.
 */

const STDERR_TAIL_CHARS = 2_000;
/** Bounded byte tail read for `stderr.log` (4 bytes/char worst-case UTF-8 headroom for 2,000 chars). */
const STDERR_TAIL_BYTES = 16_384;
const EVENTS_STREAM_CHUNK_BYTES = 65_536;

async function readFileTailUtf8(path: string, maxBytes: number, maxChars: number): Promise<string> {
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		handle = await open(path, "r");
		const { size } = await handle.stat();
		if (size <= 0) return "";
		const offset = Math.max(0, size - maxBytes);
		const buffer = Buffer.allocUnsafe(size - offset);
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
		const text = buffer.subarray(0, bytesRead).toString("utf-8");
		return text.length > maxChars ? text.slice(-maxChars) : text;
	} catch {
		return "";
	} finally {
		await handle?.close().catch(() => undefined);
	}
}

async function parseEventsFileStreaming(
	eventsPath: string,
	harness: ExternalHarness,
	parserInput: ExternalOutcomeParserInput,
): Promise<{ outcome: ExternalOutcome; readable: boolean }> {
	const parser = harness.createOutcomeParser(parserInput);
	let readable = false;
	try {
		const stream = createReadStream(eventsPath, { encoding: "utf-8", highWaterMark: EVENTS_STREAM_CHUNK_BYTES });
		for await (const chunk of stream) {
			readable = true;
			const keepReading = parser.feedChunk(typeof chunk === "string" ? chunk : chunk.toString("utf-8"));
			if (keepReading === false) {
				stream.destroy();
				break;
			}
		}
		readable = true;
	} catch {
		// Missing or unreadable `events.jsonl` degrades cleanly: finalize with whatever was read and
		// keep `readable = false` so `observedExecutionActivity` is not overstated as `false`.
	}
	return { outcome: parser.finish(), readable };
}

export interface BuildExternalSettleInputInput {
	harnessId: RunHarness;
	outcome: ExternalOutcome;
	durationMs: number;
	durationEstimated?: boolean;
	terminationReason?: "timeout" | "cancelled";
	maxWallTimeSec?: number;
}

/**
 * Translate a parsed outcome into the only `SettleInput` this run will get. `terminationReason`
 * overrides `status`/`failureReason` (even a CLI that prints a success terminal right before
 * SIGTERM lands does not get credit for finishing) but never touches usage, output text, or
 * session id — those come from whatever the process actually produced, parsed or not.
 */
export function buildExternalSettleInput(input: BuildExternalSettleInputInput): SettleInput {
	const harness = getExternalHarness(input.harnessId);
	const classification = classifyExternalOutcome(harness ?? input.harnessId, input.outcome);
	const cancelled = input.terminationReason === "cancelled";
	const timedOut = input.terminationReason === "timeout";
	const status: SettleInput["status"] = cancelled ? "cancelled" : timedOut ? "failed" : classification.status;
	const requiresProtocolTerminal = harness?.requiresProtocolTerminal ?? input.harnessId !== "exec";
	const outcome = input.outcome;
	const failureReason = cancelled
		? "Cancelled by request."
		: timedOut
			? `Wall time budget exceeded (${input.maxWallTimeSec}s)`
			: (outcome.errorMessage ?? classification.failureReason);
	const failureKind =
		status === "failed"
			? timedOut
				? "timeout"
				: (outcome.failureKind ??
					classifyExternalFailure({
						terminationReason: input.terminationReason,
						requiresProtocolTerminal,
						protocolStatus: outcome.protocolStatus,
						exitCode: outcome.exitCode,
						errorMessage: outcome.errorMessage,
						stderrTail: outcome.stderrTail,
						resumeMismatch: outcome.resumeMismatch,
						authRefused: outcome.authRefused,
						quotaRefused: outcome.quotaRefused,
					}))
			: undefined;
	return {
		status,
		failureReason: status === "completed" ? undefined : failureReason,
		failureKind,
		failurePreExecution:
			status === "failed"
				? isPreExecutionFailure(outcome, status, failureKind, requiresProtocolTerminal)
				: undefined,
		usage: {
			input: input.outcome.usage?.input ?? 0,
			output: input.outcome.usage?.output ?? 0,
			cacheRead: input.outcome.usage?.cacheRead ?? 0,
			cacheWrite: input.outcome.usage?.cacheWrite ?? 0,
			total: input.outcome.usage?.total ?? 0,
			cost: input.outcome.usage?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		usageKnown: input.outcome.usageKnown,
		costKnown: input.outcome.costKnown,
		turns: input.outcome.execution?.turns ?? 0,
		toolCalls: input.outcome.execution?.toolCalls ?? 0,
		executionSummary: formatExecutionDigest(input.outcome.execution),
		durationMs: input.durationMs,
		durationEstimated: input.durationEstimated,
		outputText: input.outcome.finalText,
		sessionId: input.outcome.sessionId,
		...(input.outcome.model ? { model: input.outcome.model } : {}),
	};
}

export interface FinalizeExternalRunInput {
	harnessId: RunHarness;
	purpose: "work" | "verify";
	workingDirectory: string;
	artifactDir: string;
	/** `undefined` when the process was killed by a signal, or when this is a restart
	 *  reconciliation that never observed the exit at all. */
	exitCode?: number;
	durationMs: number;
	durationEstimated?: boolean;
	terminationReason?: "timeout" | "cancelled";
	maxWallTimeSec?: number;
	/** P2-2: only a `write` run's completion pays for a `git status` summary — a `read` run cannot
	 *  have changed anything, and this must never become a hidden cost on the common read-only path. */
	mutates?: RunMutates;
	/** The run's dispatch-time snapshot, so the summary leaves out paths that were already dirty. */
	workspaceBaseline?: WorkspaceBaseline;
	/** The run's dispatch-time HEAD SHA, so non-worktree commits are also reported (spec 075, D5). */
	workspaceBaseHead?: string;
	/** Expected resumed session id for harnesses that verify resumed session identity. */
	expectedResumeSessionId?: string;
	/** Explicitly `false` when launch disabled session persistence (e.g. `--no-session`). */
	resumable?: boolean;
}

/**
 * Stream this run's artifact files through its harness parser, decide its verify verdict when
 * applicable, and hand the result to `settle`. Shared by both live exit and restart reconciliation.
 */
export async function finalizeExternalRun(
	input: FinalizeExternalRunInput,
	settle: (settleInput: SettleInput, options: { announce: boolean }) => Promise<void>,
	options: { announce: boolean },
): Promise<void> {
	const harness = getExternalHarness(input.harnessId);
	const eventsPath = join(input.artifactDir, "events.jsonl");
	const stderrPath = join(input.artifactDir, "stderr.log");
	const stderrTail = await readFileTailUtf8(stderrPath, STDERR_TAIL_BYTES, STDERR_TAIL_CHARS);
	let outcome: ExternalOutcome;
	let eventsReadable = false;
	if (harness) {
		const parsed = await parseEventsFileStreaming(eventsPath, harness, {
			exitCode: input.exitCode,
			stderrTail,
			expectedResumeSessionId: input.expectedResumeSessionId,
		});
		outcome = parsed.outcome;
		eventsReadable = parsed.readable;
	} else {
		outcome = {
			finalText: "",
			terminalSeen: false,
			protocolStatus: "unparsable",
			usageKnown: false,
			costKnown: false,
			stderrTail,
			errorMessage: `Unknown harness "${input.harnessId}"; cannot judge this run.`,
		};
	}
	if (!eventsReadable) outcome.observedExecutionActivity = undefined;
	if (input.resumable === false) outcome.sessionId = undefined;

	let settleInput = buildExternalSettleInput({
		harnessId: input.harnessId,
		outcome,
		durationMs: input.durationMs,
		durationEstimated: input.durationEstimated,
		terminationReason: input.terminationReason,
		maxWallTimeSec: input.maxWallTimeSec,
	});

	// P2-2 / Spec 075 D5: collect workspace changes for any write run that actually entered
	// execution (including mid-run failures, timeouts, and cancels), and detect new git commits
	// via `workspaceBaseHead` — best-effort, never blocks or fails settlement.
	if (input.mutates === "write" && settleInput.failurePreExecution !== true) {
		const workspaceSummary = await changedPathsSummary(
			input.workingDirectory,
			input.workspaceBaseline,
			20,
			input.workspaceBaseHead,
		).catch(() => undefined);
		if (workspaceSummary) settleInput = { ...settleInput, workspaceSummary };
	}

	if (input.purpose === "verify" && settleInput.status === "completed") {
		// A verifier that did not finish cleanly gets no verdict at all; one that did is judged on
		// what it printed, so `runFailed` is false by construction here.
		const inspection = inspectVerificationVerdict({ finalText: outcome.finalText, runFailed: false });
		await settle(
			{
				...settleInput,
				verificationVerdict: inspection.verdict,
				...(inspection.missingVerdict ? { verdictMissing: true } : {}),
			},
			options,
		);
		return;
	}
	await settle(settleInput, options);
}
