/**
 * The commands the runtime itself answers: `/new` (a fresh session for one channel) and the
 * stateless report commands (`/status`, `/tasks`, …), shared by the busy and the idle path of
 * `ingress.ts`.
 */
import { basename, resolve } from "node:path";
import { preserveMemoryBeforeNewSession } from "../agent/maintenance-context.js";
import {
	createBranchedActiveSession,
	createFreshActiveSession,
	hasSessionEntry,
	peekActiveSessionFile,
} from "../channel/active-session-store.js";
import type { ContextRef } from "../channel/channel-context.js";
import { type ChannelEvent, type HumanEvent, senderOf } from "../channel/channel-event.js";
import { formatNewSessionReply, type RuntimeCommandName } from "../commands/catalog.js";
import { runReportCommand } from "../commands/router.js";
import { formatNoDeskReply } from "../desk/commands.js";
import type { DeskConversation } from "../desk/types.js";
import * as log from "../log.js";
import { errorMessage } from "../shared/text-utils.js";
import type { TaskControl } from "../tasks/control.js";
import type { ChannelResolution } from "./desk-runtime.js";
import { relativeImagePaths } from "./inbound-images.js";
import type { IngressDeps } from "./ingress-deps.js";

export type SessionResetOutcome =
	| { kind: "ok"; sessionId: string; conversation: DeskConversation }
	| { kind: "unbound"; resolution: Exclude<ChannelResolution, { kind: "bound" }> }
	| { kind: "forbidden"; desk: string }
	| { kind: "shutting_down" };

export interface SessionRewindInput {
	channelId: string;
	targetContextRef?: ContextRef;
	requireMatchingActiveFile?: boolean;
	allowedDesks?: readonly string[];
}

export type SessionRewindOutcome =
	| {
			kind: "ok";
			sessionId: string;
			sessionFile?: string;
			leafId?: string;
			entryIds?: ReadonlySet<string>;
			conversation: DeskConversation;
	  }
	| { kind: "busy" }
	| { kind: "unbound"; resolution: Exclude<ChannelResolution, { kind: "bound" }> }
	| { kind: "forbidden"; desk: string }
	| { kind: "shutting_down" };

/**
 * The lane is built after the ingress, so a command resolves it when it runs. A command that lands
 * before the lane exists is refused with a retry hint rather than guessed at.
 */
function lazyTaskControl(get: () => TaskControl | undefined): TaskControl {
	const control = (): TaskControl => {
		const current = get();
		if (!current) throw new Error("任务服务尚未就绪，请稍后重试。");
		return current;
	};
	return {
		isRunning: (desk, id) => control().isRunning(desk, id),
		created: (...args) => control().created(...args),
		snapshot: (...args) => control().snapshot(...args),
		message: (...args) => control().message(...args),
		pause: (...args) => control().pause(...args),
		resume: (...args) => control().resume(...args),
		adopt: (desk, id, channel) => {
			const current = control();
			if (!current.adopt) throw new Error("当前环境不支持接管任务汇报频道。");
			return current.adopt(desk, id, channel);
		},
		cancel: (...args) => control().cancel(...args),
	};
}

