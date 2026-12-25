import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import type { JobPickupVerification, ToolPickupReceipt } from "../channel/dispatch-port.js";
import { WAKE_INLINE_BYTES } from "../jobs/completion.js";
import {
	DEFAULT_WAIT_TIMEOUT_SECONDS,
	type DeskJobManager,
	type JobReaderIdentity,
	MAX_WAIT_TIMEOUT_SECONDS,
} from "../jobs/manager.js";
import type { JobSnapshot } from "../jobs/record.js";
import { formatDuration } from "../shared/format.js";
import { RecoverableToolError } from "../shared/recoverable-error.js";
import { BASH_MAX_OUTPUT_BYTES, BASH_MAX_OUTPUT_LINES, formatFullOutputHint } from "./bash.js";
import { truncateTail } from "./truncate.js";

const jobSchema = Type.Object({
	op: Type.Union([Type.Literal("list"), Type.Literal("output"), Type.Literal("cancel")], {
		description: '"list" jobs, "output" incremental output (optionally wait), or "cancel" running jobs.',
	}),
	ids: Type.Optional(
		Type.Array(Type.String(), {
			description: "Target job ids (required for cancel; omit on output for all running/unread).",
		}),
	),
	wait: Type.Optional(
		Type.Boolean({
			description: "For op=output: wait until a job finishes or timeout (default false).",
		}),
	),
	timeout: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: MAX_WAIT_TIMEOUT_SECONDS,
			description: `Wait timeout seconds (default ${DEFAULT_WAIT_TIMEOUT_SECONDS}, max ${MAX_WAIT_TIMEOUT_SECONDS}).`,
		}),
	),
});

export interface JobToolOptions {
	jobManager: DeskJobManager;
	/** The calling channel: a job another channel of this desk started is labelled with its origin. */
	channelId: string;
	/** Present only in a task session; identifies the owning task for job pickup authority. */
	taskId?: string;
	/** Subscribe to human steer notifications so `op=output wait=true` exits wait early without cancelling the job. */
	onUserSteer?: (listener: () => void) => () => void;
	/**
	 * Register a pickup receipt with the active runner so cursor advance and durable-dispatch
	 * completion happen only after SDK history records the successful tool result and the turn ends
	 * cleanly. Omitted in standalone unit calls, where receipts commit right before return.
	 */
	registerJobPickup?: (receipt: ToolPickupReceipt) => void;
}

/** Total bytes of incremental job output `op=output` inlines across all jobs in one call. */
const OUTPUT_TOTAL_BUDGET = 96 * 1024;
/** Minimum remaining budget required to attempt reading another job instead of omitting it cleanly. */
const MIN_SECTION_BUDGET = 256;

interface JobToolArgs {
	op: "list" | "output" | "cancel";
	ids?: string[];
	wait?: boolean;
	timeout?: number;
}

