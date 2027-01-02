/**
 * L12 asset projection helpers for `WebConsoleReviewPort`:
 * Memory (list/detail/Tombstone forget), Journal, Events & Triggers (with redacted webhook
 * details and zero secret leakage), Skills, and zero-network MCP status/reload.
 */
import { existsSync } from "node:fs";
import { readdir, readFile, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Cron } from "croner";
import type { BootstrapPaths } from "../app/home.js";
import type { WakeEvent } from "../channel/channel-event.js";
import { loadToolsConfig } from "../config/tools.js";
import { getDeskDir, isDeskName, normalizeDeskName } from "../desk/paths.js";
import type { DeskConversation } from "../desk/types.js";
import { resolveEventPath } from "../events/commands.js";
import { ensureEventHistoryFile, getEventHistoryAppender, readEventHistoryLines } from "../events/history.js";
import { describeEventPayload, parseScheduledEventContent } from "../events/parse.js";
import type { EventHistoryRecord, TriggerEvent } from "../events/types.js";
import {
	DEFAULT_TRIGGER_DEDUPE_WINDOW_SEC,
	DEFAULT_TRIGGER_SIGNATURE_HEADER,
	validateScheduledEvent,
} from "../events/validation.js";
import type { McpManagerPort } from "../mcp/types.js";
import { getDeskMemoryQueue } from "../memory/desk-memory-queue.js";
import { buildMemoryIndexForBootstrap, MEMORY_INDEX_MAX_UNITS } from "../memory/index-budget.js";
import { listJournalDates, readJournalDay } from "../memory/journal.js";
import { readLatestDeskReflectAt } from "../memory/maintenance-state.js";
import { appendMemoryReviewLog } from "../memory/review-log.js";
import {
	applyMemoryOps,
	listMemoryEntries,
	MEMORY_TYPE_ORDER,
	type MemoryEntry,
	type MemoryType,
	memoryActivityDate,
	readMemoryEntry,
} from "../memory/store.js";
import { hashMemoryContent } from "../memory/tombstones.js";
import { formatModelReference } from "../models/reference.js";
import { loadSecurityConfigWithDiagnostics } from "../security/config.js";
import { formatLocalTime, localDayKey } from "../shared/local-time.js";
import { countPromptUnits } from "../shared/prompt-units.js";
import { clipText, errorMessage, eventNameFromFilename } from "../shared/text-utils.js";
import { loadPipiclawSkills } from "../skills/loader.js";
import { loadDetachedSubAgentDiscovery } from "../subagents/detached-discovery.js";
import { getExternalHarness } from "../subagents/external/registry.js";
import type { ConsoleGlobalEvent } from "../webapi/console/port.js";
import type {
	ConsoleEventHistoryResult,
	ConsoleEventItem,
	ConsoleEventListResult,
	ConsoleEventTriggerInfo,
	ConsoleJournalDayResult,
	ConsoleJournalListResult,
	ConsoleMcpResult,
	ConsoleMemoryDetail,
	ConsoleMemoryEntrySummary,
	ConsoleMemoryListResult,
	ConsoleSkillDetail,
	ConsoleSkillItem,
	ConsoleSkillsResult,
} from "../webapi/console/review-port.js";
import type {
	ConsoleDeskSearchResult,
	ConsoleEventTriggerResult,
	ConsoleMemorySaveInput,
	ConsoleMemorySaveResult,
	ConsoleSubAgentRoleItem,
	ConsoleSubAgentRolesResult,
} from "../webapi/console/workbench-types.js";
import { badRequest, conflict, notFound } from "../webapi/errors.js";
import { getDeskBoundaryReflectStatus, retryDeskBoundaryReflect, searchDeskHistory } from "./console-search.js";
import type { DeskRuntime } from "./desk-runtime.js";
import type { TaskLane } from "./task-lane.js";
import { createTaskSpawner } from "./task-spawn.js";
import type { TransportRegistry } from "./transports.js";

const STALE_UNCONFIRMED_DAYS = 90;
const stripCodeTicks = (raw: string): string => raw.trim().replace(/^`+|`+$/g, "");

