/**
 * L12 implementation of `WebConsoleReviewPort`: projects live/archived tasks, managed worktree
 * Git diffs, subagent runs, strictly read-only background job output, and desk assets without
 * introducing new persistence files or bloating `jobs/manager.ts` / `subagents/runs.ts`.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { BootstrapPaths } from "../app/home.js";
import { getDeskDir, isDeskName, normalizeDeskName } from "../desk/paths.js";
import type { JobRuntime } from "../jobs/runtime.js";
import type { McpManagerPort } from "../mcp/types.js";
import { loadSecurityConfigWithDiagnostics } from "../security/config.js";
import type { RunRecord } from "../subagents/run-record.js";
import type { SubAgentRuntime } from "../subagents/run-registry.js";
import { createUsage, effectiveBudget } from "../tasks/budget.js";
import { extractTaskTitle, parseTaskItems, readActiveTasks, type TaskLedgerEntry } from "../tasks/contract.js";
import type { TaskLiveSnapshot } from "../tasks/control.js";
import { effectiveTaskMode } from "../tasks/frontmatter.js";
import { readTaskLog, type TaskLogRecord } from "../tasks/loop-log.js";
import { readOptimizeLedger } from "../tasks/optimize-ledger.js";
import { readStoredTask, tasksDir } from "../tasks/store.js";
import type { ConsoleGlobalEvent } from "../webapi/console/port.js";
import type {
	ConsoleOutputSlice,
	ConsoleRunArtifact,
	ConsoleRunDetail,
	ConsoleRunSummary,
	ConsoleTaskAttention,
	ConsoleTaskDetail,
	ConsoleTaskListResult,
	ConsoleTaskLogPage,
	ConsoleTaskSummary,
	ConsoleTaskVerdictRef,
	ConsoleTaskWorktreeRef,
	WebConsoleReviewPort,
} from "../webapi/console/review-port.js";
import { computeWorktreeDiff } from "../webapi/console/worktree-diff.js";
import { badRequest, notFound } from "../webapi/errors.js";
import { createReviewAssetsAdapter } from "./console-review-assets.js";
import type { DeskRuntime } from "./desk-runtime.js";
import type { TaskLane } from "./task-lane.js";
import type { TransportRegistry } from "./transports.js";

const execFileAsync = promisify(execFile);
const MAX_SLICE_BYTES = 65_536;
const stripCodeTicks = (raw: string): string => raw.trim().replace(/^`+|`+$/g, "");
const roundUsd = (n: number): number => Math.round(n * 1_000_000) / 1_000_000;

export interface RuntimeConsoleReviewPortDeps {
	paths: BootstrapPaths;
	deskRuntime: DeskRuntime;
	transports: TransportRegistry;
	taskLane: TaskLane;
	runs: SubAgentRuntime;
	jobs: JobRuntime;
	mcpManager: McpManagerPort;
	emitEvent?: (event: ConsoleGlobalEvent) => void;
}

function encodeRelPath(relPath: string): string {
	return relPath
		.split("/")
		.filter(Boolean)
		.map((seg) => encodeURIComponent(seg))
		.join("/");
}

function rawDeskUrlForPath(desk: string, deskDir: string, absoluteFilePath: string): string | undefined {
	const rel = relative(deskDir, absoluteFilePath).replace(/\\/g, "/");
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
	return `/v1/console/desks/${encodeURIComponent(desk)}/raw/desk/${encodeRelPath(rel)}`;
}

async function readByteSlice(
	filePath: string,
	query: { offset?: number; maxBytes?: number },
): Promise<{
	text: string;
	offset: number;
	nextOffset: number;
	totalBytes: number;
	truncated: boolean;
	hasMore: boolean;
	fromTail: boolean;
}> {
	const maxBytes = Math.max(1, Math.min(MAX_SLICE_BYTES, query.maxBytes ?? MAX_SLICE_BYTES));
	const info = await stat(filePath).catch(() => undefined);
	if (!info || !info.isFile()) {
		return { text: "", offset: 0, nextOffset: 0, totalBytes: 0, truncated: false, hasMore: false, fromTail: false };
	}
	const totalBytes = info.size;
	const fromTail = query.offset === undefined;
	const start = fromTail ? Math.max(0, totalBytes - maxBytes) : Math.max(0, Math.min(query.offset!, totalBytes));
	const toRead = Math.min(maxBytes, Math.max(0, totalBytes - start));
	if (toRead === 0) {
		return {
			text: "",
			offset: start,
			nextOffset: start,
			totalBytes,
			truncated: fromTail && start > 0,
			hasMore: start < totalBytes,
			fromTail,
		};
	}
	await using handle = await open(filePath, "r");
	const buf = Buffer.alloc(toRead);
	const { bytesRead } = await handle.read(buf, 0, toRead, start);
	let sliceStart = 0;
	let sliceEnd = bytesRead;
	if (start > 0) {
		// Advance past leading UTF-8 continuation bytes so mid-character tail slices never emit U+FFFD.
		while (sliceStart < sliceEnd && sliceStart < 3 && (buf[sliceStart]! & 0xc0) === 0x80) {
			sliceStart++;
		}
	}
	if (start + bytesRead < totalBytes) {
		// Trim an incomplete trailing multi-byte UTF-8 sequence and align `nextOffset` before it.
		for (let back = 1; back <= 3 && sliceEnd - back >= sliceStart; back++) {
			const byte = buf[sliceEnd - back]!;
			if ((byte & 0xc0) === 0x80) continue;
			const expectedLen = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
			if (back < expectedLen) sliceEnd -= back;
			break;
		}
	}
	const nextOffset = start + sliceEnd;
	return {
		text: buf.subarray(sliceStart, sliceEnd).toString("utf8"),
		offset: start + sliceStart,
		nextOffset,
		totalBytes,
		truncated: (fromTail && start > 0) || nextOffset < totalBytes,
		hasMore: nextOffset < totalBytes,
		fromTail,
	};
}

async function resolveGitRepoRoot(startDir: string): Promise<string | undefined> {
	if (!existsSync(startDir)) return undefined;
	try {
		const { stdout } = await execFileAsync("git", ["--no-optional-locks", "rev-parse", "--git-common-dir"], {
			cwd: startDir,
			timeout: 4_000,
			encoding: "utf8",
		});
		const commonDir = stdout.trim();
		if (!commonDir) return undefined;
		const resolvedCommon = isAbsolute(commonDir) ? commonDir : resolve(startDir, commonDir);
		return dirname(resolvedCommon);
	} catch {
		return undefined;
	}
}

function attentionRank(summary: ConsoleTaskSummary): number {
	switch (summary.attention) {
		case "ask":
			return 0;
		case "paused":
			return 1;
		case "frozen":
			return 2;
		case "stalled":
			return 3;
		default:
			break;
	}
	switch (summary.state) {
		case "running":
			return 4;
		case "waiting":
			return 5;
		case "queued":
			return 6;
		default:
			return 7;
	}
}

export function createRuntimeConsoleReviewPort(deps: RuntimeConsoleReviewPortDeps): WebConsoleReviewPort {
	const assets = createReviewAssetsAdapter({
		paths: deps.paths,
		deskRuntime: deps.deskRuntime,
		transports: deps.transports,
		mcpManager: deps.mcpManager,
		emitEvent: deps.emitEvent,
	});

	const resolveDesk = (rawDesk: string): { desk: string; deskDir: string; cwd: string } => {
		const desk = normalizeDeskName(rawDesk);
		if (!isDeskName(desk)) throw notFound(`Desk ${rawDesk}`);
		const cwd = deps.deskRuntime.deskCwd(desk);
		if (!cwd) throw notFound(`Desk ${desk}`);
		return { desk, deskDir: getDeskDir(deps.paths.workspaceDir, desk), cwd };
	};

	const toRunSummary = (desk: string, deskDir: string, record: RunRecord): ConsoleRunSummary => {
		const runMgr = deps.runs.get(desk);
		const isRunning = record.status === "running";
		const stalled = isRunning ? runMgr.isExternalStalled(record.runId) : false;
		const cpuActive =
			isRunning && record.runtime === "external" ? runMgr.isExternalCpuActive(record.runId) : undefined;
		const durationMs =
			record.durationMs ??
			(record.finishedAt ? record.finishedAt - record.startedAt : Date.now() - record.startedAt);
		const outputFile = join(record.artifactDir, "output.md");
		const outputRawUrl = existsSync(outputFile) ? rawDeskUrlForPath(desk, deskDir, outputFile) : undefined;
		return {
			runId: record.runId,
			channelId: record.channelId,
			runtime: record.runtime,
			...(record.harness ? { harness: record.harness } : {}),
			agent: record.agent,
			label: record.label,
			source: record.source,
			...(record.model ? { model: record.model } : {}),
			purpose: record.purpose,
			...(record.taskId ? { taskId: record.taskId } : {}),
			...(record.item ? { item: record.item } : {}),
			status: record.status,
			startedAt: record.startedAt,
			...(record.finishedAt !== undefined ? { finishedAt: record.finishedAt } : {}),
			durationMs: Math.max(0, durationMs),
			...(record.durationEstimated ? { durationEstimated: true } : {}),
			stalled,
			...(cpuActive !== undefined ? { cpuActive } : {}),
			canSteer: isRunning && record.runtime === "internal",
			...(record.turns !== undefined ? { turns: record.turns } : {}),
			...(record.toolCalls !== undefined ? { toolCalls: record.toolCalls } : {}),
			...(record.costKnown ? { usd: roundUsd(record.usage.cost.total) } : {}),
			costKnown: record.costKnown,
			usageKnown: record.usageKnown,
			...(record.failureKind ? { failureKind: record.failureKind } : {}),
			...(record.failureReason ? { failureReason: record.failureReason } : {}),
			...(record.failurePreExecution ? { failurePreExecution: true } : {}),
			...(record.verificationVerdict ? { verificationVerdict: record.verificationVerdict } : {}),
			...(record.verdictMissing ? { verdictMissing: true } : {}),
			...(record.executionSummary ? { executionSummary: record.executionSummary } : {}),
			...(record.latestProgressNote ? { latestProgressNote: record.latestProgressNote } : {}),
			...(record.worktree ? { worktree: record.worktree } : {}),
			...(record.resumedFrom ? { resumedFrom: record.resumedFrom } : {}),
			...(outputRawUrl ? { outputRawUrl } : {}),
		};
	};

	const buildTaskSummary = (
		_desk: string,
		entry: TaskLedgerEntry,
		archived: boolean,
		live?: TaskLiveSnapshot,
		latestStall?: { ref: string; silentMinutes: number; ts: string },
	): ConsoleTaskSummary => {
		const fields = entry.fields;
		const mode = effectiveTaskMode(fields);
		const frozen = !archived
			? (live?.frozen ?? (!fields.channel || !deps.transports.isReachable(fields.channel)))
			: false;
		const pending = live?.pending ?? [];
		const hasLiveStall = pending.some((p) => p.stalled);

		let attention: ConsoleTaskAttention | null = null;
		if (!archived) {
			if (fields.state === "waiting" && fields.waiting?.kind === "user") attention = "ask";
			else if (fields.state === "paused") attention = "paused";
			else if (frozen) attention = "frozen";
			else if (hasLiveStall) attention = "stalled";
		}

		const opt = fields.optimization;
		const blocked = entry.items?.items.filter((i) => i.status === "blocked").length ?? 0;

		return {
			id: entry.id,
			title: entry.title,
			mode,
			archived,
			readable: entry.readable,
			state: archived ? (fields.outcome ?? "completed") : fields.state,
			...(fields.waiting ? { waiting: fields.waiting } : {}),
			...(fields.paused ? { paused: fields.paused } : {}),
			...(fields.outcome ? { outcome: fields.outcome } : {}),
			...(fields.closedAt ? { closedAt: fields.closedAt } : {}),
			frozen,
			closing: Boolean(live?.closing),
			...(fields.channel
				? {
						channel: fields.channel,
						channelLabel: stripCodeTicks(deps.transports.describeChannel(fields.channel)),
					}
				: {}),
			...(fields.origin ? { origin: fields.origin } : {}),
			usage: (() => {
				const rawUsage = fields.usage ?? createUsage();
				return { ...rawUsage, usd: roundUsd(rawUsage.usd) };
			})(),
			budget: effectiveBudget(fields),
			...(live?.step ? { step: live.step } : {}),
			pending,
			...(entry.items
				? {
						items: {
							total: entry.items.total,
							done: entry.items.done,
							blocked,
							...(entry.items.current
								? {
										current: {
											id: entry.items.current.id,
											status: entry.items.current.status,
											text: entry.items.current.text,
										},
									}
								: {}),
						},
					}
				: {}),
			...(latestStall ? { latestStall } : {}),
			...(opt
				? {
						optimize: {
							direction: opt.direction,
							...(opt.baselineScore !== undefined ? { baselineScore: opt.baselineScore } : {}),
							...(opt.incumbent
								? {
										incumbentScore: opt.incumbent.score,
										incumbentRound: opt.incumbent.round,
										incumbentSha: opt.incumbent.sha,
									}
								: {}),
							...(opt.targetScore !== undefined ? { targetScore: opt.targetScore } : {}),
							...(opt.targetReached !== undefined ? { targetReached: opt.targetReached } : {}),
							trials: opt.trials,
							plateau: opt.plateau,
							maxPlateau: opt.maxPlateau,
							pivots: opt.pivots,
							maxPivots: opt.maxPivots,
							...(opt.pivotPending ? { pivotPending: true } : {}),
						},
					}
				: {}),
			attention,
		};
	};

	const deriveRepoRootFromWorktreePath = (worktreePath: string | undefined, fallbackCwd: string): string => {
		if (!worktreePath) return fallbackCwd;
		const match = /^(.+?)[\\/]\.git[\\/]pipiclaw-worktrees(?:[\\/]|$)/.exec(worktreePath);
		if (match?.[1] && existsSync(match[1])) return match[1];
		return fallbackCwd;
	};

	const discoverTaskWorktrees = (
		desk: string,
		cwd: string,
		fields: ConsoleTaskDetail["fields"],
		boundRuns: readonly ConsoleRunSummary[],
		records: readonly TaskLogRecord[],
	): ConsoleTaskWorktreeRef[] => {
		const worktrees: ConsoleTaskWorktreeRef[] = [];
		const seen = new Set<string>();

		if (fields.mode === "optimize" && fields.optimization) {
			const opt = fields.optimization;
			seen.add("optimize");
			worktrees.push({
				source: "optimize",
				label: `Optimize (${opt.branch})`,
				repoRoot:
					opt.repoRoot && opt.repoRoot !== cwd
						? opt.repoRoot
						: deriveRepoRootFromWorktreePath(opt.worktreePath, opt.repoRoot ?? cwd),
				worktreePath: opt.worktreePath,
				branch: opt.branch,
				baseHead: opt.baseHead,
				headSha: opt.incumbent?.sha ?? opt.baseHead,
				exists: existsSync(opt.worktreePath),
			});
		}

		const dispatchMeta = new Map<string, { agent?: string; item?: string; purpose?: "work" | "verify" }>();
		for (const rec of records) {
			if (rec.kind === "dispatch") {
				dispatchMeta.set(rec.ref, { agent: rec.agent, item: rec.item, purpose: rec.purpose });
			}
		}

		for (const run of boundRuns) {
			if (!run.worktree) continue;
			const source = `run:${run.runId}`;
			if (seen.has(source)) continue;
			seen.add(source);
			worktrees.push({
				source,
				label: `${run.agent} (${run.runId})`,
				runId: run.runId,
				agent: run.agent,
				...(run.item ? { item: run.item } : {}),
				purpose: run.purpose,
				repoRoot: deriveRepoRootFromWorktreePath(run.worktree.path, cwd),
				worktreePath: run.worktree.path,
				branch: run.worktree.branch,
				baseHead: run.worktree.baseHead,
				headSha: run.worktree.headSha,
				changedFileCount: run.worktree.changedFiles.length,
				dirty: run.worktree.dirty,
				cleaned: run.worktree.cleaned,
				exists: existsSync(run.worktree.path),
			});
		}

		for (const rec of records) {
			if (rec.kind !== "settle" || !rec.worktree) continue;
			const source = `run:${rec.ref}`;
			if (seen.has(source)) continue;
			seen.add(source);
			const meta = dispatchMeta.get(rec.ref);
			worktrees.push({
				source,
				label: `${meta?.agent ?? "run"} (${rec.ref})`,
				runId: rec.ref,
				...(meta?.agent ? { agent: meta.agent } : {}),
				...((rec.item ?? meta?.item) ? { item: rec.item ?? meta?.item } : {}),
				...(meta?.purpose ? { purpose: meta.purpose } : {}),
				repoRoot: deriveRepoRootFromWorktreePath(rec.worktree.path, cwd),
				worktreePath: rec.worktree.path,
				branch: rec.worktree.branch,
				...(rec.worktree.baseHead ? { baseHead: rec.worktree.baseHead } : {}),
				headSha: rec.worktree.headSha,
				changedFileCount: rec.worktree.changedFiles.length,
				dirty: rec.worktree.dirty,
				cleaned: rec.worktree.cleaned,
				exists: existsSync(rec.worktree.path),
			});
		}

		void desk;
		return worktrees;
	};

	return {
		async listTasks(rawDesk, query): Promise<ConsoleTaskListResult> {
			const { desk, deskDir } = resolveDesk(rawDesk);
			const wantActive = query.status !== "archived";
			const wantArchived = query.status !== "active";
			const modeFilter = query.mode;
			const limit = Math.max(1, Math.min(100, query.limit ?? 30));
			const offset = Math.max(0, query.offset ?? 0);

			let active: ConsoleTaskSummary[] = [];
			if (wantActive) {
				const [entries, snapshots] = await Promise.all([
					readActiveTasks(tasksDir(deskDir)),
					deps.taskLane.snapshot(desk),
				]);
				const snapById = new Map(snapshots.map((s) => [s.id, s]));
				const filtered = entries.filter(
					(entry) => !entry.fields.outcome && (!modeFilter || effectiveTaskMode(entry.fields) === modeFilter),
				);
				active = await Promise.all(
					filtered.map(async (entry) => {
						const live = snapById.get(entry.id);
						let latestStall: { ref: string; silentMinutes: number; ts: string } | undefined;
						if (live?.pending.some((p) => p.stalled)) {
							const stalls = await readTaskLog(deskDir, entry.id, { kinds: ["stall"], limit: 1 }).catch(
								() => [],
							);
							const last = stalls[0];
							if (last?.kind === "stall") {
								latestStall = { ref: last.ref, silentMinutes: last.silentMinutes, ts: last.ts };
							}
						}
						return buildTaskSummary(desk, entry, false, live, latestStall);
					}),
				);
				active.sort((a, b) => {
					const diff = attentionRank(a) - attentionRank(b);
					if (diff !== 0) return diff;
					if (a.usage.startedAt !== b.usage.startedAt) {
						return a.usage.startedAt < b.usage.startedAt ? -1 : 1;
					}
					return a.id.localeCompare(b.id);
				});
			}

			let archived: ConsoleTaskSummary[] = [];
			let archivedTotal = 0;
			let archivedHasMore = false;
			if (wantArchived) {
				const entries = (await readActiveTasks(join(tasksDir(deskDir), "archive"))).filter(
					(entry) => !modeFilter || effectiveTaskMode(entry.fields) === modeFilter,
				);
				entries.sort((a, b) => {
					const aTime = a.fields.closedAt ?? a.fields.usage?.startedAt ?? "";
					const bTime = b.fields.closedAt ?? b.fields.usage?.startedAt ?? "";
					if (aTime !== bTime) return aTime > bTime ? -1 : 1;
					return a.id.localeCompare(b.id);
				});
				archivedTotal = entries.length;
				archivedHasMore = offset + limit < archivedTotal;
				archived = entries.slice(offset, offset + limit).map((entry) => buildTaskSummary(desk, entry, true));
			}

			return { desk, active, archived, archivedTotal, archivedHasMore };
		},

		async getTaskDetail(rawDesk, id): Promise<ConsoleTaskDetail | undefined> {
			const { desk, deskDir, cwd } = resolveDesk(rawDesk);
			const doc = await readStoredTask(deskDir, id, true);
			if (!doc) return undefined;
			const archived = Boolean(doc.fields.outcome) || doc.path.includes(`${join("tasks", "archive")}`);
			const [liveSnaps, logRecords, allJobs] = await Promise.all([
				archived ? Promise.resolve([]) : deps.taskLane.snapshot(desk, id),
				readTaskLog(deskDir, id).catch(() => []),
				deps.jobs
					.get(desk)
					.list()
					.catch(() => []),
			]);
			const live = liveSnaps[0];
			const latestStallRecord = [...logRecords].reverse().find((r) => r.kind === "stall");
			const latestStall =
				latestStallRecord?.kind === "stall"
					? {
							ref: latestStallRecord.ref,
							silentMinutes: latestStallRecord.silentMinutes,
							ts: latestStallRecord.ts,
						}
					: undefined;

			const parsedItems = parseTaskItems(doc.body);
			const entry: TaskLedgerEntry = {
				id: doc.id,
				title: extractTaskTitle(doc.body, doc.id),
				fields: doc.fields,
				readable: true,
				items: parsedItems,
			};
			const summary = buildTaskSummary(desk, entry, archived, live, latestStall);
			const boundRuns = deps.runs
				.get(desk)
				.list()
				.filter((r) => r.taskId === id)
				.map((r) => toRunSummary(desk, deskDir, r));
			const boundJobs = allJobs.filter((j) => j.taskId === id);
			const worktrees = discoverTaskWorktrees(desk, cwd, doc.fields, boundRuns, logRecords);
			const optimizeLedger =
				effectiveTaskMode(doc.fields) === "optimize"
					? await readOptimizeLedger(deskDir, id, true).catch(() => [])
					: undefined;

			const dispatchAgent = new Map<string, { agent?: string; item?: string }>();
			for (const rec of logRecords) {
				if (rec.kind === "dispatch") dispatchAgent.set(rec.ref, { agent: rec.agent, item: rec.item });
			}
			const verdicts: ConsoleTaskVerdictRef[] = [];
			for (const rec of logRecords) {
				if (rec.kind !== "settle") continue;
				if (rec.verdict === undefined && !rec.verdictMissing) continue;
				const meta = dispatchAgent.get(rec.ref);
				const item = rec.item ?? meta?.item;
				verdicts.push({
					ref: rec.ref,
					...(meta?.agent ? { agent: meta.agent } : {}),
					...(item ? { item } : {}),
					...(rec.verdict ? { verdict: rec.verdict } : {}),
					...(rec.verdictMissing ? { verdictMissing: true } : {}),
					status: rec.status,
					ts: rec.ts,
				});
			}

			const contractRawUrl = `/v1/console/desks/${encodeURIComponent(desk)}/raw/desk/tasks/${archived ? "archive/" : ""}${encodeURIComponent(doc.id)}.md`;
			return {
				desk,
				summary,
				fields: doc.fields,
				body: doc.body,
				items: parsedItems?.items ?? [],
				contractRawUrl,
				boundRuns,
				boundJobs,
				worktrees,
				...(optimizeLedger ? { optimizeLedger } : {}),
				verdicts,
			};
		},

		async getTaskLog(rawDesk, id, query): Promise<ConsoleTaskLogPage | undefined> {
			const { desk, deskDir } = resolveDesk(rawDesk);
			const doc = await readStoredTask(deskDir, id, true);
			if (!doc) return undefined;
			const archived = Boolean(doc.fields.outcome) || doc.path.includes(`${join("tasks", "archive")}`);
			const allRecords = await readTaskLog(deskDir, id, query.kinds ? { kinds: query.kinds } : {});
			const indexed = allRecords.map((record, index) => ({ index, record }));
			const total = indexed.length;
			const limit = Math.max(1, Math.min(500, query.limit ?? 100));
			const end = query.beforeSeq !== undefined ? Math.min(total, Math.max(0, query.beforeSeq)) : total;
			const start = Math.max(0, end - limit);
			const entries = indexed.slice(start, end);
			return {
				desk,
				taskId: id,
				archived,
				total,
				hasMore: start > 0,
				...(start > 0 ? { nextBeforeSeq: start } : {}),
				entries,
			};
		},

		async getTaskDiff(rawDesk, id, query) {
			const { desk, deskDir, cwd } = resolveDesk(rawDesk);
			// INV-3: read immutable snapshot first, never hold `withTaskMutation` across Git commands.
			const doc = await readStoredTask(deskDir, id, true);
			if (!doc) return undefined;

			const securityConfig = loadSecurityConfigWithDiagnostics(deps.paths.appHomeDir).config;
			const deskPaths = {
				deskDir,
				cwd,
				workspaceDir: deps.paths.workspaceDir,
				appHomeDir: deps.paths.appHomeDir,
			};

			const logRecords = await readTaskLog(deskDir, id).catch(() => []);
			const boundRuns = deps.runs
				.get(desk)
				.list()
				.filter((r) => r.taskId === id)
				.map((r) => toRunSummary(desk, deskDir, r));
			const worktrees = discoverTaskWorktrees(desk, cwd, doc.fields, boundRuns, logRecords);
			if (worktrees.length === 0) return undefined;

			const targetSource = query.source ?? (doc.fields.mode === "optimize" ? "optimize" : worktrees[0]!.source);
			const ref = worktrees.find((w) => w.source === targetSource);
			if (!ref) return undefined;

			if (query.rev) {
				const allowedRevs = new Set<string>();
				if (ref.source === "optimize") {
					const ledger = await readOptimizeLedger(deskDir, id, true).catch(() => []);
					if (doc.fields.optimization?.baseHead) allowedRevs.add(doc.fields.optimization.baseHead.toLowerCase());
					if (doc.fields.optimization?.incumbent?.sha) {
						allowedRevs.add(doc.fields.optimization.incumbent.sha.toLowerCase());
					}
					for (const entry of ledger) {
						if (entry.kind === "baseline") allowedRevs.add(entry.baseHead.toLowerCase());
						else if (entry.sha) allowedRevs.add(entry.sha.toLowerCase());
					}
				} else {
					if (ref.baseHead) allowedRevs.add(ref.baseHead.toLowerCase());
					if (ref.headSha) allowedRevs.add(ref.headSha.toLowerCase());
				}
				const targetRevLower = query.rev.toLowerCase();
				const matched = [...allowedRevs].some((sha) => sha === targetRevLower || sha.startsWith(targetRevLower));
				if (!matched) {
					throw badRequest(
						"invalid_rev",
						ref.source === "optimize"
							? `Commit "${query.rev}" does not belong to task "${id}"'s experiments ledger.`
							: `Commit "${query.rev}" is not allowed for diff source "${ref.source}".`,
					);
				}
			}

			const repoRoot =
				(ref.repoRoot && existsSync(ref.repoRoot) ? ref.repoRoot : undefined) ??
				(await resolveGitRepoRoot(ref.worktreePath)) ??
				(await resolveGitRepoRoot(cwd)) ??
				cwd;
			const baseHead = ref.baseHead ?? ref.headSha;
			if (!baseHead) return undefined;

			return computeWorktreeDiff({
				source: ref.source,
				repoRoot,
				worktreePath: ref.worktreePath,
				branch: ref.branch,
				baseHead,
				headSha: ref.headSha,
				rev: query.rev,
				file: query.file,
				context: query.context,
				securityConfig,
				deskPaths,
			});
		},

		async messageTask(rawDesk, id, input) {
			const { desk } = resolveDesk(rawDesk);
			const outcome = await deps.taskLane.message(desk, id, input);
			if (outcome.kind !== "not_found" && outcome.kind !== "closing") {
				deps.emitEvent?.({ type: "task.updated", desk, taskId: id, reason: `message:${outcome.kind}` });
			}
			return outcome;
		},

		async pauseTask(rawDesk, id, reason) {
			const { desk } = resolveDesk(rawDesk);
			const outcome = await deps.taskLane.pause(desk, id, { by: "user", reason });
			if (outcome.kind === "ok") {
				deps.emitEvent?.({ type: "task.updated", desk, taskId: id, paused: true, reason: "paused" });
			}
			return outcome;
		},

		async resumeTask(rawDesk, id, grants) {
			const { desk } = resolveDesk(rawDesk);
			const outcome = await deps.taskLane.resume(desk, id, grants);
			if (outcome.kind === "ok") {
				deps.emitEvent?.({ type: "task.updated", desk, taskId: id, paused: false, reason: "resumed" });
			}
			return outcome;
		},

		async adoptTask(rawDesk, id, channelId) {
			const { desk } = resolveDesk(rawDesk);
			const outcome = await deps.taskLane.adopt(desk, id, channelId);
			if (outcome.kind === "ok") {
				deps.emitEvent?.({ type: "task.updated", desk, taskId: id, reason: "adopted" });
			}
			return outcome;
		},

		async cancelTask(rawDesk, id, note, channelId) {
			const { desk } = resolveDesk(rawDesk);
			const outcome = await deps.taskLane.cancel(desk, id, { by: "user", note, channel: channelId });
			if (outcome.kind === "cancelled") {
				deps.emitEvent?.({ type: "task.updated", desk, taskId: id, archived: true, reason: "cancelled" });
			}
			return outcome;
		},

		async listRuns(rawDesk, query) {
			const { desk, deskDir } = resolveDesk(rawDesk);
			let records = deps.runs.get(desk).list();
			if (query.status) records = records.filter((r) => r.status === query.status);
			if (query.taskId) records = records.filter((r) => r.taskId === query.taskId);
			records = records.slice().sort((a, b) => {
				if (a.status === "running" && b.status !== "running") return -1;
				if (b.status === "running" && a.status !== "running") return 1;
				return b.startedAt - a.startedAt;
			});
			const limit = query.limit ? Math.max(1, Math.min(200, query.limit)) : 100;
			return records.slice(0, limit).map((r) => toRunSummary(desk, deskDir, r));
		},

		async getRunDetail(rawDesk, runId): Promise<ConsoleRunDetail | undefined> {
			const { desk, deskDir } = resolveDesk(rawDesk);
			const record = deps.runs.get(desk).get(runId);
			if (!record) return undefined;
			const artifacts: ConsoleRunArtifact[] = [];
			if (existsSync(record.artifactDir)) {
				const entries = await readdir(record.artifactDir, { withFileTypes: true }).catch(() => []);
				for (const entry of entries) {
					if (!entry.isFile()) continue;
					const fullPath = join(record.artifactDir, entry.name);
					const info = await stat(fullPath, { throwIfNoEntry: false });
					if (!info) continue;
					const rawUrl = rawDeskUrlForPath(desk, deskDir, fullPath);
					artifacts.push({ name: entry.name, bytes: info.size, ...(rawUrl ? { rawUrl } : {}) });
				}
				artifacts.sort((a, b) => a.name.localeCompare(b.name));
			}
			return {
				desk,
				run: toRunSummary(desk, deskDir, record),
				tools: record.tools,
				workingDirectory: record.workingDirectory,
				artifactDir: record.artifactDir,
				...(record.workspaceSummary ? { workspaceSummary: record.workspaceSummary } : {}),
				...(record.invocationWarnings ? { invocationWarnings: record.invocationWarnings } : {}),
				...(record.cliVersion ? { cliVersion: record.cliVersion } : {}),
				...(record.parserVersion !== undefined ? { parserVersion: record.parserVersion } : {}),
				...(record.sessionId ? { sessionId: record.sessionId } : {}),
				...(record.resumable !== undefined ? { resumable: record.resumable } : {}),
				...(record.mutates ? { mutates: record.mutates } : {}),
				artifacts,
			};
		},

		async readRunOutput(rawDesk, runId, query): Promise<ConsoleOutputSlice | undefined> {
			const { desk, deskDir } = resolveDesk(rawDesk);
			const record = deps.runs.get(desk).get(runId);
			if (!record) return undefined;
			const fileName = query.stream === "stderr" ? "stderr.log" : "output.md";
			const filePath = join(record.artifactDir, fileName);
			const slice = await readByteSlice(filePath, query);
			const rawUrl = existsSync(filePath) ? rawDeskUrlForPath(desk, deskDir, filePath) : undefined;
			return {
				id: runId,
				stream: query.stream,
				filePath,
				...(rawUrl ? { rawUrl } : {}),
				...slice,
			};
		},

		async steerRun(rawDesk, runId, text) {
			const { desk } = resolveDesk(rawDesk);
			const runMgr = deps.runs.get(desk);
			const record = runMgr.get(runId);
			if (!record) return { kind: "not_found" };
			if (record.status !== "running") {
				return {
					kind: "not_supported",
					reason: `Run "${runId}" is ${record.status}; use chat to start a follow-up instead.`,
				};
			}
			if (record.runtime !== "internal") {
				return {
					kind: "not_supported",
					reason: `External run "${runId}" does not support live steer; cancel it or follow up from chat after completion.`,
				};
			}
			const decision = runMgr.trySubmitInternalSteer(runId, text);
			if (decision.kind !== "queued") {
				return {
					kind: "not_supported",
					reason: `Run "${runId}" could not accept steer (${decision.kind}).`,
				};
			}
			deps.emitEvent?.({ type: "run.updated", desk, runId, status: "running", reason: "steered" });
			return { kind: "accepted", runId };
		},

		async cancelRun(rawDesk, runId) {
			const { desk } = resolveDesk(rawDesk);
			const runMgr = deps.runs.get(desk);
			const existing = runMgr.get(runId);
			if (!existing) return { kind: "not_found" };
			await runMgr.cancel(runId);
			const updated = runMgr.get(runId);
			const status = updated?.status ?? "cancelled";
			deps.emitEvent?.({ type: "run.updated", desk, runId, status, reason: "cancelled" });
			return { kind: "ok", status };
		},

		async listJobs(rawDesk, query) {
			const { desk } = resolveDesk(rawDesk);
			let list = await deps.jobs.get(desk).list();
			if (query.status) list = list.filter((j) => j.status === query.status);
			if (query.taskId) list = list.filter((j) => j.taskId === query.taskId);
			return list.slice().sort((a, b) => {
				if (a.status === "running" && b.status !== "running") return -1;
				if (b.status === "running" && a.status !== "running") return 1;
				return b.startedAt - a.startedAt;
			});
		},

		async readJobOutput(rawDesk, jobId, query): Promise<ConsoleOutputSlice | undefined> {
			const { desk, deskDir } = resolveDesk(rawDesk);
			// INV-1: `DeskJobManager.readOutput` never calls `prepareOutputPickup`, never advances
			// `modelCursor`, and never withdraws or consumes completion wakes.
			const info = await deps.jobs.get(desk).readOutput(jobId);
			if (!info) return undefined;
			const slice = await readByteSlice(info.spillFile, query);
			const rawUrl = existsSync(info.spillFile) ? rawDeskUrlForPath(desk, deskDir, info.spillFile) : undefined;
			return {
				id: jobId,
				stream: "job",
				filePath: info.spillFile,
				...(rawUrl ? { rawUrl } : {}),
				...slice,
			};
		},

		async cancelJob(rawDesk, jobId) {
			const { desk } = resolveDesk(rawDesk);
			const results = await deps.jobs.get(desk).cancel([jobId]);
			const first = results[0];
			if (!first || first.status === "not_found") return { kind: "not_found" };
			deps.emitEvent?.({ type: "job.updated", desk, jobId, status: first.status, reason: "cancelled" });
			return { kind: "ok", status: first.status };
		},

		...assets,
	};
}
