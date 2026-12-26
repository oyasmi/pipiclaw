/**
 * `/v1/console/desks/:desk/runs*` and `/v1/console/desks/:desk/jobs*` routes.
 *
 * Guarantees INV-1: `GET /jobs/:jobId/output` is strictly read-only and never touches
 * `modelCursor` or withdraws completion wakes.
 */
import type { FastifyInstance } from "fastify";
import type { JobStatus } from "../../jobs/record.js";
import { isPlainObject } from "../../shared/type-guards.js";
import type { RunStatus } from "../../subagents/run-record.js";
import { badRequest, conflict, notFound } from "../errors.js";
import { sendError } from "../http.js";
import { type ConsoleRouteDeps, requireAllowedDesk, requireReviewPort } from "./routes-context.js";

const VALID_RUN_STATUSES = new Set<RunStatus>(["running", "completed", "failed", "cancelled", "lost"]);
const VALID_JOB_STATUSES = new Set<JobStatus>(["running", "completed", "failed", "cancelled", "lost"]);
const MAX_OUTPUT_BYTES = 65_536;
const MAX_STEER_CHARS = 8_000;
const SAFE_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

function parseIntParam(raw: string | undefined, min: number, max: number): number | undefined {
	if (raw === undefined || raw.trim() === "") return undefined;
	const n = Number(raw);
	if (!Number.isInteger(n) || n < min || n > max) return Number.NaN;
	return n;
}

