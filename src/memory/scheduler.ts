import { dirname } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { DeskConversation } from "../desk/types.js";
import * as log from "../log.js";
import type { ModelRequests } from "../models/requests.js";
import { errorMessage } from "../shared/text-utils.js";
import { hasDueBoundaryReflectWork } from "./boundary-work.js";
import { shouldRunReflect } from "./maintenance-gates.js";
import { readMemoryMaintenanceState } from "./maintenance-state.js";
import { type MemoryMaintenanceInput, resolveMemoryMaintenanceSettings } from "./maintenance-tuning.js";
import { runReflectJob } from "./reflect-job.js";
import { type DeskIndexTarget, pruneOrphanSearchIndexes, syncDeskSearchIndex } from "./search-index-sync.js";
import { digestTaskArchives, type TaskArchiveReflectRuntime } from "./task-archive-digest.js";

export interface MemoryMaintenanceRuntimeContext {
	conversation: DeskConversation;
	workspaceDir: string;
	/**
	 * Transcript accessors, not arrays: the scheduler visits a conversation every tick but almost
	 * every tick is denied by a cheap schedule gate. Copying (and then scanning) the whole
	 * transcript before that verdict was the entire steady-state cost of an idle daemon.
	 */
	messages: () => AgentMessage[];
	sessionEntries: () => SessionEntry[];
	model: Model<Api>;
	modelRequests: ModelRequests;
	resolveFallbackModel?: () => Promise<Model<Api> | null>;
	dispose?: () => Promise<void> | void;
	settings: { memoryMaintenance: MemoryMaintenanceInput };
}

export interface MemoryMaintenanceSchedulerOptions {
	appHomeDir: string;
	/**
	 * The candidates: every conversation that is currently bound, in an active
	 * desk. An unbound conversation already got its last reflect when its runner was disposed at
	 * rebind, and a dormant desk does no background work.
	 */
	getConversations: () => DeskConversation[];
	getRuntimeContext: (conversation: DeskConversation) => Promise<MemoryMaintenanceRuntimeContext | null>;
	/** Lightweight desk-level model runtime for task archive reflection (does not require a session JSONL). */
	getReflectRuntime?: () => Promise<TaskArchiveReflectRuntime | null>;
	isChannelActive: (channelId: string) => boolean;
	getSettings: () => { memoryMaintenance: MemoryMaintenanceInput };
	intervalMs?: number;
	syncSearchIndex?: (target: DeskIndexTarget) => Promise<unknown>;
}

const DEFAULT_TICK_INTERVAL_MS = 60_000;
/** Re-scan completely idle desks at most once every 10 minutes instead of every 60s tick. */
const SEARCH_INDEX_IDLE_RESYNC_MS = 10 * 60_000;

/**
 * Cheap due-time predicate, evaluated before `getRuntimeContext` (transcript access, model
 * resolution, settings reload) is paid for.
 *
 * Reuses the real gate with optimistic material (transcript-derived checks always pass), so the
 * only work here is one state-file read plus timestamp arithmetic. The gate's material check is a
 * purely additive restriction on top of the cheap checks (interval/backoff/idle/dirty), so
 * optimistic material can only ever make this predicate *more* permissive than the real job would
 * be — it never wrongly skips a channel the job would actually run for.
 */
async function mightReflectBeDue(input: {
	appHomeDir: string;
	conversation: DeskConversation;
	settings: { memoryMaintenance: MemoryMaintenanceInput };
	now: Date;
}): Promise<boolean> {
	if (await hasDueBoundaryReflectWork(input.conversation, input.now.getTime())) return true;
	if (!input.settings.memoryMaintenance.enabled) return false;
	const state = await readMemoryMaintenanceState(input.appHomeDir, input.conversation);
	return shouldRunReflect({
		now: input.now,
		state,
		maintenance: resolveMemoryMaintenanceSettings(input.settings.memoryMaintenance),
		channelActive: false,
		material: () => ({ hasNewEntry: true, hasMeaningfulExchange: true }),
	}).allowed;
}

export class MemoryMaintenanceScheduler {
	private timer: ReturnType<typeof setInterval> | null = null;
	private activeRun: Promise<void> | null = null;
	private orphansPruned = false;
	private nextIndex = 0;
	private readonly startedAtMs = Date.now();
	private readonly lastSearchIndexSync = new Map<string, { syncedAtMs: number; activitySignature: string }>();

	constructor(private readonly options: MemoryMaintenanceSchedulerOptions) {}

	start(): void {
		if (this.timer) {
			return;
		}
		this.timer = setInterval(() => {
			void this.runOnce().catch((error) => {
				log.logWarn("memory.scheduler.tick_failed", "Memory maintenance tick failed", {
					reason: errorMessage(error),
				});
			});
		}, this.options.intervalMs ?? DEFAULT_TICK_INTERVAL_MS);
		this.timer.unref?.();
	}

	stop(): void {
		if (!this.timer) {
			return;
		}
		clearInterval(this.timer);
		this.timer = null;
	}

	async drain(): Promise<void> {
		await this.activeRun;
	}

	async runOnce(now = new Date()): Promise<void> {
		if (this.activeRun) {
			return;
		}
		const run = this.executeOnce(now);
		this.activeRun = run;
		try {
			await run;
		} finally {
			if (this.activeRun === run) this.activeRun = null;
		}
	}