export function createJobTool(options: JobToolOptions): AgentTool<typeof jobSchema> {
	const { jobManager } = options;
	const reader: JobReaderIdentity = {
		channelId: options.channelId,
		...(options.taskId ? { taskId: options.taskId } : {}),
	};

	function formatOrigin(job: JobSnapshot): string {
		if (job.taskId && job.taskId !== options.taskId) return `, owned by task ${job.taskId}`;
		if (!job.taskId && job.channelId && job.channelId !== options.channelId) return `, started in ${job.channelId}`;
		return "";
	}

	function formatJobLine(job: JobSnapshot): string {
		const exit = job.exitCode !== undefined ? `, exit ${job.exitCode}` : "";
		return `- [${job.id}] ${job.label} — ${job.status} (${formatDuration(job.durationMs)}${exit}${formatOrigin(job)})`;
	}

	function formatHeader(job: JobSnapshot): string {
		const exit = job.exitCode !== undefined ? `, exit ${job.exitCode}` : "";
		return `### [${job.id}] ${job.label} — ${job.status} (${formatDuration(job.durationMs)}${exit}${formatOrigin(job)})`;
	}

	async function formatOutputSections(
		toolCallId: string,
		jobs: JobSnapshot[],
		budget: { spent: number },
		receipts: ToolPickupReceipt[],
		verifications: JobPickupVerification[],
		signal?: AbortSignal,
	): Promise<string[]> {
		const sections: string[] = [];
		for (const job of jobs) {
			const header = formatHeader(job);
			const remaining = OUTPUT_TOTAL_BUDGET - budget.spent;
			if (remaining < MIN_SECTION_BUDGET) {
				sections.push(
					`${header}\n(output omitted to stay within budget — run \`job op=output ids=["${job.id}"]\` for it)`,
				);
				continue;
			}
			const maxBytes = Math.min(remaining, BASH_MAX_OUTPUT_BYTES);
			const prep = await jobManager.prepareOutputPickup(job.id, { reader, maxBytes, signal });
			if (prep.kind === "not_found") {
				sections.push(`${header}\n(job no longer available)`);
				continue;
			}
			if (prep.kind === "read_only") {
				const note = `(read-only snapshot — owned by ${prep.ownerLabel}; owner's cursor and notification unchanged)`;
				const pathHint = `\n${formatFullOutputHint(prep.spillFile)}`;
				if (!prep.text.trim()) {
					sections.push(`${header}\n${note}\n(no output)${pathHint}`);
					continue;
				}
				const clipped = truncateTail(prep.text, { maxBytes, maxLines: BASH_MAX_OUTPUT_LINES });
				budget.spent += Buffer.byteLength(clipped.content, "utf-8");
				const truncNote =
					prep.truncated || clipped.truncated
						? `\n(snapshot truncated; inspect ${prep.spillFile} with read or grep for full output)`
						: "";
				sections.push(`${header}\n${note}\n${clipped.content}${truncNote}${pathHint}`);
				continue;
			}
			if (prep.kind === "already_claimed") {
				const unreadBytes = Math.max(0, prep.totalBytes - prep.cursor);
				const largeNote =
					unreadBytes > WAKE_INLINE_BYTES
						? `\nOutput (${unreadBytes} unread bytes from byte ${prep.cursor}) exceeds the 2 KiB wake preview; use \`read\` or \`grep\` on ${prep.spillFile} to inspect it in full.`
						: "";
				sections.push(
					`${header}\n(completion notification is already being delivered in this turn or notification queue; not re-claimed)${largeNote}\n${formatFullOutputHint(prep.spillFile)}`,
				);
				continue;
			}

			const { delta } = prep;
			const pathHint = `\n${formatFullOutputHint(delta.spillFile)}`;
			const hasOutput = delta.delta.trim().length > 0;
			const clipped = hasOutput
				? truncateTail(delta.delta, { maxBytes, maxLines: BASH_MAX_OUTPUT_LINES })
				: undefined;
			const complete = !delta.truncated && !(clipped?.truncated ?? false);
			const terminal = prep.kind !== "running";
			const dispatchId = prep.kind === "terminal_chat" ? prep.dispatchId : undefined;
			const claimToken = prep.kind === "terminal_chat" ? prep.claimToken : undefined;
			const taskId = prep.kind === "terminal_task" ? prep.taskId : undefined;

			if (clipped) {
				budget.spent += Buffer.byteLength(clipped.content, "utf-8");
			}
			const gapNote = !complete
				? `\n(output truncated — showing tail of ${delta.unreadBytes} unread bytes starting at byte ${delta.startCursor} of ${delta.totalBytes}; use \`read\` or \`grep\` on ${delta.spillFile} to inspect omitted output)`
				: "";
			const emptyLabel = delta.totalBytes === 0 ? "(no output)" : "(no new output)";
			const body = clipped ? `${clipped.content}${gapNote}` : emptyLabel;
			sections.push(`${header}\n${body}${pathHint}`);

			const shouldCommitCursor = complete && delta.nextCursor > delta.startCursor;
			if (terminal || shouldCommitCursor) {
				const verification: JobPickupVerification = {
					desk: prep.desk,
					jobId: job.id,
					toolCallId,
					...(dispatchId ? { dispatchId } : {}),
					...(taskId ? { taskId } : {}),
					byteStart: delta.startCursor,
					byteEnd: delta.nextCursor,
					complete,
					terminal,
				};
				verifications.push(verification);
				receipts.push({
					...verification,
					commit: async () => {
						// Crash-safe write order: advance cursor durably BEFORE unlinking the dispatch record.
						if (shouldCommitCursor) {
							await jobManager.commitCursor(job.id, delta.nextCursor, true);
						}
						if (dispatchId && claimToken) {
							await jobManager.completeDispatchPickup(dispatchId, claimToken);
						}
					},
					release: async (mode) => {
						if (dispatchId && claimToken) {
							await jobManager.releaseDispatchPickup(dispatchId, mode, claimToken);
						}
					},
				});
			}
		}
		return sections;
	}

	return {
		name: "job",
		label: "job",
		description:
			"Inspect/control desk background jobs. Completion wakes the starter; op=output reads incremental output (wait=true for brief wait). End turn instead of looping. See background-jobs.md.",
		parameters: jobSchema,
		execute: async (toolCallId: string, { op, ids, wait, timeout }: JobToolArgs, signal?: AbortSignal) => {
			if (op === "cancel") {
				if (!ids || ids.length === 0) {
					throw new RecoverableToolError("cancel requires at least one job id.");
				}
				const outcomes = await jobManager.cancel(ids, signal);
				const text = outcomes.map((outcome) => `- [${outcome.id}] ${outcome.status}`).join("\n");
				return {
					content: [{ type: "text", text: `Cancel results:\n${text}` }],
					details: { op: "cancel", outcomes },
				};
			}

			if (op === "list") {
				const jobs = await jobManager.list(signal);
				if (jobs.length === 0) {
					return {
						content: [{ type: "text", text: "No background jobs." }],
						details: { op: "list", jobs },
					};
				}
				return {
					content: [{ type: "text", text: jobs.map(formatJobLine).join("\n") }],
					details: { op: "list", jobs },
				};
			}

			// op === "output"
			const shouldWait = wait === true;
			const steerController = shouldWait && options.onUserSteer ? new AbortController() : undefined;
			const unsubscribeSteer = steerController ? options.onUserSteer?.(() => steerController.abort()) : undefined;
			let result: Awaited<ReturnType<DeskJobManager["waitForOutput"]>>;
			try {
				result = await jobManager.waitForOutput(ids, {
					wait: shouldWait,
					timeoutSeconds: timeout,
					signal,
					interruptSignal: steerController?.signal,
					reader,
				});
			} finally {
				unsubscribeSteer?.();
			}

			const { jobs, missingIds, interruptedBySteer } = result;
			if (jobs.length === 0) {
				const missingText =
					missingIds.length > 0
						? ` Unknown job id(s): ${missingIds.join(", ")}. Use op=list to see active jobs.`
						: "";
				return {
					content: [
						{
							type: "text",
							text: shouldWait
								? `No matching running jobs to wait for.${missingText}`
								: `No running jobs or unread job output.${missingText}`,
						},
					],
					details: { op: "output", jobs, ...(interruptedBySteer ? { interruptedBySteer: true } : {}) },
				};
			}

			const finished = jobs.filter((job) => job.status !== "running");
			const running = jobs.filter((job) => job.status === "running");
			const parts: string[] = [];
			const budget = { spent: 0 };
			const receipts: ToolPickupReceipt[] = [];
			const verifications: JobPickupVerification[] = [];
			try {
				if (missingIds.length > 0) {
					parts.push(`Unknown job id(s): ${missingIds.join(", ")}`);
				}
				if (finished.length > 0) {
					parts.push(
						`## Finished (${finished.length})`,
						...(await formatOutputSections(toolCallId, finished, budget, receipts, verifications, signal)),
					);
				}
				if (running.length > 0) {
					parts.push(
						`## Still running (${running.length})`,
						...(await formatOutputSections(toolCallId, running, budget, receipts, verifications, signal)),
					);
					if (interruptedBySteer) {
						parts.push("Wait interrupted by user steer; job still running. Address the user's message.");
					} else if (shouldWait) {
						parts.push(
							"Finish independent work, then end the turn; completion wakes the channel that started each job. Do not loop on wait.",
						);
					}
				}
				if (options.registerJobPickup) {
					for (const receipt of receipts) options.registerJobPickup(receipt);
				} else {
					for (const receipt of receipts) await receipt.commit();
				}
			} catch (error) {
				for (const receipt of receipts) {
					await receipt.release("requeue").catch(() => undefined);
				}
				throw error;
			}
			return {
				content: [{ type: "text", text: parts.join("\n\n") }],
				details: {
					op: "output",
					jobs,
					...(verifications.length > 0 ? { pickups: verifications } : {}),
					...(interruptedBySteer ? { interruptedBySteer: true } : {}),
				},
			};
		},
	};
}
