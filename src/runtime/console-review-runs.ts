/**
 * Web Console runs & jobs read/control projections extracted from `console-review-port.ts`.
 */
import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { JobRuntime } from "../jobs/runtime.js";
import { readUtf8ByteSlice } from "../shared/utf8-slice.js";
import { formatFailureGuidanceZh } from "../subagents/external/failure-classify.js";
import { readLastOutputAt, readRecentProgressLabels } from "../subagents/external/progress-tail.js";
import { extractPromptFromInternalSession } from "../subagents/internal/session.js";
import type { RunRecord } from "../subagents/run-record.js";
import type { SubAgentRuntime } from "../subagents/run-registry.js";
import type { ConsoleGlobalEvent } from "../webapi/console/port.js";
import type {
	ConsoleOutputSlice,
	ConsoleRunArtifact,
	ConsoleRunDetail,
	ConsoleRunSummary,
	ConsoleRunTextPreview,
	ConsoleRunUsage,
	WebConsoleReviewPort,
} from "../webapi/console/review-port.js";

const MAX_SLICE_BYTES = 256 * 1024;
const DETAIL_HEAD_PREVIEW_BYTES = 64 * 1024;
const DETAIL_STDERR_PREVIEW_BYTES = 32 * 1024;
const DETAIL_RECENT_ACTIVITY_LIMIT = 12;
const SENSITIVE_ARG_FLAG = /^--?(?:[a-z0-9_-]*(?:api[_-]?key|token|secret|password|auth|credential)[a-z0-9_-]*)$/i;

function roundUsd(value: number): number {
	return Math.round(value * 1_000_000) / 1_000_000;
}

function redactSensitiveArgv(argv: readonly string[]): string[] {
	const out: string[] = [];
	let redactNext = false;
	for (const token of argv) {
		if (redactNext) {
			out.push("***");
			redactNext = false;
			continue;
		}
		const eqIdx = token.indexOf("=");
		if (eqIdx > 0) {
			const flag = token.slice(0, eqIdx);
			if (SENSITIVE_ARG_FLAG.test(flag)) {
				out.push(`${flag}=***`);
				continue;
			}
		}
		if (SENSITIVE_ARG_FLAG.test(token)) {
			out.push(token);
			redactNext = true;
			continue;
		}
		out.push(token);
	}
	return out;
}

function buildUsageProjection(record: RunRecord): ConsoleRunUsage | undefined {
	const { input, output, cacheRead, cacheWrite, total } = record.usage;
	if (!record.usageKnown && input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0 && total === 0) {
		return undefined;
	}
	return { input, output, cacheRead, cacheWrite, total };
}

function sliceUtf8TextHead(text: string, maxBytes: number): { text: string; truncated: boolean; totalBytes: number } {
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) {
		return { text, truncated: false, totalBytes: buf.length };
	}
	let end = maxBytes;
	for (let back = 1; back <= 3 && end - back >= 0; back++) {
		const byte = buf[end - back]!;
		if ((byte & 0xc0) === 0x80) continue;
		const expectedLen = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
		if (back < expectedLen) end -= back;
		break;
	}
	return { text: buf.subarray(0, end).toString("utf8"), truncated: true, totalBytes: buf.length };
}