	private async executeOnce(now: Date): Promise<void> {
		const settings = this.options.getSettings();
		const conversations = this.options.getConversations();
		if (conversations.length === 0) {
			return;
		}
		await this.syncSearchIndexesOnce(conversations, now);
		// Digest newly closed archived tasks per unique desk (B1). Recurring instances cost
		// zero LLM calls; if a one-off task runs reflect, spend this tick's single LLM call
		// there and return.
		if (settings.memoryMaintenance.enabled) {
			const usedLlmForTask = await this.digestArchivedTasksOnce(conversations, settings, now);
			if (usedLlmForTask) return;
		}
		// One conversation per tick, round-robin: a reflect pass is an LLM call, and the first
		// due conversation is as good a place to spend it as any.
		let selected: DeskConversation | undefined;
		let index = this.nextIndex % conversations.length;
		for (let scanned = 0; scanned < conversations.length && !selected; scanned++) {
			const conversation = conversations[index];
			if (
				conversation &&
				!this.options.isChannelActive(conversation.channelId) &&
				(await mightReflectBeDue({ appHomeDir: this.options.appHomeDir, conversation, settings, now }))
			) {
				selected = conversation;
			}
			index = (index + 1) % conversations.length;
		}
		this.nextIndex = index;
		if (selected) await this.runConversationOnce(selected, now);
	}

	private async deskActivitySignature(deskConversations: DeskConversation[]): Promise<string> {
		const parts = await Promise.all(
			deskConversations
				.slice()
				.sort((a, b) => a.conversation.localeCompare(b.conversation))
				.map(async (conversation) => {
					const state = await readMemoryMaintenanceState(this.options.appHomeDir, conversation);
					return `${conversation.conversation}:${state.lastActivityAt ?? ""}:${state.dirty ? 1 : 0}`;
				}),
		);
		return parts.join("|");
	}

	private async syncSearchIndexesOnce(conversations: DeskConversation[], now: Date): Promise<void> {
		const { appHomeDir, syncSearchIndex = syncDeskSearchIndex } = this.options;
		if (!this.orphansPruned) {
			this.orphansPruned = true;
			try {
				await pruneOrphanSearchIndexes(appHomeDir, dirname(conversations[0].deskDir));
			} catch (error) {
				log.logWarn("memory.search_index.prune_failed", "Search index prune failed", {
					reason: errorMessage(error),
				});
			}
		}
		const byDesk = new Map<string, { deskDir: string; conversations: DeskConversation[] }>();
		for (const conversation of conversations) {
			const group = byDesk.get(conversation.desk);
			if (group) group.conversations.push(conversation);
			else byDesk.set(conversation.desk, { deskDir: conversation.deskDir, conversations: [conversation] });
		}
		const nowMs = now.getTime();
		for (const [desk, { deskDir, conversations: deskConversations }] of byDesk) {
			const anyActive = deskConversations.some((conv) => this.options.isChannelActive(conv.channelId));
			const activitySignature = await this.deskActivitySignature(deskConversations);
			const last = this.lastSearchIndexSync.get(desk);
			if (
				!anyActive &&
				last &&
				last.activitySignature === activitySignature &&
				nowMs - last.syncedAtMs < SEARCH_INDEX_IDLE_RESYNC_MS
			) {
				continue;
			}
			try {
				await syncSearchIndex({ appHomeDir, desk, deskDir });
				this.lastSearchIndexSync.set(desk, { syncedAtMs: nowMs, activitySignature });
			} catch (error) {
				log.logWarn("memory.search_index.sync_failed", "Search index sync failed", {
					reason: errorMessage(error),
					fields: { desk },
				});
			}
		}
	}

	private async digestArchivedTasksOnce(
		conversations: DeskConversation[],
		settings: { memoryMaintenance: MemoryMaintenanceInput },
		now: Date,
	): Promise<boolean> {
		const byDesk = new Map<string, DeskConversation[]>();
		for (const conversation of conversations) {
			const list = byDesk.get(conversation.desk);
			if (list) list.push(conversation);
			else byDesk.set(conversation.desk, [conversation]);
		}
		const maintenance = resolveMemoryMaintenanceSettings(settings.memoryMaintenance);
		for (const [desk, deskConversations] of byDesk) {
			try {
				const result = await digestTaskArchives({
					target: deskConversations[0],
					now,
					initialWatermarkMs: this.startedAtMs,
					failureBackoffMinutes: maintenance.failureBackoffMinutes,
					loadReflectRuntime: async () => {
						if (this.options.getReflectRuntime) {
							return this.options.getReflectRuntime();
						}
						for (const candidate of deskConversations) {
							const context = await this.options.getRuntimeContext(candidate);
							if (context) {
								return {
									workspaceDir: context.workspaceDir,
									model: context.model,
									modelRequests: context.modelRequests,
									resolveFallbackModel: context.resolveFallbackModel,
									dispose: context.dispose,
								};
							}
						}
						return null;
					},
				});
				if (result.usedLlm) return true;
			} catch (error) {
				log.logWarn("memory.task_digest.failed", "Task archive digest failed", {
					reason: errorMessage(error),
					fields: { desk },
				});
			}
		}
		return false;
	}

	private async runConversationOnce(conversation: DeskConversation, now: Date): Promise<void> {
		if (this.options.isChannelActive(conversation.channelId)) {
			return;
		}
		const context = await this.options.getRuntimeContext(conversation);
		if (!context) {
			return;
		}
		try {
			await runReflectJob({
				appHomeDir: this.options.appHomeDir,
				conversation: context.conversation,
				workspaceDir: context.workspaceDir,
				channelActive: this.options.isChannelActive(conversation.channelId),
				now,
				settings: context.settings,
				model: context.model,
				modelRequests: context.modelRequests,
				resolveFallbackModel: context.resolveFallbackModel,
				messages: context.messages,
				sessionEntries: context.sessionEntries,
			});
		} finally {
			await context.dispose?.();
		}
	}
}
