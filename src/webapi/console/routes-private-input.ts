/**
 * `/v1/console/private-inputs/:requestId{,/submit,/cancel,/notify}` routes.
 *
 * Security invariants:
 * - Never logs, persists, audits, or echoes the submitted secret `value` on any path (including errors).
 * - Re-validates `realpath(dirname)`, `checkPathGuard(..., "write")`, and `lstat` absence before
 *   exclusively creating the destination with `O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW` mode `0600`.
 * - Wakes the conversation only with non-secret outcome metadata.
 */
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { ChannelEventSink } from "../../channel/channel-event.js";
import type { Ingress } from "../../channel/ingress.js";
import type { PrivateInputRecord } from "../../channel/private-input.js";
import * as log from "../../log.js";
import { checkPathGuard } from "../../security/path-guard-check.js";
import { isPlainObject } from "../../shared/type-guards.js";
import { badRequest, conflict, forbidden, notFound, unavailable } from "../errors.js";
import { sendError } from "../http.js";
import { canAccess } from "../service.js";
import { type ConsoleRouteDeps, requireConsolePort } from "./routes-context.js";

const MAX_PRIVATE_INPUT_BYTES = 64 * 1024;

function toPublicSummary(record: PrivateInputRecord) {
	return {
		id: record.id,
		conversationId: record.conversationId,
		desk: record.desk,
		destination: record.destination,
		purpose: record.purpose,
		status: record.status,
		createdAt: record.createdAt,
		expiresAt: record.expiresAt,
		...(record.error ? { error: record.error } : {}),
		...(record.notified ? { notified: true } : {}),
	};
}

function buildWakeMessage(record: PrivateInputRecord): string {
	switch (record.status) {
		case "saved":
			return `[私密内容录入已完成] 用户已将「${record.purpose}」直接写入 ${record.destination}（权限 0600，内容未经过聊天记录）。请勿读取该文件明文，直接继续后续步骤。`;
		case "cancelled":
			return `[私密内容录入已取消] 用户取消了「${record.purpose}」（目标路径 ${record.destination}）。`;
		case "failed":
			return `[私密内容录入失败] 未能完成「${record.purpose}」写入 ${record.destination}：${record.error ?? "写入失败"}。`;
		default:
			return `[私密内容录入状态更新] ${record.purpose}：${record.status}`;
	}
}

async function deliverNonSecretWake(deps: ConsoleRouteDeps, record: PrivateInputRecord): Promise<boolean> {
	try {
		const sink = deps.service.ingress as Ingress & Partial<ChannelEventSink>;
		if (typeof sink.enqueueEvent === "function") {
			const accepted = sink.enqueueEvent({
				source: "wake",
				producer: "PRIVATE_INPUT",
				desk: record.desk,
				channelId: record.channelId,
				text: buildWakeMessage(record),
				ts: String(Date.now()),
				presentation: "awaited",
			});
			if (accepted) {
				await deps.privateInputStore?.updateStatus(record.id, record.status, { notified: true });
				return true;
			}
			return false;
		}
		const res = await deps.service.ingress.receive({
			channelId: record.channelId,
			user: record.owner,
			userName: record.owner,
			text: buildWakeMessage(record),
			desk: record.desk,
			ts: String(Date.now()),
		});
		if (res.kind !== "rejected") {
			await deps.privateInputStore?.updateStatus(record.id, record.status, { notified: true });
			return true;
		}
		return false;
	} catch {
		return false;
	}
}

function assertRecordAccess(
	deps: ConsoleRouteDeps,
	principal: import("../auth.js").Principal,
	requestId: string,
): PrivateInputRecord {
	if (!deps.privateInputStore) throw unavailable("Private input service is unavailable.");
	const record = deps.privateInputStore.get(requestId);
	if (!record || !canAccess(principal, record.owner)) {
		throw notFound(`Private input ${requestId}`);
	}
	if (!principal.local && principal.desks && !principal.desks.includes(record.desk)) {
		throw forbidden("desk_not_allowed", `This key may not access desk "${record.desk}".`);
	}
	return record;
}