export function createCommandHandlers(
	deps: IngressDeps,
	queueControl: {
		resetChannelQueue: (channelId: string) => number;
		isChannelQueueIdle: (channelId: string) => boolean;
	},
) {
	const { resetChannelQueue, isChannelQueueIdle } = queueControl;
	const {
		options,
		channelRunners,
		sessionResetChains,
		activeTasks,
		archiveIncomingMessage,
		getRunner,
		resolveChannel,
		deskPort,
		describeChannel,
		cliVersion,
		startedAt,
		isShuttingDown,
		getJobs,
		getRuns,
	} = deps;

	const say = (event: ChannelEvent, text: string): Promise<boolean> =>
		deps.pushTo(event.channelId, {
			text,
			...(event.source === "human" && event.ref !== undefined ? { ref: event.ref } : {}),
		});

	/** The desk port a command runs with: a sender limited to some desks may bind/archive only those. */
	const deskPortFor = (event: ChannelEvent) => {
		const port = deskPort(event.channelId);
		const allowed = event.source === "human" ? event.allowedDesks : undefined;
		if (!allowed) return port;
		const { bind, archive, unarchive } = port;
		return {
			...port,
			...(bind
				? {
						bind: async (name: string) =>
							allowed.includes(name) ? bind(name) : { kind: "forbidden" as const, desk: name },
					}
				: {}),
			...(archive
				? {
						archive: async (name: string) =>
							allowed.includes(name) ? archive(name) : { kind: "forbidden" as const, desk: name },
					}
				: {}),
			...(unarchive
				? {
						unarchive: async (name: string) =>
							allowed.includes(name) ? unarchive(name) : { kind: "forbidden" as const, desk: name },
					}
				: {}),
		};
	};

	const retireAndResetChannel = (channelId: string, operation: "new" | "rewind"): void => {
		const oldRunner = channelRunners.get(channelId);
		if (oldRunner) {
			channelRunners.delete(channelId);
			try {
				oldRunner.retireForNewSession();
			} catch (error) {
				// The active pointer already names the new session. Retirement is
				// best-effort cleanup and must not misreport the committed transition as failed.
				log.logWarn("agent.session.retire_failed", "Old runner retirement failed", {
					channelId,
					reason: errorMessage(error),
					fields: { operation },
				});
			}
		}
		const dropped = resetChannelQueue(channelId);
		const durable = deps.getDurableDispatch();
		durable?.discardQueuedClaims(channelId);
		if (dropped > 0) {
			log.logInfoEvent("agent.session.queue_dropped", "Old-session queued messages discarded", {
				channelId,
				fields: { count: dropped, operation },
			});
		}
		if (durable) {
			void durable.cancelChannel(channelId).catch((error) => {
				log.logWarn("dispatch.cancel.failed", "Durable dispatch lease reset failed", {
					channelId,
					reason: errorMessage(error),
					fields: { operation },
				});
			});
		}
	};

	const serializeSessionReset = async <T>(channelId: string, run: () => Promise<T>): Promise<T> => {
		const previous = sessionResetChains.get(channelId) ?? Promise.resolve();
		let result!: T;
		const chain = previous
			.catch(() => undefined)
			.then(async () => {
				result = await run();
			});
		sessionResetChains.set(channelId, chain);
		activeTasks.add(chain);
		try {
			await chain;
			return result;
		} finally {
			activeTasks.delete(chain);
			if (sessionResetChains.get(channelId) === chain) {
				sessionResetChains.delete(channelId);
			}
		}
	};

	/** Single-owner session reset shared by `/new` and Web Console `POST /new-session`. */
	async function resetChannelSession(
		channelId: string,
		allowedDesks?: readonly string[],
		afterCommit?: (outcome: SessionResetOutcome) => Promise<void>,
	): Promise<SessionResetOutcome> {
		if (isShuttingDown()) return { kind: "shutting_down" };
		return serializeSessionReset(channelId, async (): Promise<SessionResetOutcome> => {
			if (isShuttingDown()) return { kind: "shutting_down" };
			const resolution = resolveChannel(channelId);
			if (resolution.kind !== "bound") {
				const outcome: SessionResetOutcome = { kind: "unbound", resolution };
				await afterCommit?.(outcome);
				return outcome;
			}
			const { conversation } = resolution;
			if (allowedDesks && !allowedDesks.includes(conversation.desk)) {
				const outcome: SessionResetOutcome = { kind: "forbidden", desk: conversation.desk };
				await afterCommit?.(outcome);
				return outcome;
			}

			// The empty session file and active pointer are committed before the old
			// generation is touched. A filesystem failure therefore leaves the live
			// session authoritative and retryable. `/new` resets only this channel's
			// conversation in the desk.
			await preserveMemoryBeforeNewSession(conversation);
			const result = await createFreshActiveSession(conversation.conversationDir, conversation.cwd);
			retireAndResetChannel(channelId, "new");
			const outcome: SessionResetOutcome = { kind: "ok", sessionId: result.sessionId, conversation };
			await afterCommit?.(outcome);
			return outcome;
		});
	}

	/**
	 * Single-owner session rewind serialized on `sessionResetChains`.
	 *
	 * Refuses to run while a turn, compaction, or queued channel work is active; once committed,
	 * retires the old runner, resets the channel queue, and cancels durable dispatch leases so
	 * background jobs/subagents from rewound turns cannot wake into the rewound timeline.
	 */
	async function rewindChannelSession(input: SessionRewindInput): Promise<SessionRewindOutcome> {
		const { channelId, targetContextRef, requireMatchingActiveFile, allowedDesks } = input;
		if (isShuttingDown()) return { kind: "shutting_down" };
		return serializeSessionReset(channelId, async (): Promise<SessionRewindOutcome> => {
			if (isShuttingDown()) return { kind: "shutting_down" };
			const resolution = resolveChannel(channelId);
			if (resolution.kind !== "bound") {
				return { kind: "unbound", resolution };
			}
			const { conversation } = resolution;
			if (allowedDesks && !allowedDesks.includes(conversation.desk)) {
				return { kind: "forbidden", desk: conversation.desk };
			}

			const existingRunner = channelRunners.get(channelId);
			const phase = existingRunner?.getTurnStatus().phase ?? "idle";
			if (
				phase !== "idle" ||
				existingRunner?.isBusy() ||
				existingRunner?.isCompacting() ||
				!isChannelQueueIdle(channelId)
			) {
				return { kind: "busy" };
			}

			let effectiveRef = targetContextRef;
			if (effectiveRef && !hasSessionEntry(effectiveRef)) {
				effectiveRef = undefined;
			}
			if (effectiveRef) {
				const activeFile = resolve(
					conversation.conversationDir,
					peekActiveSessionFile(conversation.conversationDir),
				);
				const refFile = resolve(effectiveRef.sessionFile);
				// Confine the branch source to this conversation's own directory.
				if (resolve(refFile, "..") !== resolve(conversation.conversationDir)) {
					effectiveRef = undefined;
				} else if (
					requireMatchingActiveFile &&
					refFile !== activeFile &&
					basename(refFile) !== basename(activeFile)
				) {
					// The rewound turn never recorded its own contextRef and the active session already rotated (e.g. `/new`);
					// start clean instead of resurrecting pre-`/new` context.
					effectiveRef = undefined;
				}
			}

			let nextSessionId: string;
			let nextSessionFile: string | undefined;
			let nextLeafId: string | undefined;
			let nextEntryIds: ReadonlySet<string> | undefined;

			if (effectiveRef) {
				const branched = await createBranchedActiveSession(
					conversation.conversationDir,
					conversation.cwd,
					effectiveRef,
				);
				if (branched) {
					nextSessionId = branched.sessionId;
					nextSessionFile = branched.sessionFile;
					nextLeafId = branched.leafId;
					nextEntryIds = branched.entryIds;
				} else {
					const fresh = await createFreshActiveSession(conversation.conversationDir, conversation.cwd);
					nextSessionId = fresh.sessionId;
				}
			} else {
				const fresh = await createFreshActiveSession(conversation.conversationDir, conversation.cwd);
				nextSessionId = fresh.sessionId;
			}

			retireAndResetChannel(channelId, "rewind");
			return {
				kind: "ok",
				sessionId: nextSessionId,
				...(nextSessionFile ? { sessionFile: nextSessionFile } : {}),
				...(nextLeafId ? { leafId: nextLeafId } : {}),
				...(nextEntryIds ? { entryIds: nextEntryIds } : {}),
				conversation,
			};
		});
	}

	/** `/new` bypasses the old per-channel queue and live SDK session. */
	async function handleNewSession(event: HumanEvent): Promise<void> {
		try {
			await resetChannelSession(event.channelId, event.allowedDesks, async (outcome) => {
				if (outcome.kind === "unbound") {
					await say(event, formatNoDeskReply(outcome.resolution));
					return;
				}
				if (outcome.kind === "forbidden") {
					await say(event, `当前身份无权使用工位 \`${outcome.desk}\`。`);
					return;
				}
				if (outcome.kind !== "ok") return;
				await say(event, formatNewSessionReply(outcome.sessionId));
				void archiveIncomingMessage(
					event.channelId,
					{
						date: new Date().toISOString(),
						ts: event.ts,
						user: event.user,
						userName: event.userName,
						text: event.text,
						isBot: false,
						images: relativeImagePaths(outcome.conversation.deskDir, event.images),
					},
					"/new command",
				);
			});
		} catch (error) {
			const message = errorMessage(error);
			log.logWarn("agent.session.create_failed", "Fresh session creation failed", {
				channelId: event.channelId,
				reason: message,
			});
			await say(event, `新会话创建失败：${message}\n旧会话保持不变，可以重试 \`/new\`。`);
		}
	}

	/**
	 * Render one of the stateless report commands (events/tasks/status/usage/subagents/skills/desk)
	 * to text. The single dispatch point behind both the busy-turn path and the idle-turn path.
	 */
	async function runRuntimeCommand(event: ChannelEvent, name: RuntimeCommandName, args: string): Promise<string> {
		const { channelId } = event;
		const resolution = resolveChannel(channelId);
		if (resolution.kind !== "bound") {
			return runReportCommand(
				{
					kind: "no-desk",
					deskPort: deskPortFor(event),
					refusal: formatNoDeskReply(resolution),
				},
				name,
				args,
			);
		}
		const { conversation } = resolution;
		const { desk } = conversation;
		return runReportCommand(
			{
				kind: "bound",
				conversation,
				deskPort: deskPortFor(event),
				paths: options.paths,
				describeChannel: (target) => describeChannel(desk, target),
				version: cliVersion,
				startedAt,
				peekRunner: () => channelRunners.get(channelId),
				getRunner: () => {
					const runner = getRunner(channelId);
					if (!runner) throw new Error(`Channel ${channelId} lost its desk binding`);
					return runner;
				},
				runManager: getRuns().get(desk),
				jobManager: getJobs().get(desk),
				activeTriggers: deps.listChannelTriggers?.(desk, channelId),
				taskControl: lazyTaskControl(deps.getTaskControl),
				mcpManager: deps.getMcp?.(),
				senderName: senderOf(event).userName,
			},
			name,
			args,
		);
	}

	return { handleNewSession, resetChannelSession, rewindChannelSession, runRuntimeCommand };
}
