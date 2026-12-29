/**
 * `/v1/console/desks/:desk/tasks*` routes:
 * task panorama, detail, paginated loop-log, read-only managed worktree diff, and controlled
 * actions (`message`, `pause`, `resume`, `adopt`, `cancel`).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { isPlainObject } from "../../shared/type-guards.js";
import { normalizeTaskId } from "../../tasks/contract.js";
import type { TaskMode } from "../../tasks/frontmatter.js";
import type { TaskLogRecord } from "../../tasks/loop-log.js";
import { badRequest, conflict, notFound } from "../errors.js";
import { sendError } from "../http.js";
import { channelIdOf } from "../ids.js";
import { type ConsoleRouteDeps, requireAllowedDesk, requireReviewPort } from "./routes-context.js";
import { validateDiffFilePath, validateGitRev } from "./worktree-diff.js";

const VALID_TASK_MODES = new Set<TaskMode>(["standard", "optimize", "compete", "evolve"]);
const VALID_LOG_KINDS = new Set<TaskLogRecord["kind"]>([
	"input_ack",
	"ask_delivered",
	"checkpoint",
	"step",
	"step_end",
	"dispatch",
	"settle",
	"stall",
	"message",
	"ask",
	"wait",
	"report",
	"report_delivered",
	"pause",
	"resume",
	"close",
	"close_rejected",
]);

const MAX_MESSAGE_CHARS = 8_000;
const MAX_GRANT_STEPS = 500;
const MAX_GRANT_USD = 500;

function parseSafeTaskId(raw: string): string | undefined {
	try {
		return normalizeTaskId(raw);
	} catch {
		return undefined;
	}
}

function parsePositiveInt(raw: string | undefined, fallback: number, min: number, max: number): number | undefined {
	if (raw === undefined || raw.trim() === "") return fallback;
	const n = Number(raw);
	if (!Number.isInteger(n) || n < min || n > max) return undefined;
	return n;
}

async function ensureConversationBoundToDesk(
	deps: ConsoleRouteDeps,
	principal: FastifyRequest["principal"],
	desk: string,
	conversationId: string,
	channelId: string,
	reply: FastifyReply,
): Promise<boolean> {
	if (!deps.consolePort) return true;
	const resolved = deps.consolePort.resolveChannelDesk(channelId);
	if (resolved && resolved.desk !== desk) {
		sendError(
			reply,
			conflict(
				"conversation_desk_mismatch",
				`Conversation "${conversationId}" is bound to desk "${resolved.desk}", not "${desk}".`,
			),
		);
		return false;
	}
	if (!resolved) {
		const bindResult = await deps.consolePort.bindChannelDesk(channelId, desk, principal.desks);
		if (bindResult.kind !== "bound" && bindResult.kind !== "same") {
			sendError(
				reply,
				conflict("desk_unavailable", `Unable to bind conversation "${conversationId}" to desk "${desk}".`),
			);
			return false;
		}
	}
	return true;
}

export function registerConsoleTaskRoutes(app: FastifyInstance, deps: ConsoleRouteDeps): void {
	app.get<{
		Params: { desk: string };
		Querystring: { status?: string; mode?: string; limit?: string; offset?: string };
	}>("/v1/console/desks/:desk/tasks", async (request, reply) => {
		const review = requireReviewPort(deps);
		const desk = requireAllowedDesk(request.principal, request.params.desk);

		const rawStatus = (request.query.status ?? "all").trim().toLowerCase();
		const status = rawStatus === "active" || rawStatus === "archived" || rawStatus === "all" ? rawStatus : undefined;
		if (!status) {
			return sendError(
				reply,
				badRequest("invalid_value", '`status` must be "active", "archived", or "all".', "status"),
			);
		}

		let mode: TaskMode | undefined;
		if (request.query.mode?.trim()) {
			const candidate = request.query.mode.trim().toLowerCase() as TaskMode;
			if (!VALID_TASK_MODES.has(candidate)) {
				return sendError(reply, badRequest("invalid_value", "Invalid task `mode`.", "mode"));
			}
			mode = candidate;
		}

		const limit = parsePositiveInt(request.query.limit, 30, 1, 100);
		if (limit === undefined) {
			return sendError(reply, badRequest("invalid_value", "`limit` must be an integer between 1 and 100.", "limit"));
		}
		const offset = parsePositiveInt(request.query.offset, 0, 0, 10_000);
		if (offset === undefined) {
			return sendError(reply, badRequest("invalid_value", "`offset` must be a non-negative integer.", "offset"));
		}

		return review.listTasks(desk, { status, mode, limit, offset });
	});

	app.get<{ Params: { desk: string; id: string } }>("/v1/console/desks/:desk/tasks/:id", async (request, reply) => {
		const review = requireReviewPort(deps);
		const desk = requireAllowedDesk(request.principal, request.params.desk);

		const taskId = parseSafeTaskId(request.params.id);
		if (!taskId) {
			return sendError(reply, badRequest("invalid_task_id", "Invalid task id.", "id"));
		}
		const detail = await review.getTaskDetail(desk, taskId);
		if (!detail) return sendError(reply, notFound(`Task ${taskId}`));
		return detail;
	});

	app.get<{
		Params: { desk: string; id: string };
		Querystring: { beforeSeq?: string; limit?: string; kinds?: string };
	}>("/v1/console/desks/:desk/tasks/:id/log", async (request, reply) => {
		const review = requireReviewPort(deps);
		const desk = requireAllowedDesk(request.principal, request.params.desk);

		const taskId = parseSafeTaskId(request.params.id);
		if (!taskId) {
			return sendError(reply, badRequest("invalid_task_id", "Invalid task id.", "id"));
		}
		let beforeSeq: number | undefined;
		if (request.query.beforeSeq !== undefined && request.query.beforeSeq.trim() !== "") {
			const parsed = Number(request.query.beforeSeq);
			if (!Number.isInteger(parsed) || parsed < 0) {
				return sendError(
					reply,
					badRequest("invalid_value", "`beforeSeq` must be a non-negative integer.", "beforeSeq"),
				);
			}
			beforeSeq = parsed;
		}
		const limit = parsePositiveInt(request.query.limit, 100, 1, 500);
		if (limit === undefined) {
			return sendError(reply, badRequest("invalid_value", "`limit` must be an integer between 1 and 500.", "limit"));
		}

		let kinds: TaskLogRecord["kind"][] | undefined;
		if (request.query.kinds?.trim()) {
			const parts = request.query.kinds
				.split(",")
				.map((s) => s.trim())
				.filter(Boolean);
			for (const part of parts) {
				if (!VALID_LOG_KINDS.has(part as TaskLogRecord["kind"])) {
					return sendError(reply, badRequest("invalid_value", `Unknown task log kind "${part}".`, "kinds"));
				}
			}
			if (parts.length > 0) kinds = parts as TaskLogRecord["kind"][];
		}

		const page = await review.getTaskLog(desk, taskId, { beforeSeq, limit, kinds });
		if (!page) return sendError(reply, notFound(`Task ${taskId}`));
		return page;
	});

	app.get<{
		Params: { desk: string; id: string };
		Querystring: { source?: string; rev?: string; file?: string; context?: string };
	}>("/v1/console/desks/:desk/tasks/:id/diff", async (request, reply) => {
		const review = requireReviewPort(deps);
		const desk = requireAllowedDesk(request.principal, request.params.desk);

		const taskId = parseSafeTaskId(request.params.id);
		if (!taskId) {
			return sendError(reply, badRequest("invalid_task_id", "Invalid task id.", "id"));
		}
		const source = request.query.source?.trim() || undefined;
		if (source && source !== "optimize" && !/^run:[A-Za-z0-9._-]+$/.test(source)) {
			return sendError(
				reply,
				badRequest("invalid_value", '`source` must be "optimize" or "run:<runId>".', "source"),
			);
		}
		let rev: string | undefined;
		if (request.query.rev !== undefined && request.query.rev.trim() !== "") {
			rev = validateGitRev(request.query.rev);
			if (!rev) {
				return sendError(
					reply,
					badRequest("invalid_rev", "`rev` must be a valid 7-40 character Git hex SHA.", "rev"),
				);
			}
		}
		let file: string | undefined;
		if (request.query.file !== undefined && request.query.file.trim() !== "") {
			file = validateDiffFilePath(request.query.file);
			if (!file) {
				return sendError(reply, badRequest("invalid_path", "Invalid relative `file` path.", "file"));
			}
		}
		const context = parsePositiveInt(request.query.context, 3, 0, 10);
		if (context === undefined) {
			return sendError(
				reply,
				badRequest("invalid_value", "`context` must be an integer between 0 and 10.", "context"),
			);
		}

		const result = await review.getTaskDiff(desk, taskId, { source, rev, file, context });
		if (!result) {
			return sendError(reply, notFound(`Worktree diff for task ${taskId}`));
		}
		return result;
	});

	app.post<{ Params: { desk: string; id: string } }>(
		"/v1/console/desks/:desk/tasks/:id/message",
		async (request, reply) => {
			const review = requireReviewPort(deps);
			const desk = requireAllowedDesk(request.principal, request.params.desk);

			const taskId = parseSafeTaskId(request.params.id);
			if (!taskId) {
				return sendError(reply, badRequest("invalid_task_id", "Invalid task id.", "id"));
			}
			const body = isPlainObject(request.body) ? request.body : undefined;
			const text = typeof body?.text === "string" ? body.text.trim() : "";
			if (!text) {
				return sendError(reply, badRequest("missing_required_parameter", "`text` is required.", "text"));
			}
			if (text.length > MAX_MESSAGE_CHARS) {
				return sendError(
					reply,
					badRequest("invalid_value", `\`text\` must be at most ${MAX_MESSAGE_CHARS} characters.`, "text"),
				);
			}

			if (body?.conversationId !== undefined && typeof body.conversationId !== "string") {
				return sendError(
					reply,
					badRequest("invalid_value", "`conversationId` must be a string.", "conversationId"),
				);
			}
			if (body?.adopt !== undefined && typeof body.adopt !== "boolean") {
				return sendError(reply, badRequest("invalid_value", "`adopt` must be a boolean.", "adopt"));
			}

			const rawConversationId = typeof body?.conversationId === "string" ? body.conversationId.trim() : "";
			const adopt = body?.adopt === true;
			if (adopt && !rawConversationId) {
				return sendError(
					reply,
					badRequest(
						"missing_required_parameter",
						"`conversationId` is required when `adopt` is true.",
						"conversationId",
					),
				);
			}

			// Keep channel honest: only attach a real conversation channel id when supplied,
			// never synthesize an unroutable placeholder id in the task log.
			let channel: string | undefined;
			let conversationId: string | undefined;
			if (rawConversationId) {
				const conv = deps.service.conversationFor(request.principal, rawConversationId);
				request.auditConversationId = conv.id;
				conversationId = conv.id;
				channel = channelIdOf(conv.id);
			}

			let adopted = false;
			if (adopt && channel && conversationId) {
				if (!(await ensureConversationBoundToDesk(deps, request.principal, desk, conversationId, channel, reply))) {
					return;
				}
				const adoptOutcome = await review.adoptTask(desk, taskId, channel);
				if (adoptOutcome.kind === "not_found") {
					return sendError(reply, notFound(`Task ${taskId}`));
				}
				adopted = adoptOutcome.kind === "ok";
			}

			const outcome = await review.messageTask(desk, taskId, {
				from: request.principal.name,
				...(channel ? { channel } : {}),
				text,
			});
			if (outcome.kind === "not_found") {
				return sendError(reply, notFound(`Task ${taskId}`));
			}
			if (outcome.kind === "closing") {
				return sendError(
					reply,
					conflict("task_closing", `Task "${taskId}" is closing and cannot accept messages.`),
				);
			}
			return {
				taskId,
				outcome: outcome.kind,
				...(adopt && conversationId && channel ? { adopted, conversationId, channelId: channel } : {}),
			};
		},
	);

	app.post<{ Params: { desk: string; id: string } }>(
		"/v1/console/desks/:desk/tasks/:id/pause",
		async (request, reply) => {
			const review = requireReviewPort(deps);
			const desk = requireAllowedDesk(request.principal, request.params.desk);

			const taskId = parseSafeTaskId(request.params.id);
			if (!taskId) {
				return sendError(reply, badRequest("invalid_task_id", "Invalid task id.", "id"));
			}
			const body = isPlainObject(request.body) ? request.body : undefined;
			if (body?.reason !== undefined && typeof body.reason !== "string") {
				return sendError(reply, badRequest("invalid_value", "`reason` must be a string.", "reason"));
			}
			const reason = (typeof body?.reason === "string" ? body.reason.trim() : "") || "在 Web 工作台暂停";

			const outcome = await review.pauseTask(desk, taskId, reason);
			if (outcome.kind === "not_found") return sendError(reply, notFound(`Task ${taskId}`));
			return { taskId, kind: outcome.kind };
		},
	);

	app.post<{ Params: { desk: string; id: string } }>(
		"/v1/console/desks/:desk/tasks/:id/resume",
		async (request, reply) => {
			const review = requireReviewPort(deps);
			const desk = requireAllowedDesk(request.principal, request.params.desk);

			const taskId = parseSafeTaskId(request.params.id);
			if (!taskId) {
				return sendError(reply, badRequest("invalid_task_id", "Invalid task id.", "id"));
			}
			const body = isPlainObject(request.body) ? request.body : {};
			const grants: { steps?: number; usd?: number } = {};
			if (body.addSteps !== undefined) {
				if (
					typeof body.addSteps !== "number" ||
					!Number.isInteger(body.addSteps) ||
					body.addSteps <= 0 ||
					body.addSteps > MAX_GRANT_STEPS
				) {
					return sendError(
						reply,
						badRequest(
							"invalid_value",
							`\`addSteps\` must be a positive integer between 1 and ${MAX_GRANT_STEPS}.`,
							"addSteps",
						),
					);
				}
				grants.steps = body.addSteps;
			}
			if (body.addUsd !== undefined) {
				if (
					typeof body.addUsd !== "number" ||
					!Number.isFinite(body.addUsd) ||
					body.addUsd <= 0 ||
					body.addUsd > MAX_GRANT_USD
				) {
					return sendError(
						reply,
						badRequest(
							"invalid_value",
							`\`addUsd\` must be a finite positive number up to ${MAX_GRANT_USD}.`,
							"addUsd",
						),
					);
				}
				grants.usd = body.addUsd;
			}

			const outcome = await review.resumeTask(desk, taskId, grants);
			if (outcome.kind === "not_found") return sendError(reply, notFound(`Task ${taskId}`));
			if (outcome.kind === "stopping") {
				return sendError(
					reply,
					conflict("task_stopping", `Task "${taskId}" is still stopping its previous step; retry in a moment.`),
				);
			}
			return { taskId, kind: outcome.kind, grants };
		},
	);

	app.post<{ Params: { desk: string; id: string } }>(
		"/v1/console/desks/:desk/tasks/:id/adopt",
		async (request, reply) => {
			const review = requireReviewPort(deps);
			const desk = requireAllowedDesk(request.principal, request.params.desk);

			const taskId = parseSafeTaskId(request.params.id);
			if (!taskId) {
				return sendError(reply, badRequest("invalid_task_id", "Invalid task id.", "id"));
			}
			const body = isPlainObject(request.body) ? request.body : undefined;
			const conversationId = typeof body?.conversationId === "string" ? body.conversationId.trim() : "";
			if (!conversationId) {
				return sendError(
					reply,
					badRequest("missing_required_parameter", "`conversationId` is required.", "conversationId"),
				);
			}
			const conversation = deps.service.conversationFor(request.principal, conversationId);
			request.auditConversationId = conversation.id;
			const channelId = channelIdOf(conversation.id);

			if (!(await ensureConversationBoundToDesk(deps, request.principal, desk, conversation.id, channelId, reply))) {
				return;
			}

			const outcome = await review.adoptTask(desk, taskId, channelId);
			if (outcome.kind === "not_found") return sendError(reply, notFound(`Task ${taskId}`));
			return { taskId, kind: outcome.kind, conversationId: conversation.id, channelId };
		},
	);

	app.post<{ Params: { desk: string; id: string } }>(
		"/v1/console/desks/:desk/tasks/:id/cancel",
		async (request, reply) => {
			const review = requireReviewPort(deps);
			const desk = requireAllowedDesk(request.principal, request.params.desk);

			const taskId = parseSafeTaskId(request.params.id);
			if (!taskId) {
				return sendError(reply, badRequest("invalid_task_id", "Invalid task id.", "id"));
			}
			const body = isPlainObject(request.body) ? request.body : undefined;
			if (body?.note !== undefined && typeof body.note !== "string") {
				return sendError(reply, badRequest("invalid_value", "`note` must be a string.", "note"));
			}
			const note = (typeof body?.note === "string" ? body.note.trim() : "") || "在 Web 工作台取消任务";
			let channelId: string | undefined;
			if (typeof body?.conversationId === "string" && body.conversationId.trim()) {
				const conv = deps.service.conversationFor(request.principal, body.conversationId.trim());
				request.auditConversationId = conv.id;
				channelId = channelIdOf(conv.id);
			}

			const outcome = await review.cancelTask(desk, taskId, note, channelId);
			if (outcome.kind === "not_found") return sendError(reply, notFound(`Task ${taskId}`));
			return {
				taskId,
				cancelled: outcome.cancelled,
				...(outcome.retainedWorktrees ? { retainedWorktrees: outcome.retainedWorktrees } : {}),
			};
		},
	);
}
