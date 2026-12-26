/**
 * L12 asset projection helpers for `WebConsoleReviewPort`:
 * Memory (list/detail/Tombstone forget), Journal, Events & Triggers (with redacted webhook
 * details and zero secret leakage), Skills, and zero-network MCP status/reload.
 */
import { existsSync } from "node:fs";
import { readdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { Cron } from "croner";
import type { BootstrapPaths } from "../app/home.js";
import { loadToolsConfig } from "../config/tools.js";
import { getDeskDir, isDeskName, normalizeDeskName } from "../desk/paths.js";
import type { DeskConversation } from "../desk/types.js";
import { resolveEventPath } from "../events/commands.js";
import { readEventHistoryLines } from "../events/history.js";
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
import { readMemoryMaintenanceState } from "../memory/maintenance-state.js";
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
import { loadSecurityConfigWithDiagnostics } from "../security/config.js";
import { localDayKey } from "../shared/local-time.js";
import { countPromptUnits } from "../shared/prompt-units.js";
import { errorMessage, eventNameFromFilename } from "../shared/text-utils.js";
import { loadPipiclawSkills } from "../skills/loader.js";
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
import { notFound } from "../webapi/errors.js";
import type { DeskRuntime } from "./desk-runtime.js";
import type { TransportRegistry } from "./transports.js";

const STALE_UNCONFIRMED_DAYS = 90;

export interface ReviewAssetsDeps {
	paths: BootstrapPaths;
	deskRuntime: DeskRuntime;
	transports: TransportRegistry;
	mcpManager: McpManagerPort;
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
		async listMemory(rawDesk: string, query: { type?: MemoryType; q?: string }): Promise<ConsoleMemoryListResult> {
			const { desk, deskDir, cwd } = resolveDeskDirOrThrow(deps, rawDesk);
			const all = await listMemoryEntries(deskDir);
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
			const syntheticConv: DeskConversation = {
				desk,
				deskDir,
				cwd,
				channelId: "webapi:console",
				conversation: "console",
				conversationDir: deskDir,
			};
			const maintState = await readMemoryMaintenanceState(deps.paths.appHomeDir, syntheticConv).catch(
				() => undefined,
			);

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
					...(maintState?.lastReflectAt ? { lastReflectAt: maintState.lastReflectAt } : {}),
					indexUnits: countPromptUnits(tiered.text),
					indexMaxUnits: MEMORY_INDEX_MAX_UNITS,
					indexOverBudget: tiered.overBudget,
				},
				entries: filtered.map((entry) => toMemorySummary(desk, entry, today)),
			};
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
					const channelLabel = deps.transports.describeChannel(parsed.channelId);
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