export function registerConsolePrivateInputRoutes(app: FastifyInstance, deps: ConsoleRouteDeps): void {
	app.get<{ Params: { requestId: string } }>("/v1/console/private-inputs/:requestId", async (request) => {
		const record = assertRecordAccess(deps, request.principal, request.params.requestId);
		return toPublicSummary(record);
	});

	app.post<{ Params: { requestId: string } }>(
		"/v1/console/private-inputs/:requestId/submit",
		async (request, reply) => {
			const port = requireConsolePort(deps);
			const store = deps.privateInputStore;
			if (!store) return sendError(reply, unavailable("Private input service is unavailable."));
			const initial = assertRecordAccess(deps, request.principal, request.params.requestId);
			request.auditConversationId = initial.conversationId;

			const body = isPlainObject(request.body) ? request.body : undefined;
			const secretValue = body?.value;
			if (typeof secretValue !== "string" || secretValue.length === 0) {
				return sendError(reply, badRequest("invalid_value", "Provide a non-empty string value."));
			}
			const payloadBytes = Buffer.from(secretValue, "utf8");
			if (payloadBytes.length > MAX_PRIVATE_INPUT_BYTES) {
				return sendError(
					reply,
					badRequest("invalid_value", `Private input exceeds the ${MAX_PRIVATE_INPUT_BYTES / 1024} KiB limit.`),
				);
			}

			const outcome = await store.runExclusive(initial.id, async () => {
				const current = store.get(initial.id);
				if (!current) return { kind: "not_found" as const };
				if (current.status === "expired") {
					await store.updateStatus(current.id, "expired", { error: current.error });
					return { kind: "conflict" as const, record: current };
				}
				if (current.status !== "waiting") {
					return { kind: "conflict" as const, record: current };
				}

				await store.updateStatus(current.id, "writing");

				const deskPaths = port.resolveDeskPaths(current.desk);
				if (!deskPaths) {
					const failed = (await store.updateStatus(current.id, "failed", { error: "目标工位不可用。" }))!;
					return { kind: "failed" as const, record: failed };
				}

				let targetPath: string;
				try {
					const guarded = await checkPathGuard(
						current.destination,
						"write",
						port.getSecurityConfig(),
						{
							agentWorkspaceDir: deskPaths.workspaceDir,
							cwd: deskPaths.cwd,
							appHomeDir: deskPaths.appHomeDir,
						},
						{ tool: "request_private_input", channelId: current.channelId },
					);
					const parentReal = await realpath(dirname(guarded));
					targetPath = join(parentReal, basename(guarded));
					// Confirm target does not exist and is not a symlink right before exclusive open.
					try {
						await lstat(targetPath);
						const failed = (await store.updateStatus(current.id, "failed", {
							error: "目标文件已存在或为符号链接，已拒绝覆盖。",
						}))!;
						return { kind: "failed" as const, record: failed };
					} catch (err) {
						if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
							const failed = (await store.updateStatus(current.id, "failed", {
								error: "无法检查目标文件路径。",
							}))!;
							return { kind: "failed" as const, record: failed };
						}
					}
				} catch {
					const failed = (await store.updateStatus(current.id, "failed", {
						error: "目标路径未通过安全策略校验。",
					}))!;
					return { kind: "failed" as const, record: failed };
				}

				try {
					const fd = await open(
						targetPath,
						constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
						0o600,
					);
					try {
						await fd.writeFile(payloadBytes);
						await fd.sync();
					} finally {
						await fd.close();
					}
					const saved = (await store.updateStatus(current.id, "saved"))!;
					return { kind: "saved" as const, record: saved };
				} catch (err) {
					const code = (err as NodeJS.ErrnoException).code;
					const reason =
						code === "EEXIST" || code === "ELOOP"
							? "目标文件已存在或为符号链接，已拒绝覆盖。"
							: `写入文件失败（${code ?? "IO_ERROR"}）。`;
					log.logWarn("webapi.private_input.write_failed", "Private input write failed", {
						channelId: current.channelId,
						reason: code ?? "IO_ERROR",
					});
					const failed = (await store.updateStatus(current.id, "failed", { error: reason }))!;
					return { kind: "failed" as const, record: failed };
				}
			});

			if (outcome.kind === "not_found") return sendError(reply, notFound(`Private input ${initial.id}`));
			if (outcome.kind === "conflict") {
				return sendError(
					reply,
					conflict("private_input_not_waiting", `Private input is already ${outcome.record.status}.`),
				);
			}
			deps.eventsHub?.publish({
				type: "conversation.updated",
				conversationId: outcome.record.conversationId,
				desk: outcome.record.desk,
				owner: outcome.record.owner,
				reason: "private_input",
			});
			const notified = await deliverNonSecretWake(deps, outcome.record);
			return { ...toPublicSummary(outcome.record), notified };
		},
	);

	app.post<{ Params: { requestId: string } }>(
		"/v1/console/private-inputs/:requestId/cancel",
		async (request, reply) => {
			const store = deps.privateInputStore;
			if (!store) return sendError(reply, unavailable("Private input service is unavailable."));
			const initial = assertRecordAccess(deps, request.principal, request.params.requestId);
			request.auditConversationId = initial.conversationId;

			const updated = await store.runExclusive(initial.id, async () => {
				const current = store.get(initial.id);
				if (!current || current.status !== "waiting") return undefined;
				return store.updateStatus(current.id, "cancelled");
			});
			if (!updated) {
				return sendError(reply, conflict("private_input_not_waiting", "Private input is no longer waiting."));
			}
			deps.eventsHub?.publish({
				type: "conversation.updated",
				conversationId: updated.conversationId,
				desk: updated.desk,
				owner: updated.owner,
				reason: "private_input",
			});
			const notified = await deliverNonSecretWake(deps, updated);
			return { ...toPublicSummary(updated), notified };
		},
	);

	app.post<{ Params: { requestId: string } }>(
		"/v1/console/private-inputs/:requestId/notify",
		async (request, reply) => {
			const initial = assertRecordAccess(deps, request.principal, request.params.requestId);
			request.auditConversationId = initial.conversationId;
			if (initial.status !== "saved" && initial.status !== "cancelled" && initial.status !== "failed") {
				return sendError(reply, conflict("private_input_not_terminal", "Private input has not finished yet."));
			}
			const notified = await deliverNonSecretWake(deps, initial);
			return { ...toPublicSummary(initial), notified };
		},
	);
}