export function registerConsoleRunsAndJobsRoutes(app: FastifyInstance, deps: ConsoleRouteDeps): void {
	app.get<{
		Params: { desk: string };
		Querystring: { status?: string; taskId?: string; limit?: string };
	}>("/v1/console/desks/:desk/runs", async (request, reply) => {
		const review = requireReviewPort(deps);
		const desk = requireAllowedDesk(request.principal, request.params.desk);

		let status: RunStatus | undefined;
		if (request.query.status?.trim()) {
			const candidate = request.query.status.trim().toLowerCase() as RunStatus;
			if (!VALID_RUN_STATUSES.has(candidate)) {
				return sendError(reply, badRequest("invalid_value", "Invalid run `status`.", "status"));
			}
			status = candidate;
		}
		const taskId = request.query.taskId?.trim() || undefined;
		if (taskId && !SAFE_ID_PATTERN.test(taskId)) {
			return sendError(reply, badRequest("invalid_task_id", "Invalid `taskId`.", "taskId"));
		}
		const limit = parseIntParam(request.query.limit, 1, 200);
		if (Number.isNaN(limit)) {
			return sendError(reply, badRequest("invalid_value", "`limit` must be an integer between 1 and 200.", "limit"));
		}

		const runs = await review.listRuns(desk, { status, taskId, limit });
		return { desk, runs };
	});

	app.get<{ Params: { desk: string; runId: string } }>(
		"/v1/console/desks/:desk/runs/:runId",
		async (request, reply) => {
			const review = requireReviewPort(deps);
			const desk = requireAllowedDesk(request.principal, request.params.desk);
			const { runId } = request.params;
			if (!SAFE_ID_PATTERN.test(runId)) {
				return sendError(reply, badRequest("invalid_value", "Invalid `runId`.", "runId"));
			}
			const detail = await review.getRunDetail(desk, runId);
			if (!detail) return sendError(reply, notFound(`Run ${runId}`));
			return detail;
		},
	);

	app.get<{
		Params: { desk: string; runId: string };
		Querystring: { stream?: string; offset?: string; maxBytes?: string };
	}>("/v1/console/desks/:desk/runs/:runId/output", async (request, reply) => {
		const review = requireReviewPort(deps);
		const desk = requireAllowedDesk(request.principal, request.params.desk);
		const { runId } = request.params;
		if (!SAFE_ID_PATTERN.test(runId)) {
			return sendError(reply, badRequest("invalid_value", "Invalid `runId`.", "runId"));
		}

		const rawStream = (request.query.stream ?? "output").trim().toLowerCase();
		if (rawStream !== "output" && rawStream !== "stderr") {
			return sendError(reply, badRequest("invalid_value", '`stream` must be "output" or "stderr".', "stream"));
		}
		const offset = parseIntParam(request.query.offset, 0, Number.MAX_SAFE_INTEGER);
		if (Number.isNaN(offset)) {
			return sendError(reply, badRequest("invalid_value", "`offset` must be a non-negative integer.", "offset"));
		}
		const maxBytes = parseIntParam(request.query.maxBytes, 1, MAX_OUTPUT_BYTES);
		if (Number.isNaN(maxBytes)) {
			return sendError(
				reply,
				badRequest(
					"invalid_value",
					`\`maxBytes\` must be an integer between 1 and ${MAX_OUTPUT_BYTES}.`,
					"maxBytes",
				),
			);
		}

		const slice = await review.readRunOutput(desk, runId, {
			stream: rawStream,
			offset,
			maxBytes: maxBytes ?? MAX_OUTPUT_BYTES,
		});
		if (!slice) return sendError(reply, notFound(`Run ${runId}`));
		return slice;
	});

	app.post<{ Params: { desk: string; runId: string } }>(
		"/v1/console/desks/:desk/runs/:runId/steer",
		async (request, reply) => {
			const review = requireReviewPort(deps);
			const desk = requireAllowedDesk(request.principal, request.params.desk);
			const { runId } = request.params;
			if (!SAFE_ID_PATTERN.test(runId)) {
				return sendError(reply, badRequest("invalid_value", "Invalid `runId`.", "runId"));
			}
			const body = isPlainObject(request.body) ? request.body : undefined;
			const text = typeof body?.text === "string" ? body.text.trim() : "";
			if (!text) {
				return sendError(reply, badRequest("missing_required_parameter", "`text` is required.", "text"));
			}
			if (text.length > MAX_STEER_CHARS) {
				return sendError(
					reply,
					badRequest("invalid_value", `\`text\` must be at most ${MAX_STEER_CHARS} characters.`, "text"),
				);
			}

			const outcome = await review.steerRun(desk, runId, text);
			if (outcome.kind === "not_found") return sendError(reply, notFound(`Run ${runId}`));
			if (outcome.kind === "not_supported") {
				return sendError(reply, conflict("steer_not_supported", outcome.reason));
			}
			deps.eventsHub?.publish({ type: "run.updated", desk, runId, reason: "steered" });
			return { runId, accepted: true };
		},
	);

	app.post<{ Params: { desk: string; runId: string } }>(
		"/v1/console/desks/:desk/runs/:runId/cancel",
		async (request, reply) => {
			const review = requireReviewPort(deps);
			const desk = requireAllowedDesk(request.principal, request.params.desk);
			const { runId } = request.params;
			if (!SAFE_ID_PATTERN.test(runId)) {
				return sendError(reply, badRequest("invalid_value", "Invalid `runId`.", "runId"));
			}
			const outcome = await review.cancelRun(desk, runId);
			if (outcome.kind === "not_found") return sendError(reply, notFound(`Run ${runId}`));
			deps.eventsHub?.publish({ type: "run.updated", desk, runId, status: outcome.status, reason: "cancelled" });
			return { runId, status: outcome.status };
		},
	);

	app.get<{
		Params: { desk: string };
		Querystring: { status?: string; taskId?: string };
	}>("/v1/console/desks/:desk/jobs", async (request, reply) => {
		const review = requireReviewPort(deps);
		const desk = requireAllowedDesk(request.principal, request.params.desk);

		let status: JobStatus | undefined;
		if (request.query.status?.trim()) {
			const candidate = request.query.status.trim().toLowerCase() as JobStatus;
			if (!VALID_JOB_STATUSES.has(candidate)) {
				return sendError(reply, badRequest("invalid_value", "Invalid job `status`.", "status"));
			}
			status = candidate;
		}
		const taskId = request.query.taskId?.trim() || undefined;
		if (taskId && !SAFE_ID_PATTERN.test(taskId)) {
			return sendError(reply, badRequest("invalid_task_id", "Invalid `taskId`.", "taskId"));
		}

		const jobs = await review.listJobs(desk, { status, taskId });
		return { desk, jobs };
	});

	app.get<{
		Params: { desk: string; jobId: string };
		Querystring: { offset?: string; maxBytes?: string };
	}>("/v1/console/desks/:desk/jobs/:jobId/output", async (request, reply) => {
		const review = requireReviewPort(deps);
		const desk = requireAllowedDesk(request.principal, request.params.desk);
		const { jobId } = request.params;
		if (!SAFE_ID_PATTERN.test(jobId)) {
			return sendError(reply, badRequest("invalid_value", "Invalid `jobId`.", "jobId"));
		}
		const offset = parseIntParam(request.query.offset, 0, Number.MAX_SAFE_INTEGER);
		if (Number.isNaN(offset)) {
			return sendError(reply, badRequest("invalid_value", "`offset` must be a non-negative integer.", "offset"));
		}
		const maxBytes = parseIntParam(request.query.maxBytes, 1, MAX_OUTPUT_BYTES);
		if (Number.isNaN(maxBytes)) {
			return sendError(
				reply,
				badRequest(
					"invalid_value",
					`\`maxBytes\` must be an integer between 1 and ${MAX_OUTPUT_BYTES}.`,
					"maxBytes",
				),
			);
		}

		const slice = await review.readJobOutput(desk, jobId, {
			offset,
			maxBytes: maxBytes ?? MAX_OUTPUT_BYTES,
		});
		if (!slice) return sendError(reply, notFound(`Job ${jobId}`));
		return slice;
	});

	app.post<{ Params: { desk: string; jobId: string } }>(
		"/v1/console/desks/:desk/jobs/:jobId/cancel",
		async (request, reply) => {
			const review = requireReviewPort(deps);
			const desk = requireAllowedDesk(request.principal, request.params.desk);
			const { jobId } = request.params;
			if (!SAFE_ID_PATTERN.test(jobId)) {
				return sendError(reply, badRequest("invalid_value", "Invalid `jobId`.", "jobId"));
			}
			const outcome = await review.cancelJob(desk, jobId);
			if (outcome.kind === "not_found") return sendError(reply, notFound(`Job ${jobId}`));
			deps.eventsHub?.publish({ type: "job.updated", desk, jobId, status: outcome.status, reason: "cancelled" });
			return { jobId, status: outcome.status };
		},
	);
}
