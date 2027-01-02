/**
 * L12 implementation of `WebConsoleReviewPort`: projects live/archived tasks, managed worktree
 * Git diffs, subagent runs, strictly read-only background job output, and desk assets without
 * introducing new persistence files or bloating `jobs/manager.ts` / `subagents/runs.ts`.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { BootstrapPaths } from "../app/home.js";
import { getDeskDir, isDeskName, normalizeDeskName } from "../desk/paths.js";
import type { JobRuntime } from "../jobs/runtime.js";
import type { McpManagerPort } from "../mcp/types.js";
import { loadSecurityConfigWithDiagnostics } from "../security/config.js";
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
import { createConsoleReviewRunsAndJobs } from "./console-review-runs.js";
import type { DeskRuntime } from "./desk-runtime.js";
import type { TaskLane } from "./task-lane.js";
import type { TransportRegistry } from "./transports.js";

const execFileAsync = promisify(execFile);
const stripCodeTicks = (raw: string): string => raw.trim().replace(/^`+|`+$/g, "");
const roundUsd = (n: number): number => Math.round(n * 1_000_000) / 1_000_000;
const reviewPortTaskLanes = new WeakMap<WebConsoleReviewPort, TaskLane>();

export function getTaskLaneForReviewPort(review: WebConsoleReviewPort | undefined): TaskLane | undefined {
	return review ? reviewPortTaskLanes.get(review) : undefined;
}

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
		taskLane: deps.taskLane,
		emitEvent: deps.emitEvent,
	});

	const resolveDesk = (rawDesk: string): { desk: string; deskDir: string; cwd: string } => {
		const desk = normalizeDeskName(rawDesk);
		if (!isDeskName(desk)) throw notFound(`Desk ${rawDesk}`);
		const cwd = deps.deskRuntime.deskCwd(desk);
		if (!cwd) throw notFound(`Desk ${desk}`);
		return { desk, deskDir: getDeskDir(deps.paths.workspaceDir, desk), cwd };
	};

	const { toRunSummary, methods: runsAndJobs } = createConsoleReviewRunsAndJobs({
		runs: deps.runs,
		jobs: deps.jobs,
		resolveDesk,
		rawDeskUrlForPath,
		emitEvent: deps.emitEvent,
	});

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

	const port: WebConsoleReviewPort = {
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

		...runsAndJobs,
		...assets,
	};
	reviewPortTaskLanes.set(port, deps.taskLane);
	return port;
}
