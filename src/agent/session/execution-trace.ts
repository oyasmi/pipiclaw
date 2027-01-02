import { randomUUIDv7 } from "node:crypto";
import * as log from "../../log.js";
import { isRecord } from "../../shared/type-guards.js";
import type { RunnerProfile } from "../types.js";

/** Request, batch and runner identifiers shared by provider and tool execution logs. */
export class SessionExecutionTrace {
	readonly generation = randomUUIDv7();
	private request = 0;
	private startedAt = 0;
	private firstOutput = false;
	private turnStartedAt = 0;
	private turnRequests = 0;
	private turnTtftMs: number | undefined;
	private turnToolCalls = 0;
	private turnToolMs = 0;
	private readonly activeToolStarts = new Map<string, number>();

	constructor(
		private readonly profile: RunnerProfile,
		private readonly context: () => Record<string, unknown>,
	) {}

	private resetTurnTiming(startedAt: number): void {
		this.turnStartedAt = startedAt;
		this.turnRequests = 0;
		this.turnTtftMs = undefined;
		this.turnToolCalls = 0;
		this.turnToolMs = 0;
		this.activeToolStarts.clear();
	}

	fields(): Record<string, unknown> {
		let seq: number | undefined;
		if (this.profile.kind === "task") {
			try {
				seq = this.profile.session.seq();
			} catch {
				// Tools may be built before a step begins or after it has stopped.
			}
		}
		return {
			...this.context(),
			generation: this.generation,
			profile: this.profile.kind,
			...(this.profile.kind === "task" ? { taskId: this.profile.session.taskId, seq } : {}),
			request: this.request,
			batch: this.request,
		};
	}

	startRequest(): void {
		const now = Date.now();
		if (this.turnStartedAt === 0) {
			this.resetTurnTiming(now);
		}
		this.request++;
		this.turnRequests++;
		this.startedAt = now;
		this.firstOutput = false;
		log.logEvent("debug", "agent.provider.started", "Provider request started", { fields: this.fields() });
	}

	observe(event: unknown): void {
		if (!isRecord(event)) return;
		if (event.type === "agent_start") {
			this.resetTurnTiming(Date.now());
			return;
		}
		if (event.type === "tool_execution_start") {
			if (typeof event.toolCallId === "string") {
				this.activeToolStarts.set(event.toolCallId, Date.now());
			}
			log.logEvent("debug", "agent.tool.preparing", "Tool preparation started", {
				fields: { ...this.fields(), toolCallId: event.toolCallId, tool: event.toolName },
			});
		}
		if (event.type === "tool_execution_end") {
			this.turnToolCalls++;
			if (typeof event.toolCallId === "string") {
				const startedAt = this.activeToolStarts.get(event.toolCallId);
				if (startedAt !== undefined) {
					this.activeToolStarts.delete(event.toolCallId);
					this.turnToolMs += Math.max(0, Date.now() - startedAt);
				}
			}
			if (isRecord(event.result) && isRecord(event.result.details)) {
				const details = event.result.details;
				const asyncDetails = isRecord(details.async) ? details.async : undefined;
				const jobId =
					typeof asyncDetails?.jobId === "string"
						? asyncDetails.jobId
						: typeof details.jobId === "string"
							? details.jobId
							: undefined;
				const runId = typeof details.runId === "string" ? details.runId : undefined;
				const jobIds = Array.isArray(details.jobs)
					? details.jobs.flatMap((item) => (isRecord(item) && typeof item.id === "string" ? [item.id] : []))
					: undefined;
				if (jobId || runId || (jobIds && jobIds.length > 0)) {
					log.logEvent("debug", "agent.tool.correlated", "Tool execution correlated with orchestration handle", {
						fields: {
							...this.fields(),
							toolCallId: event.toolCallId,
							tool: event.toolName,
							localDetectedAt: Date.now(),
							...(jobId ? { jobId } : {}),
							...(runId ? { runId } : {}),
							...(jobIds && jobIds.length > 0 ? { jobIds } : {}),
						},
					});
				}
			}
		}
		if (
			!this.firstOutput &&
			event.type === "message_update" &&
			isRecord(event.assistantMessageEvent) &&
			String(event.assistantMessageEvent.type).endsWith("_delta")
		) {
			const elapsedMs = Math.max(0, Date.now() - this.startedAt);
			this.firstOutput = true;
			if (this.turnTtftMs === undefined) {
				this.turnTtftMs = elapsedMs;
			}
			log.logEvent("debug", "agent.provider.output", "Provider first output observed", {
				fields: { ...this.fields(), elapsedMs },
			});
		}
		if (event.type === "agent_end" && this.turnStartedAt > 0) {
			const turnElapsedMs = Math.max(0, Date.now() - this.turnStartedAt);
			const { channelId, ...restFields } = this.fields();
			log.logTurnTiming(
				typeof channelId === "string" ? { channelId } : undefined,
				{
					turnElapsedMs,
					...(this.turnTtftMs !== undefined ? { ttftMs: this.turnTtftMs } : {}),
					requests: this.turnRequests,
					toolCalls: this.turnToolCalls,
					toolMs: this.turnToolMs,
				},
				restFields,
			);
			this.resetTurnTiming(0);
		}
	}
}