export function createConsoleReviewRunsAndJobs(deps: {
	runs: SubAgentRuntime;
	jobs: JobRuntime;
	resolveDesk: (rawDesk: string) => { desk: string; deskDir: string; cwd: string };
	rawDeskUrlForPath: (desk: string, deskDir: string, absoluteFilePath: string) => string | undefined;
	emitEvent?: (event: ConsoleGlobalEvent) => void;
}) {
	const readByteSlice = (filePath: string, query: { offset?: number; maxBytes?: number }) =>
		readUtf8ByteSlice(filePath, {
			offset: query.offset,
			maxBytes: Math.min(MAX_SLICE_BYTES, query.maxBytes ?? MAX_SLICE_BYTES),
		});

	const readTextPreview = async (
		desk: string,
		deskDir: string,
		filePath: string,
		options: { maxBytes: number; fromTail?: boolean },
	): Promise<ConsoleRunTextPreview | undefined> => {
		if (!existsSync(filePath)) return undefined;
		const slice = await readUtf8ByteSlice(filePath, {
			...(options.fromTail ? {} : { offset: 0 }),
			maxBytes: options.maxBytes,
		});
		if (slice.totalBytes === 0 && slice.text.length === 0) return undefined;
		const rawUrl = deps.rawDeskUrlForPath(desk, deskDir, filePath);
		return {
			text: slice.text,
			truncated: slice.truncated,
			totalBytes: slice.totalBytes,
			...(slice.fromTail ? { fromTail: true } : {}),
			...(rawUrl ? { rawUrl } : {}),
		};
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
		const outputRawUrl = existsSync(outputFile) ? deps.rawDeskUrlForPath(desk, deskDir, outputFile) : undefined;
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
			...(record.usageKnown && record.usage.total > 0 ? { totalTokens: record.usage.total } : {}),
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

	const methods: Pick<
		WebConsoleReviewPort,
		| "listRuns"
		| "getRunDetail"
		| "readRunOutput"
		| "steerRun"
		| "cancelRun"
		| "listJobs"
		| "readJobOutput"
		| "cancelJob"
	> = {
		async listRuns(rawDesk, query) {
			const { desk, deskDir } = deps.resolveDesk(rawDesk);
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
			const { desk, deskDir } = deps.resolveDesk(rawDesk);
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
					const rawUrl = deps.rawDeskUrlForPath(desk, deskDir, fullPath);
					artifacts.push({ name: entry.name, bytes: info.size, ...(rawUrl ? { rawUrl } : {}) });
				}
				artifacts.sort((a, b) => a.name.localeCompare(b.name));
			}

			const [promptFilePreview, systemPrompt, output, stderr, lastOutputAt, recentActivity] = await Promise.all([
				readTextPreview(desk, deskDir, join(record.artifactDir, "prompt.txt"), {
					maxBytes: DETAIL_HEAD_PREVIEW_BYTES,
				}),
				readTextPreview(desk, deskDir, join(record.artifactDir, "system-prompt.txt"), {
					maxBytes: DETAIL_HEAD_PREVIEW_BYTES,
				}),
				readTextPreview(desk, deskDir, join(record.artifactDir, "output.md"), {
					maxBytes: DETAIL_HEAD_PREVIEW_BYTES,
				}),
				readTextPreview(desk, deskDir, join(record.artifactDir, "stderr.log"), {
					maxBytes: DETAIL_STDERR_PREVIEW_BYTES,
					fromTail: true,
				}),
				record.runtime === "external" && record.status === "running"
					? readLastOutputAt(record.artifactDir)
					: Promise.resolve(undefined),
				record.runtime === "external" && record.harness
					? readRecentProgressLabels(record.artifactDir, record.harness, DETAIL_RECENT_ACTIVITY_LIMIT)
					: Promise.resolve([]),
			]);

			let prompt = promptFilePreview;
			if (!prompt && record.runtime === "internal") {
				const extracted = extractPromptFromInternalSession(record.artifactDir, record.workingDirectory);
				if (extracted) {
					const sliced = sliceUtf8TextHead(extracted, DETAIL_HEAD_PREVIEW_BYTES);
					const sessionFile = join(record.artifactDir, "session.jsonl");
					const rawUrl = existsSync(sessionFile) ? deps.rawDeskUrlForPath(desk, deskDir, sessionFile) : undefined;
					prompt = {
						...sliced,
						...(rawUrl ? { rawUrl } : {}),
					};
				}
			}

			const usage = buildUsageProjection(record);
			const failureGuidance = record.failureKind
				? formatFailureGuidanceZh(record.failureKind, record.failurePreExecution)
				: undefined;

			return {
				desk,
				run: toRunSummary(desk, deskDir, record),
				tools: record.tools,
				workingDirectory: record.workingDirectory,
				artifactDir: record.artifactDir,
				...(usage ? { usage } : {}),
				...(record.argv ? { argv: redactSensitiveArgv(record.argv) } : {}),
				...(record.maxWallTimeSec !== undefined ? { maxWallTimeSec: record.maxWallTimeSec } : {}),
				...(lastOutputAt !== undefined ? { lastOutputAt } : {}),
				...(recentActivity.length > 0 ? { recentActivity } : {}),
				...(failureGuidance ? { failureGuidance } : {}),
				...(prompt ? { prompt } : {}),
				...(systemPrompt ? { systemPrompt } : {}),
				...(output ? { output } : {}),
				...(stderr ? { stderr } : {}),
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
			const { desk, deskDir } = deps.resolveDesk(rawDesk);
			const record = deps.runs.get(desk).get(runId);
			if (!record) return undefined;
			const fileName = query.stream === "stderr" ? "stderr.log" : "output.md";
			const filePath = join(record.artifactDir, fileName);
			const slice = await readByteSlice(filePath, query);
			const rawUrl = existsSync(filePath) ? deps.rawDeskUrlForPath(desk, deskDir, filePath) : undefined;
			return {
				id: runId,
				stream: query.stream,
				filePath,
				...(rawUrl ? { rawUrl } : {}),
				...slice,
			};
		},

		async steerRun(rawDesk, runId, text) {
			const { desk } = deps.resolveDesk(rawDesk);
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
			const { desk } = deps.resolveDesk(rawDesk);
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
			const { desk } = deps.resolveDesk(rawDesk);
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
			const { desk, deskDir } = deps.resolveDesk(rawDesk);
			const info = await deps.jobs.get(desk).readOutput(jobId);
			if (!info) return undefined;
			const slice = await readByteSlice(info.spillFile, query);
			const rawUrl = existsSync(info.spillFile) ? deps.rawDeskUrlForPath(desk, deskDir, info.spillFile) : undefined;
			return {
				id: jobId,
				stream: "job",
				filePath: info.spillFile,
				...(rawUrl ? { rawUrl } : {}),
				...slice,
			};
		},

		async cancelJob(rawDesk, jobId) {
			const { desk } = deps.resolveDesk(rawDesk);
			const results = await deps.jobs.get(desk).cancel([jobId]);
			const first = results[0];
			if (!first || first.status === "not_found") return { kind: "not_found" };
			deps.emitEvent?.({ type: "job.updated", desk, jobId, status: first.status, reason: "cancelled" });
			return { kind: "ok", status: first.status };
		},
	};

	return { toRunSummary, methods };
}
