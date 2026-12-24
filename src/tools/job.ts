import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { DEFAULT_WAIT_TIMEOUT_SECONDS, type DeskJobManager, MAX_WAIT_TIMEOUT_SECONDS } from "../jobs/manager.js";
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
			description: `Max wait seconds when wait=true (default ${DEFAULT_WAIT_TIMEOUT_SECONDS}, max ${MAX_WAIT_TIMEOUT_SECONDS}).`,
		}),
	),
});

export interface JobToolOptions {
	jobManager: DeskJobManager;
	/** The calling channel: a job another channel of this desk started is labelled with its origin. */
	channelId: string;
	/** Subscribe to human steer notifications so `op=output wait=true` exits wait early without cancelling the job. */
	onUserSteer?: (listener: () => void) => () => void;
}

/** Total bytes of incremental job output `op=output` inlines across all jobs in one call. */
const OUTPUT_TOTAL_BUDGET = 96 * 1024;

interface JobToolArgs {
	op: "list" | "output" | "cancel";
	ids?: string[];
	wait?: boolean;
	timeout?: number;
}

export function createJobTool(options: JobToolOptions): AgentTool<typeof jobSchema> {
	const { jobManager } = options;

	function formatJobLine(job: JobSnapshot): string {
		const exit = job.exitCode !== undefined ? `, exit ${job.exitCode}` : "";
		const origin = job.channelId && job.channelId !== options.channelId ? `, started in ${job.channelId}` : "";
		return `- [${job.id}] ${job.label} — ${job.status} (${formatDuration(job.durationMs)}${exit}${origin})`;
	}

	async function formatIncrementalSections(jobs: JobSnapshot[], signal?: AbortSignal): Promise<string[]> {
		const sections: string[] = [];
		let spent = 0;
		for (const job of jobs) {
			const exit = job.exitCode !== undefined ? `, exit ${job.exitCode}` : "";
			const origin = job.channelId && job.channelId !== options.channelId ? `, started in ${job.channelId}` : "";
			const header = `### [${job.id}] ${job.label} — ${job.status} (${formatDuration(job.durationMs)}${exit}${origin})`;
			const remaining = OUTPUT_TOTAL_BUDGET - spent;
			if (remaining <= 0) {
				sections.push(
					`${header}\n(output omitted to stay within budget — run \`job op=output ids=["${job.id}"]\` for it)`,
				);
				continue;
			}
			const delta = await jobManager.readOutputDelta(job.id, Math.min(remaining, BASH_MAX_OUTPUT_BYTES), signal);
			const pathHint = delta ? `\n${formatFullOutputHint(delta.spillFile)}` : "";
			if (!delta || !delta.delta.trim()) {
				sections.push(`${header}\n(no new output)${pathHint}`);
				continue;
			}
			const clipped = truncateTail(delta.delta, {
				maxBytes: Math.min(remaining, BASH_MAX_OUTPUT_BYTES),
				maxLines: BASH_MAX_OUTPUT_LINES,
			}).content;
			spent += Buffer.byteLength(clipped, "utf-8");
			sections.push(`${header}\n${clipped}${pathHint}`);
		}
		return sections;
	}

	return {
		name: "job",
		label: "job",
		description:
			"Inspect/control desk background jobs. Completion wakes the starter; op=output reads incremental output (wait=true for brief wait). End turn instead of looping. See background-jobs.md.",
		parameters: jobSchema,
		execute: async (_toolCallId: string, { op, ids, wait, timeout }: JobToolArgs, signal?: AbortSignal) => {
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
			if (missingIds.length > 0) {
				parts.push(`Unknown job id(s): ${missingIds.join(", ")}`);
			}
			if (finished.length > 0) {
				parts.push(`## Finished (${finished.length})`, ...(await formatIncrementalSections(finished, signal)));
			}
			if (running.length > 0) {
				parts.push(`## Still running (${running.length})`, ...(await formatIncrementalSections(running, signal)));
				if (interruptedBySteer) {
					parts.push("Wait interrupted by user steer; job still running. Address the user's message.");
				} else if (shouldWait) {
					parts.push(
						"Finish independent work, then end the turn; completion wakes the channel that started each job. Do not loop on wait.",
					);
				}
			}
			return {
				content: [{ type: "text", text: parts.join("\n\n") }],
				details: { op: "output", jobs, ...(interruptedBySteer ? { interruptedBySteer: true } : {}) },
			};
		},
	};
}