export interface ReviewAssetsDeps {
	paths: BootstrapPaths;
	deskRuntime: DeskRuntime;
	transports: TransportRegistry;
	mcpManager: McpManagerPort;
	taskLane?: TaskLane;
	emitEvent?: (event: ConsoleGlobalEvent) => void;
}

function resolveDeskDirOrThrow(
	deps: ReviewAssetsDeps,
	rawDesk: string,
): { desk: string; deskDir: string; cwd: string } {
	const desk = normalizeDeskName(rawDesk);
	if (!isDeskName(desk)) throw notFound(`Desk ${rawDesk}`);
	const cwd = deps.deskRuntime.deskCwd(desk);
	if (!cwd) throw notFound(`Desk ${desk}`);
	return { desk, deskDir: getDeskDir(deps.paths.workspaceDir, desk), cwd };
}

function isStaleAgentEntry(entry: MemoryEntry, today: string): boolean {
	if (entry.source !== "agent" || entry.expires) return false;
	const activity = memoryActivityDate(entry);
	const diffDays = (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${activity}T00:00:00Z`)) / 86_400_000;
	return Number.isFinite(diffDays) && diffDays >= STALE_UNCONFIRMED_DAYS;
}

function toMemorySummary(desk: string, entry: MemoryEntry, today: string): ConsoleMemoryEntrySummary {
	return {
		name: entry.name,
		type: entry.type,
		description: entry.description,
		source: entry.source,
		created: entry.created,
		updated: entry.updated,
		...(entry.confirmed ? { confirmed: entry.confirmed } : {}),
		...(entry.expires ? { expires: entry.expires } : {}),
		malformed: Boolean(entry.malformed),
		stale: isStaleAgentEntry(entry, today),
		hasBody: entry.body.trim().length > 0,
		rawUrl: `/v1/console/desks/${encodeURIComponent(desk)}/raw/desk/memory/${encodeURIComponent(entry.name)}.md`,
	};
}

function defaultTriggerOrigin(deps: ReviewAssetsDeps): string | undefined {
	const raw = deps.transports.triggerEndpoints?.().tcpBaseUrl;
	if (!raw) return undefined;
	return raw.replace("://0.0.0.0:", "://127.0.0.1:").replace("://[::]:", "://[::1]:");
}

function buildTriggerInfo(
	desk: string,
	name: string,
	event: TriggerEvent,
	originBaseUrl?: string,
): ConsoleEventTriggerInfo {
	const endpointPath = `/v1/triggers/${encodeURIComponent(desk)}/${encodeURIComponent(name)}`;
	const base = originBaseUrl?.replace(/\/$/, "") || "http://127.0.0.1:8787";
	const url = `${base}${endpointPath}`;
	const signatureHeader = event.trigger.signatureHeader ?? DEFAULT_TRIGGER_SIGNATURE_HEADER;
	const dedupeWindowSec = event.trigger.dedupeWindowSec ?? DEFAULT_TRIGGER_DEDUPE_WINDOW_SEC;
	const cooldownSec = event.trigger.cooldownSec ?? 0;

	// Never embed secret env var values; only show the variable name and redacted shell placeholder.
	const curlSnippet =
		event.trigger.auth === "hmac-sha256"
			? [
					`BODY='{"event":"test"}'`,
					`SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "\${${event.trigger.secretEnv}:?set ${event.trigger.secretEnv}}" | awk '{print "sha256="$2}')`,
					`curl -sS -X POST '${url}' \\`,
					`  -H 'Content-Type: application/json' \\`,
					`  -H '${signatureHeader}: '"$SIG" \\`,
					`  --data "$BODY"`,
				].join("\n")
			: [
					`curl -sS -X POST '${url}' \\`,
					`  -H 'Authorization: Bearer <YOUR_WEBAPI_KEY>' \\`,
					`  -H 'Content-Type: application/json' \\`,
					`  --data '{"event":"test"}'`,
				].join("\n");

	return {
		endpointPath,
		auth: event.trigger.auth,
		...(event.trigger.secretEnv
			? {
					secretEnv: event.trigger.secretEnv,
					secretConfigured: Boolean(process.env[event.trigger.secretEnv]?.trim()),
				}
			: {}),
		...(event.trigger.auth === "hmac-sha256" ? { signatureHeader } : {}),
		...(event.trigger.dedupeHeader ? { dedupeHeader: event.trigger.dedupeHeader } : {}),
		...(event.trigger.dedupeField ? { dedupeField: event.trigger.dedupeField } : {}),
		dedupeWindowSec,
		cooldownSec,
		curlSnippet,
	};
}

function computeNextPeriodicRun(schedule: string): string | undefined {
	try {
		const next = new Cron(schedule).nextRun();
		return next ? next.toISOString() : undefined;
	} catch {
		return undefined;
	}
}

export function createReviewAssetsAdapter(deps: ReviewAssetsDeps) {
	return {
		async searchDesk(rawDesk: string, query: { query: string; limit?: number }): Promise<ConsoleDeskSearchResult> {
			const { desk, deskDir } = resolveDeskDirOrThrow(deps, rawDesk);
			return searchDeskHistory({
				appHomeDir: deps.paths.appHomeDir,
				workspaceDir: deps.paths.workspaceDir,
				desk,
				deskDir,
				query: query.query,
				limit: query.limit ?? 20,
				deskRuntime: deps.deskRuntime,
				transports: deps.transports,
			});
		},

		async listMemory(rawDesk: string, query: { type?: MemoryType; q?: string }): Promise<ConsoleMemoryListResult> {
			const { desk, deskDir, cwd } = resolveDeskDirOrThrow(deps, rawDesk);
			const [all, lastReflectAt, boundaryReflect] = await Promise.all([
				listMemoryEntries(deskDir),
				readLatestDeskReflectAt(deps.paths.appHomeDir, desk).catch(() => undefined),
				getDeskBoundaryReflectStatus(desk, deskDir, cwd).catch(() => ({ pending: 0, backedOff: 0, failed: 0 })),
			]);
			const today = localDayKey();
			const byType: Record<MemoryType, number> = { user: 0, feedback: 0, project: 0, reference: 0 };
			for (const entry of all) {
				byType[entry.type] = (byType[entry.type] ?? 0) + 1;
			}
			const probationary = all
				.filter((e): e is MemoryEntry & { expires: string } => Boolean(e.expires))
				.sort((a, b) => a.expires.localeCompare(b.expires));
			const staleCount = all.filter((e) => isStaleAgentEntry(e, today)).length;
			const malformedCount = all.filter((e) => e.malformed).length;
			const tiered = buildMemoryIndexForBootstrap(all, MEMORY_INDEX_MAX_UNITS);

			const needle = query.q?.toLowerCase();
			const filtered = all.filter((entry) => {
				if (query.type && entry.type !== query.type) return false;
				if (!needle) return true;
				return (
					entry.name.toLowerCase().includes(needle) ||
					entry.description.toLowerCase().includes(needle) ||
					entry.body.toLowerCase().includes(needle)
				);
			});

			return {
				desk,
				overview: {
					total: all.length,
					byType,
					probationaryCount: probationary.length,
					...(probationary[0]?.expires ? { earliestExpires: probationary[0].expires } : {}),
					staleCount,
					malformedCount,
					...(lastReflectAt ? { lastReflectAt } : {}),
					indexUnits: countPromptUnits(tiered.text),
					indexMaxUnits: MEMORY_INDEX_MAX_UNITS,
					indexOverBudget: tiered.overBudget,
					boundaryReflect,
				},
				entries: filtered.map((entry) => toMemorySummary(desk, entry, today)),
			};
		},

		async saveMemoryEntry(
			rawDesk: string,
			name: string,
			input: ConsoleMemorySaveInput,
			actor: string,
		): Promise<ConsoleMemorySaveResult> {
			const { desk, deskDir, cwd } = resolveDeskDirOrThrow(deps, rawDesk);
			const conversation: DeskConversation = {
				desk,
				deskDir,
				cwd,
				channelId: `webapi:console:${actor}`,
				conversation: "console",
				conversationDir: deskDir,
			};
			const outcome = await getDeskMemoryQueue().run(conversation, async () => {
				const existing = await readMemoryEntry(deskDir, name);
				if (existing) {
					return applyMemoryOps(deskDir, [
						{
							op: "update",
							name,
							type: input.type,
							description: input.description,
							...(input.details !== undefined ? { details: input.details } : {}),
							source: "user",
							expires: null,
						},
					]);
				}
				return applyMemoryOps(deskDir, [
					{
						op: "add",
						name,
						type: input.type,
						description: input.description,
						...(input.details !== undefined ? { details: input.details } : {}),
						source: "user",
						expires: null,
					},
				]);
			});
			if (outcome.skippedSecret > 0) {
				throw badRequest("secret_detected", "记忆内容包含疑似密钥或敏感凭据，已拒绝保存。", "description");
			}
			deps.emitEvent?.({ type: "assets.updated", desk, kind: "memory" });
			return { saved: true, desk, name };
		},

		async retryMemoryBoundary(rawDesk: string): Promise<{ requeued: number }> {
			const { desk, deskDir, cwd } = resolveDeskDirOrThrow(deps, rawDesk);
			const requeued = await retryDeskBoundaryReflect(desk, deskDir, cwd);
			if (requeued > 0) {
				deps.emitEvent?.({ type: "assets.updated", desk, kind: "memory" });
			}
			return { requeued };
		},

		async getMemoryEntry(rawDesk: string, name: string): Promise<ConsoleMemoryDetail | undefined> {
			const { desk, deskDir } = resolveDeskDirOrThrow(deps, rawDesk);
			const entry = await readMemoryEntry(deskDir, name);
			if (!entry) return undefined;
			const today = localDayKey();
			return {
				...toMemorySummary(desk, entry, today),
				body: entry.body,
			};
		},

		async forgetMemoryEntry(
			rawDesk: string,
			name: string,
			actor: string,
		): Promise<{ kind: "deleted" } | { kind: "not_found" }> {
			const { desk, deskDir, cwd } = resolveDeskDirOrThrow(deps, rawDesk);
			const entry = await readMemoryEntry(deskDir, name);
			if (!entry) return { kind: "not_found" };
			const conversation: DeskConversation = {
				desk,
				deskDir,
				cwd,
				channelId: `webapi:console:${actor}`,
				conversation: "console",
				conversationDir: deskDir,
			};
			await getDeskMemoryQueue().run(conversation, () =>
				applyMemoryOps(deskDir, [{ op: "delete", name, reason: "web-console forget" }]),
			);
			await appendMemoryReviewLog(deskDir, {
				timestamp: new Date().toISOString(),
				channelId: conversation.channelId,
				reason: "memory-forget",
				actions: [{ op: "forget", name, contentHash: hashMemoryContent(entry.description) }],
			}).catch(() => undefined);
			deps.emitEvent?.({ type: "assets.updated", desk, kind: "memory" });
			return { kind: "deleted" };
		},

		async listJournal(rawDesk: string): Promise<ConsoleJournalListResult> {
			const { desk, deskDir } = resolveDeskDirOrThrow(deps, rawDesk);
			const dates = (await listJournalDates(deskDir)).slice().reverse();
			const latestDate = dates[0];
			const latestContent = latestDate ? await readJournalDay(deskDir, latestDate) : undefined;
			return {
				desk,
				dates,
				...(latestDate
					? {
							latestDate,
							latestContent: latestContent ?? "",
							latestRawUrl: `/v1/console/desks/${encodeURIComponent(desk)}/raw/desk/journal/${encodeURIComponent(latestDate)}.md`,
						}
					: {}),
			};
		},

		async getJournalDay(rawDesk: string, date: string): Promise<ConsoleJournalDayResult | undefined> {
			const { desk, deskDir } = resolveDeskDirOrThrow(deps, rawDesk);
			const content = await readJournalDay(deskDir, date);
			if (!content.trim()) return undefined;
			return {
				desk,
				date,
				content,
				rawUrl: `/v1/console/desks/${encodeURIComponent(desk)}/raw/desk/journal/${encodeURIComponent(date)}.md`,
			};
		},

		async listEvents(rawDesk: string, originBaseUrl?: string): Promise<ConsoleEventListResult> {
			const { desk, deskDir } = resolveDeskDirOrThrow(deps, rawDesk);
			const dir = join(deskDir, "events");
			if (!existsSync(dir)) return { desk, events: [] };
			const filenames = (await readdir(dir)).filter((f) => f.endsWith(".json")).sort();
			const security = loadSecurityConfigWithDiagnostics(deps.paths.appHomeDir).config;
			const commandGuardConfig = security.enabled ? security.commandGuard : undefined;

			const events: ConsoleEventItem[] = [];
			for (const filename of filenames) {
				const eventPath = join(dir, filename);
				const name = eventNameFromFilename(filename);
				const hasRecentError = existsSync(`${eventPath}.error.txt`);
				let rawJson = "";
				try {
					rawJson = await readFile(eventPath, "utf-8");
					const parsed = parseScheduledEventContent(rawJson, filename);
					validateScheduledEvent(parsed, { enforceOneShotLead: false, commandGuardConfig });
					const bound = deps.deskRuntime.isBoundTo(parsed.channelId, desk);
					const channelLabel = stripCodeTicks(deps.transports.describeChannel(parsed.channelId));
					events.push({
						name,
						type: parsed.type,
						valid: true,
						hasRecentError,
						channelId: parsed.channelId,
						channelLabel,
						channelBound: bound,
						...(parsed.type === "periodic"
							? { schedule: parsed.schedule, nextRunAt: computeNextPeriodicRun(parsed.schedule) }
							: {}),
						...(parsed.type === "one-shot" ? { at: parsed.at, nextRunAt: parsed.at } : {}),
						payloadKind: parsed.task ? "task" : "text",
						payloadPreview: describeEventPayload(parsed),
						hasPreAction: Boolean(parsed.preAction),
						...(parsed.preAction ? { preActionCommand: parsed.preAction.command } : {}),
						...(parsed.type === "trigger"
							? {
									trigger: buildTriggerInfo(desk, name, parsed, originBaseUrl ?? defaultTriggerOrigin(deps)),
								}
							: {}),
						rawJson,
					});
				} catch (error) {
					events.push({
						name,
						type: "invalid",
						valid: false,
						error: errorMessage(error),
						hasRecentError,
						channelBound: false,
						hasPreAction: false,
						...(rawJson ? { rawJson } : {}),
					});
				}
			}
			return { desk, events };
		},

		async getEventHistory(
			rawDesk: string,
			query: { name?: string; limit?: number },
		): Promise<ConsoleEventHistoryResult> {
			const { desk } = resolveDeskDirOrThrow(deps, rawDesk);
			const lines = await readEventHistoryLines(deps.paths.eventHistoryPath);
			const limit = Math.max(1, Math.min(500, query.limit ?? 100));
			const records: EventHistoryRecord[] = [];
			for (const line of lines) {
				try {
					const parsed = JSON.parse(line) as Partial<EventHistoryRecord>;
					if (typeof parsed.ts !== "string" || typeof parsed.eventName !== "string") continue;
					if (parsed.desk !== desk) continue;
					if (query.name && parsed.eventName !== query.name) continue;
					records.push(parsed as EventHistoryRecord);
				} catch {
					// Skip malformed history line.
				}
			}
			return {
				desk,
				...(query.name ? { name: query.name } : {}),
				records: records.slice(-limit).reverse(),
			};
		},

		async triggerEvent(
			rawDesk: string,
			name: string,
			options?: { enqueueWake?: (event: WakeEvent) => boolean },
		): Promise<ConsoleEventTriggerResult | { kind: "not_found" }> {
			const { desk, deskDir } = resolveDeskDirOrThrow(deps, rawDesk);
			const { eventName, eventPath } = resolveEventPath(deskDir, name);
			if (!existsSync(eventPath)) return { kind: "not_found" };
			const filename = `${eventName}.json`;
			const rawJson = await readFile(eventPath, "utf-8");
			const security = loadSecurityConfigWithDiagnostics(deps.paths.appHomeDir).config;
			const commandGuardConfig = security.enabled ? security.commandGuard : undefined;
			let parsed: ReturnType<typeof parseScheduledEventContent>;
			try {
				parsed = parseScheduledEventContent(rawJson, filename);
				validateScheduledEvent(parsed, { enforceOneShotLead: false, commandGuardConfig });
			} catch (error) {
				throw badRequest("invalid_event", errorMessage(error));
			}

			const findAvailableDeskChannel = (): string | undefined => {
				if (deps.deskRuntime.isBoundTo(parsed.channelId, desk) && deps.transports.isReachable(parsed.channelId)) {
					return parsed.channelId;
				}
				const bindings = deps.deskRuntime.bindingTable();
				for (const [channelId, binding] of Object.entries(bindings)) {
					if (binding.desk === desk && deps.transports.isReachable(channelId)) {
						return channelId;
					}
				}
				return undefined;
			};

			const appendHistory = (
				action: EventHistoryRecord["action"],
				result: EventHistoryRecord["result"],
				channelId: string,
				reason?: string,
			) => {
				ensureEventHistoryFile(deps.paths.eventHistoryPath);
				const appender = getEventHistoryAppender(deps.paths.eventHistoryPath);
				appender.tryAppend(
					{
						ts: formatLocalTime(),
						eventName,
						eventPath: resolve(eventPath),
						eventType: parsed.type,
						desk,
						channelId,
						action,
						result,
						...(reason ? { reason } : {}),
						textPreview: clipText(describeEventPayload(parsed), 160, {
							headRatio: 1,
							omitHint: "…",
							collapseWhitespace: true,
						}),
					},
					"critical",
				);
			};

			if (parsed.task) {
				if (!loadToolsConfig(deps.paths.appHomeDir).tools.tasks.enabled) {
					throw conflict("tasks_disabled", "当前已关闭后台任务功能（tools.tasks.enabled=false）。");
				}
				const targetChannel = findAvailableDeskChannel() ?? parsed.channelId;
				const spawner = createTaskSpawner({
					getDeskDir: (targetDesk) => getDeskDir(deps.paths.workspaceDir, targetDesk),
					wake: () => deps.taskLane?.notify(),
					notify: (targetDesk, ch, text) => deps.deskRuntime.sendFromDesk(targetDesk, ch, text),
				});
				const spawned = await spawner({
					eventName,
					desk,
					channelId: targetChannel,
					template: parsed.task,
					occurrence: new Date(),
					deliveryKey: `manual-${Date.now().toString(36)}`,
				});
				if (spawned.outcome === "skipped") {
					appendHistory("skipped", "skipped", targetChannel, `active instance ${spawned.id} already exists`);
					throw conflict("task_already_running", `该事件已有正在运行的任务实例 \`${spawned.id}\`。`);
				}
				appendHistory("triggered", "ok", targetChannel, "manual trigger from web console");
				deps.emitEvent?.({ type: "task.updated", desk, taskId: spawned.id, reason: "event_triggered" });
				deps.emitEvent?.({ type: "assets.updated", desk, kind: "events" });
				return { triggered: true, desk, name: eventName, kind: "task", taskId: spawned.id };
			}

			const targetChannel = findAvailableDeskChannel();
			if (!targetChannel) {
				appendHistory("skipped", "skipped", parsed.channelId, "channel unavailable or unbound");
				throw conflict("channel_unavailable", "该事件目标频道未绑定到当前工位或当前不可达，无法测试触发。");
			}
			const accepted = options?.enqueueWake
				? options.enqueueWake({
						source: "wake",
						producer: "EVENT",
						desk,
						channelId: targetChannel,
						text: parsed.text ?? "",
						ts: String(Date.now()),
						presentation: "awaited",
					})
				: false;
			if (!accepted) {
				appendHistory("queue_full", "error", targetChannel, "manual trigger queue full or wake sink unavailable");
				throw conflict("trigger_rejected", "目标频道当前队列已满或无法接收唤醒事件，请稍后重试。");
			}
			appendHistory("triggered", "ok", targetChannel, "manual trigger from web console");
			deps.emitEvent?.({ type: "assets.updated", desk, kind: "events" });
			return { triggered: true, desk, name: eventName, kind: "text" };
		},

		async deleteEvent(
			rawDesk: string,
			name: string,
		): Promise<{ kind: "deleted"; name: string } | { kind: "not_found" }> {
			const { desk, deskDir } = resolveDeskDirOrThrow(deps, rawDesk);
			const { eventName, eventPath } = resolveEventPath(deskDir, name);
			if (!existsSync(eventPath)) return { kind: "not_found" };
			await unlink(eventPath);
			await unlink(`${eventPath}.error.txt`).catch(() => undefined);
			deps.emitEvent?.({ type: "assets.updated", desk, kind: "events" });
			return { kind: "deleted", name: eventName };
		},

		async listSkills(): Promise<ConsoleSkillsResult> {
			const security = loadSecurityConfigWithDiagnostics(deps.paths.appHomeDir).config;
			const loaded = loadPipiclawSkills({
				workspaceDir: deps.paths.workspaceDir,
				securityConfig: security,
			});
			const shadowedCounts = new Map<string, number>();
			for (const diag of loaded.diagnostics) {
				if (diag.type === "collision" && diag.name) {
					shadowedCounts.set(diag.name, (shadowedCounts.get(diag.name) ?? 0) + 1);
				}
			}
			const skills: ConsoleSkillItem[] = loaded.skills.map((skill) => ({
				name: skill.name,
				description: skill.description,
				source: skill.source,
				filePath: skill.filePath,
				baseDir: skill.baseDir,
				shadowedCount: shadowedCounts.get(skill.name) ?? 0,
			}));
			return { skills, diagnostics: loaded.diagnostics };
		},

		async getSkillDetail(name: string): Promise<ConsoleSkillDetail | undefined> {
			const { skills } = await this.listSkills();
			const skill = skills.find((s) => s.name === name);
			if (!skill) return undefined;
			const content = await readFile(skill.filePath, "utf-8").catch(() => "");
			return { skill, content };
		},

		async listSubAgentRoles(): Promise<ConsoleSubAgentRolesResult> {
			const discovery = await loadDetachedSubAgentDiscovery({
				workspaceDir: deps.paths.workspaceDir,
				appHomeDir: deps.paths.appHomeDir,
				authConfigPath: deps.paths.authConfigPath,
				modelsConfigPath: deps.paths.modelsConfigPath,
			});
			const roles: ConsoleSubAgentRoleItem[] = discovery.agents.map((agent) => {
				const model =
					agent.runtime === "external"
						? agent.externalModelRef
						: (agent.modelRef ?? (agent.model ? formatModelReference(agent.model) : undefined));
				const mutates =
					agent.mutates ??
					(agent.tools.some((tool) => tool === "write" || tool === "edit" || tool === "bash") ? "write" : "read");
				const workload = agent.workload ?? (agent.runtime === "external" ? "heavy" : "light");
				const resumable =
					agent.runtime === "external" && agent.harness
						? Boolean(getExternalHarness(agent.harness)?.resumable)
						: undefined;
				return {
					name: agent.name,
					description: agent.description,
					runtime: agent.runtime,
					...(agent.builtin ? { builtin: true } : {}),
					...(agent.runtime === "external" && agent.harness ? { harness: agent.harness } : {}),
					...(model ? { model } : {}),
					workload,
					mutates,
					...(resumable !== undefined ? { resumable } : {}),
					available: !agent.unavailable,
					...(agent.unavailable ? { unavailableReason: agent.unavailable } : {}),
				};
			});
			return { roles, warnings: discovery.warnings };
		},

		getMcpStatus(): ConsoleMcpResult {
			// INV-2: strictly zero network calls — read cached server status snapshots only.
			return {
				servers: deps.mcpManager.getServerStatuses(),
				refreshedAt: new Date().toISOString(),
			};
		},

		async reloadMcp(): Promise<ConsoleMcpResult> {
			const nextConfig = loadToolsConfig(deps.paths.appHomeDir).tools.mcp;
			await deps.mcpManager.reload(nextConfig);
			const result = this.getMcpStatus();
			deps.emitEvent?.({ type: "assets.updated", kind: "mcp" });
			return result;
		},
	};
}

export { MEMORY_TYPE_ORDER };
