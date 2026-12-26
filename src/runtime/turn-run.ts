/**
 * One turn of the daemon's per-channel pipeline (what a channel queue runs for each item): dispatch
 * admission, built-in commands, the agent run, and the settle-and-release epilogue that runs
 * whatever happens. Task steps never come through here — they run in the task lane.
 */
import type { AgentRunner } from "../agent/types.js";
import type { ChannelContext, TurnOutcome } from "../channel/channel-context.js";
import { type ChannelEvent, type JobWakeDeliveryMeta, senderOf, type WakeEvent } from "../channel/channel-event.js";
import type { ChannelStore } from "../channel/store.js";
import type { Transport, TurnInfo } from "../channel/transport.js";
import {
	BUILT_IN_COMMANDS,
	type BuiltInCommand,
	formatUnknownCommandMessage,
	isRunnerBuiltInCommand,
	parseBuiltInCommand,
	type RuntimeCommandName,
	renderBuiltInHelp,
	slashCommandName,
} from "../commands/catalog.js";
import { formatNoDeskReply } from "../desk/commands.js";
import * as log from "../log.js";
import { errorMessage } from "../shared/text-utils.js";
import { renderStopTaskHint } from "../tasks/commands.js";
import type { TaskControl } from "../tasks/control.js";
import { createEmptyUsageTotals } from "../usage/totals.js";
import { admitsSyntheticEvent, type ChannelResolution, resolvedDesk } from "./desk-runtime.js";
import type { DurableDispatchService } from "./durable-dispatch.js";
import { relativeImagePaths } from "./inbound-images.js";
import type { TransportRegistry } from "./transports.js";
import { canAbsorbWake, isCoalescableWake, MAX_COALESCED_WAKES, mergeCompletionWakes } from "./wake-coalescing.js";

/**
 * The `runRuntimeCommand` names usable on the idle-turn path — every `BUILT_IN_COMMANDS` entry
 * *not* marked `runnerHandled`, i.e. every stateless report. `context` is the one deliberate
 * exception even though it isn't runner-handled while busy (see the busy-path switch in
 * `ingress.ts`): idle answers it through the runner's command path (it reads the live session)
 * instead, so it is routed like the runner-handled built-ins here and excluded from this
 * stateless-report set.
 */
const IDLE_RUNTIME_COMMAND_NAMES = new Set<string>(
	BUILT_IN_COMMANDS.filter((command) => !command.runnerHandled).map((command) => command.name),
);

function isIdleRuntimeCommandName(name: string): name is Exclude<RuntimeCommandName, "context"> {
	return IDLE_RUNTIME_COMMAND_NAMES.has(name);
}

/** A wake from an in-process producer rather than a person (identified by `event.source === "wake"`). */
export function isSyntheticEvent(event: ChannelEvent): event is WakeEvent {
	return event.source === "wake";
}

/** What a person sees when a turn ends in an error the runner did not report itself. */
const TURN_FAILED_MESSAGE = "这一轮处理异常中断，没有完成。请重发消息；反复出现时请部署者查看服务日志。";

/** One message or wake, written to the message archive (see `ChannelStore.logMessage`). */
export interface ArchivedMessage {
	date: string;
	ts: string;
	user: string;
	userName?: string;
	text: string;
	isBot: boolean;
	deliveryMode?: "steer" | "followUp";
	skipContextSync?: boolean;
	images?: string[];
}

/** True for built-in commands that can be answered on an idle channel without spawning a runner. */
export function isStatelessIdleBuiltIn(command: BuiltInCommand): boolean {
	return command.name === "help" || !isRunnerBuiltInCommand(command);
}

/** A turn's output port plus whether it has been finished, so the epilogue never finishes it twice or not at all. */
interface TrackedOutput {
	ctx: ChannelContext;
	finished: boolean;
	pendingOutcome?: TurnOutcome;
	finishRaw(outcome: TurnOutcome): Promise<void>;
}

function trackOutput(ctx: ChannelContext): TrackedOutput {
	const tracked: TrackedOutput = {
		ctx: undefined as unknown as ChannelContext,
		finished: false,
		pendingOutcome: undefined,
		finishRaw: (outcome) => ctx.finish(outcome),
	};
	tracked.ctx = {
		emit: (event) => ctx.emit(event),
		finish: async (outcome) => {
			tracked.finished = true;
			tracked.pendingOutcome = outcome;
		},
	};
	return tracked;
}

function turnInfoOf(event: ChannelEvent): TurnInfo {
	return {
		channelId: event.channelId,
		...senderOf(event),
		text: event.text,
		...(event.source === "human" && event.context ? { context: event.context } : {}),
		...(event.images ? { images: event.images } : {}),
		...(event.source === "human" && event.ref !== undefined ? { ref: event.ref } : {}),
		...(event.source === "human" && event.groupContext ? { groupContext: event.groupContext } : {}),
		ts: event.ts,
	};
}

export interface EventTurnDeps {
	transports: TransportRegistry;
	store: ChannelStore;
	activeTasks: Set<Promise<void>>;
	archiveIncomingMessage: (channelId: string, message: ArchivedMessage, contextLabel: string) => Promise<void>;
	/** The channel's runner; `undefined` when the channel is not bound to an available desk (no runner is built). */
	getRunner: (channelId: string) => AgentRunner | undefined;
	isCurrentRunner: (runner: AgentRunner) => boolean;
	resolveChannel: (channelId: string) => ChannelResolution;
	/** Events whose `reserveEvent` began a turn: a turn rejected at admission releases exactly these. */
	reservedTurns: WeakSet<ChannelEvent>;
	isShuttingDown: () => boolean;
	getDurableDispatch: () => DurableDispatchService | undefined;
	/** Commit a confirmed job completion wake's cursor before unlinking its durable dispatch record. */
	commitJobDeliveryCursor?: (meta: JobWakeDeliveryMeta) => Promise<void>;
	getTaskControl: () => TaskControl | undefined;
	/** The handler's `runRuntimeCommand`, for stateless reports typed on an idle channel. */
	runRuntimeCommand: (event: ChannelEvent, name: RuntimeCommandName, args: string) => Promise<string>;
}

/**
 * The turn pipeline behind a queued item: admit the dispatch, run commands or the agent (as a task
 * step when the wake is one), and always settle the dispatch and release the turn.
 */
export function createEventTurnRunner(deps: EventTurnDeps): (inboundEvent: ChannelEvent) => Promise<void> {
	const { transports, store, activeTasks, archiveIncomingMessage, getRunner, isShuttingDown, getDurableDispatch } =
		deps;

	/** Mutable state of one turn, shared by the steps below (the wake may be merged or rewritten mid-turn). */
	interface TurnState {
		event: ChannelEvent;
		/** Original primary wake (preserving `deliveryMeta` even when `event.text` is merged). */
		primaryWake: WakeEvent | undefined;
		/** The turn's open output port, once there is one; `finishTurn` settles it if the run did not. */
		output: TrackedOutput | undefined;
		/** Other completion wakes folded into this turn; settled independently alongside the primary. */
		absorbedWakes: WakeEvent[];
		/** Opaque claim tokens captured when this turn took ownership of primary/absorbed dispatches. */
		claimTokens: Map<string, symbol>;
		/** Only an agent run that returns without aborting or erroring can acknowledge merged notifications. */
		mergedWakesHandled: boolean;
		/** The turn threw instead of ending through the runner: its output must end as a failure. */
		threw: boolean;
		/** Whether business execution (command reply or `runner.run`) was entered. Failures before this
		 * point cannot have caused tool side effects, so the primary durable wake can safely retry. */
		executionEntered: boolean;
	}

	const reportDispatchFailure = (
		phase: "admit" | "settle",
		event: ChannelEvent,
		dispatchId: string | undefined,
		operation: string,
		error: unknown,
	): void => {
		log.logWarn(
			`dispatch.turn.${phase}_failed`,
			phase === "admit" ? "Wake admission failed" : "Wake settlement failed",
			{
				channelId: event.channelId,
				reason: errorMessage(error),
				fields: {
					dispatchId,
					primaryDispatchId: event.dispatchId,
					operation,
					code: (error as NodeJS.ErrnoException | undefined)?.code,
				},
			},
		);
	};

	/**
	 * Dispatch admission: refuse a stale redelivery of a wake an earlier turn already handled (the
	 * turn is released), and fold other pending completion wakes into this one. `undefined` = skip.
	 */
	const admitTurn = async (inboundEvent: ChannelEvent, runner: AgentRunner): Promise<TurnState | undefined> => {
		let event = inboundEvent;
		const durable = getDurableDispatch();
		const stopEpoch = durable?.stopEpoch(inboundEvent.channelId) ?? 0;
		const claimedIds: string[] = [];
		const claimTokens = new Map<string, symbol>();
		let operation = "markStarted";
		let admitted = false;
		deps.reservedTurns.delete(inboundEvent);
		try {
			if (durable && !(await durable.markStarted(event.dispatchId))) return undefined;
			if (durable && event.dispatchId) {
				claimedIds.push(event.dispatchId);
				const token = durable.claimTokenOf(event.dispatchId);
				if (token) claimTokens.set(event.dispatchId, token);
			}
			let absorbedWakes: WakeEvent[] = [];
			if (durable && event.source === "wake" && event.dispatchId && isCoalescableWake(event)) {
				operation = "absorbPending";
				const primary = event;
				const absorbed = await durable.absorbPending(
					event.channelId,
					event.dispatchId,
					(candidate) => canAbsorbWake(primary, candidate),
					MAX_COALESCED_WAKES - 1,
					stopEpoch,
				);
				absorbedWakes = absorbed;
				const absorbedDispatchIds = absorbed.flatMap((item) => (item.dispatchId ? [item.dispatchId] : []));
				claimedIds.push(...absorbedDispatchIds);
				for (const id of absorbedDispatchIds) {
					const token = durable.claimTokenOf(id);
					if (token) claimTokens.set(id, token);
				}
				if (absorbed.length > 0) {
					event = mergeCompletionWakes(event, absorbed);
					log.logInfoEvent("dispatch.wake.coalesced", "Completion wakes coalesced", {
						channelId: event.channelId,
						fields: { primary: event.dispatchId, absorbed: absorbedDispatchIds.length },
					});
				}
			}
			admitted = true;
			return {
				event,
				primaryWake: inboundEvent.source === "wake" ? inboundEvent : undefined,
				output: undefined,
				absorbedWakes,
				claimTokens,
				mergedWakesHandled: false,
				threw: false,
				executionEntered: false,
			};
		} catch (error) {
			reportDispatchFailure("admit", inboundEvent, inboundEvent.dispatchId, operation, error);
			// Admission never reached execution. Release successful claims for redelivery, not
			// completion. A failed rollback keeps its original record and is diagnosed separately.
			for (const id of claimedIds) {
				if (!deps.isCurrentRunner(runner)) break;
				try {
					await durable?.markRetryable(id, claimTokens.get(id));
				} catch (retryError) {
					reportDispatchFailure("settle", inboundEvent, id, "markRetryable", retryError);
				}
			}
			throw error;
		} finally {
			if (!admitted) runner.endTurn();
		}
	};

	/** Say something to the channel in answer to `event`, carrying its reference back to the transport. */
	const replyTo = (
		transport: Transport,
		event: ChannelEvent,
		text: string,
		opts?: { title?: string; markdown?: boolean },
	): Promise<boolean> =>
		transport.push(event.channelId, {
			text,
			...opts,
			...(event.source === "human" && event.ref !== undefined ? { ref: event.ref } : {}),
		});

	/** A built-in slash command typed on an idle channel: stateless reports here, session commands on the runner. */
	const runBuiltinCommand = async (
		turn: TurnState,
		builtInCommand: NonNullable<ReturnType<typeof parseBuiltInCommand>>,
		runner: AgentRunner,
		transport: Transport,
	): Promise<void> => {
		const { event } = turn;
		const commandStartedAt = Date.now();
		const logCtx = { channelId: event.channelId, userName: senderOf(event).userName };
		log.logEvent("info", "runtime.command.started", "Executing command", {
			ctx: logCtx,
			fields: { command: builtInCommand.name },
		});
		try {
			let response: string | undefined;
			if (isIdleRuntimeCommandName(builtInCommand.name)) {
				response = await deps.runRuntimeCommand(event, builtInCommand.name, builtInCommand.args);
			} else if (isRunnerBuiltInCommand(builtInCommand)) {
				response = await runner.handleBuiltinCommand(builtInCommand);
				// `/stop` only reaches an idle channel's chat turn. Say so, and where a task can be
				// stopped: tasks run apart from the chat (spec 064, D27).
				if (builtInCommand.name === "stop") {
					const snapshots = await deps
						.getTaskControl()
						?.snapshot(runner.conversation.desk)
						.catch(() => []);
					const hint = renderStopTaskHint(snapshots ?? []);
					if (hint) response = `${response}\n${hint}`;
				}
			}
			if (response !== undefined) {
				// Command echoes are control-plane traffic, not conversation: sent, never archived.
				const delivered = await replyTo(transport, event, response, {
					title: `/${builtInCommand.name}`,
					markdown: true,
				});
				if (!delivered) {
					log.logWarn("delivery.command_reply.failed", "Command reply delivery failed", {
						channelId: event.channelId,
						fields: { command: builtInCommand.name, chars: response.length },
					});
				}
			}
			log.logEvent("info", "runtime.command.completed", "Command completed", {
				ctx: logCtx,
				fields: { command: builtInCommand.name, durationMs: Date.now() - commandStartedAt },
			});
		} catch (err) {
			log.logEvent("warn", "runtime.command.failed", "Command failed", {
				ctx: logCtx,
				fields: {
					command: builtInCommand.name,
					durationMs: Date.now() - commandStartedAt,
					error: errorMessage(err),
				},
			});
			throw err;
		}
	};

	/** The turn proper: archive, route commands, then run the agent. */
	const executeTurn = async (
		turn: TurnState,
		runner: AgentRunner,
		transport: Transport,
		backgroundOnly: boolean,
	): Promise<void> => {
		const { event } = turn;
		const sender = senderOf(event);
		// Computed before archiving so a command's own text can be excluded from
		// memory-extraction input (review 2026-08-24 §1.2): it is control-plane
		// traffic, not conversation, and the history stays queryable via session_search.
		const structuredInput = event.source === "human" && Boolean(event.context?.messages.length);
		const builtInCommand = structuredInput ? undefined : parseBuiltInCommand(event.text);
		await archiveIncomingMessage(
			event.channelId,
			{
				date: new Date().toISOString(),
				ts: event.ts,
				...sender,
				text: event.text,
				isBot: false,
				skipContextSync: Boolean(builtInCommand),
				images: relativeImagePaths(runner.conversation.deskDir, event.images),
			},
			"user message",
		);

		if (builtInCommand) {
			// A command draws no progress: its output port is quiet, and it closes with the turn.
			turn.output = trackOutput(transport.openTurn(turnInfoOf(event), { quiet: true }));
			turn.executionEntered = true;
			await runBuiltinCommand(turn, builtInCommand, runner, transport);
			return;
		}

		// Reject an unknown slash command instead of spending a full LLM turn
		// letting the model guess what `/modle` meant. Session commands,
		// skills, and prompt templates are recognized by isKnownSlashCommand.
		if (!structuredInput && event.text.trim().startsWith("/") && !runner.isKnownSlashCommand(event.text)) {
			const name = slashCommandName(event.text) ?? "";
			turn.output = trackOutput(transport.openTurn(turnInfoOf(event), { quiet: true }));
			turn.executionEntered = true;
			await replyTo(transport, event, formatUnknownCommandMessage(name));
			return;
		}

		const dispatchIds = [
			...(event.dispatchId ? [event.dispatchId] : []),
			...turn.absorbedWakes.flatMap((wake) => (wake.dispatchId ? [wake.dispatchId] : [])),
		];
		log.logEvent("info", "agent.turn.started", "Starting turn", {
			ctx: { channelId: event.channelId, userName: sender.userName },
			fields: {
				desk: runner.conversation.desk,
				generation: runner.generation,
				messageLength: event.text.length,
				source: backgroundOnly ? "event" : "message",
				...(event.dispatchId ? { dispatchId: event.dispatchId } : {}),
				...(dispatchIds.length > 1 ? { dispatchIds } : {}),
			},
		});
		// Background wakes deliver their result, not their process: no progress card, no
		// thinking stream, nothing to clean up when a check-in ends `[SILENT]`. Awaited completions
		// deliver their result too, without opening another progress card.
		const info = turnInfoOf(turn.event);
		const presentation = turn.event.source === "wake" ? turn.event.presentation : undefined;
		turn.output = trackOutput(
			transport.openTurn(info, { quiet: backgroundOnly, ...(presentation ? { presentation } : {}) }),
		);
		turn.executionEntered = true;
		const result = await runner.run(info, turn.output.ctx, store);
		if (!deps.isCurrentRunner(runner)) return;
		turn.mergedWakesHandled = result.stopReason !== "aborted" && result.stopReason !== "error";

		if (result.stopReason === "aborted" && runner.getTurnStatus().stopRequested) {
			log.logInfoEvent("agent.turn.stopped", "Turn stopped", { channelId: turn.event.channelId });
		}
	};

	/** Always runs: finish the output, settle the dispatch records, release the turn. */
	const finishTurn = async (turn: TurnState, runner: AgentRunner): Promise<void> => {
		const { event } = turn;
		const errors: unknown[] = [];
		const settle = async (
			id: string | undefined,
			operation: "markCompleted" | "markRetryable",
			expectedToken?: symbol,
		) => {
			if (!deps.isCurrentRunner(runner)) return;
			try {
				await getDurableDispatch()?.[operation](id, expectedToken);
			} catch (error) {
				errors.push(error);
				reportDispatchFailure("settle", event, id, operation, error);
			}
		};
		const settleWake = async (
			id: string | undefined,
			meta: JobWakeDeliveryMeta | undefined,
			operation: "markCompleted" | "markRetryable",
			commitCursor: boolean,
			expectedToken?: symbol,
		) => {
			if (!deps.isCurrentRunner(runner)) return;
			if (operation === "markCompleted" && commitCursor && meta?.kind === "job_completion" && meta.complete) {
				try {
					await deps.commitJobDeliveryCursor?.(meta);
				} catch (error) {
					errors.push(error);
					reportDispatchFailure("settle", event, id, "commitCursor", error);
					await settle(id, "markRetryable", expectedToken);
					return;
				}
			}
			await settle(id, operation, expectedToken);
		};
		let outcomeToDeliver: TurnOutcome | undefined;
		try {
			// The runner finishes the output when it runs; a command, or a turn that failed before the
			// runner took over, finishes here so the transport never keeps one open. A human message that
			// threw before any output was opened still gets one, so its transport sees it end.
			if (!turn.output && turn.threw && event.source === "human") {
				const transport = transports.forChannel(event.channelId);
				if (transport) turn.output = trackOutput(transport.openTurn(turnInfoOf(event), { quiet: true }));
			}
			if (turn.output) {
				outcomeToDeliver =
					turn.output.finished && turn.output.pendingOutcome
						? turn.output.pendingOutcome
						: turn.threw
							? {
									kind: "failed",
									message: TURN_FAILED_MESSAGE,
									usage: createEmptyUsageTotals(),
									executionDesk: runner.conversation.desk,
								}
							: { kind: "completed", usage: createEmptyUsageTotals(), executionDesk: runner.conversation.desk };
			}
			const pickups = runner.takeJobPickupSettlement?.();
			const injected = runner.takeInjectedWakeSettlement?.();
			if (!deps.isCurrentRunner(runner)) {
				// Retired runner must never commit pickups or cursors, but releases its own token-guarded
				// claims (primary, absorbed, injected, and tool pickups) so they do not hold zombie leases.
				const durable = getDurableDispatch();
				if (durable) {
					const releaseRetryable = async (id: string | undefined, token: symbol | undefined) => {
						if (!id || !token) return;
						await durable.markRetryable(id, token).catch((error: unknown) => {
							reportDispatchFailure("settle", event, id, "markRetryable", error);
						});
					};
					await releaseRetryable(event.dispatchId, turn.claimTokens.get(event.dispatchId ?? ""));
					for (const wake of turn.absorbedWakes) {
						await releaseRetryable(
							wake.dispatchId,
							wake.dispatchId ? turn.claimTokens.get(wake.dispatchId) : undefined,
						);
					}
					if (injected) {
						for (const item of injected.consumed) {
							await releaseRetryable(item.dispatchId, item.claimToken);
						}
						for (const item of injected.unconsumed) {
							if (!item.claimToken) continue;
							await durable.requeueImmediate(item.dispatchId, item.claimToken).catch((error: unknown) => {
								reportDispatchFailure("settle", event, item.dispatchId, "requeueImmediate", error);
							});
						}
					}
				}
				if (pickups) {
					for (const receipt of [...pickups.confirmed, ...pickups.unconfirmed]) {
						await receipt.release("requeue").catch((error: unknown) => {
							reportDispatchFailure("settle", event, receipt.dispatchId, "releasePickup", error);
						});
					}
				}
				return;
			}
			const stopped = !turn.mergedWakesHandled || runner.getTurnStatus().stopRequested;
			const primarySettlement = turn.threw && !turn.executionEntered ? "markRetryable" : "markCompleted";
			const primaryCommitCursor = primarySettlement === "markCompleted" && !turn.threw && !stopped;
			await settleWake(
				event.dispatchId,
				turn.primaryWake?.deliveryMeta,
				primarySettlement,
				primaryCommitCursor,
				event.dispatchId ? turn.claimTokens.get(event.dispatchId) : undefined,
			);
			// Failure of one record must not strand later absorbed claims. Re-check ownership
			// before each await: /new or watchdog recovery may replace the runner meanwhile.
			for (const wake of turn.absorbedWakes) {
				await settleWake(
					wake.dispatchId,
					wake.deliveryMeta,
					stopped ? "markRetryable" : "markCompleted",
					!stopped,
					wake.dispatchId ? turn.claimTokens.get(wake.dispatchId) : undefined,
				);
			}
			if (injected) {
				for (const item of injected.consumed) {
					await settleWake(
						item.dispatchId,
						item.deliveryMeta,
						stopped ? "markRetryable" : "markCompleted",
						!stopped,
						item.claimToken,
					);
				}
				for (const item of injected.unconsumed) {
					if (!deps.isCurrentRunner(runner)) break;
					try {
						await getDurableDispatch()?.requeueImmediate(item.dispatchId, item.claimToken);
					} catch (error) {
						errors.push(error);
						reportDispatchFailure("settle", event, item.dispatchId, "requeueImmediate", error);
					}
				}
				if (!isShuttingDown() && !runner.getTurnStatus().stopRequested && deps.isCurrentRunner(runner)) {
					for (const requeue of injected.unappliedHumanSteers ?? []) {
						requeue();
					}
				}
			}
			if (pickups) {
				for (const receipt of pickups.confirmed) {
					if (!deps.isCurrentRunner(runner)) {
						await receipt.release("requeue").catch(() => undefined);
						continue;
					}
					if (stopped) {
						try {
							await receipt.release("requeue");
						} catch (error) {
							errors.push(error);
							reportDispatchFailure("settle", event, receipt.dispatchId, "releasePickup", error);
						}
						continue;
					}
					try {
						await receipt.commit();
					} catch (error) {
						errors.push(error);
						reportDispatchFailure("settle", event, receipt.dispatchId, "commitPickup", error);
						try {
							await receipt.release("retryable");
						} catch (releaseError) {
							errors.push(releaseError);
							reportDispatchFailure("settle", event, receipt.dispatchId, "releasePickup", releaseError);
						}
					}
				}
				for (const receipt of pickups.unconfirmed) {
					try {
						await receipt.release("requeue");
					} catch (error) {
						errors.push(error);
						reportDispatchFailure("settle", event, receipt.dispatchId, "releasePickup", error);
					}
				}
			}
			if (errors.length)
				throw new AggregateError(
					errors,
					"Durable wake settlement failed; inspect the logged dispatch ids and storage errors before retrying.",
				);
		} finally {
			// Release the captured runner before notifying the transport so any follow-up request
			// unblocked by `finishRaw` immediately sees the channel as idle.
			runner.endTurn();
			if (turn.output && outcomeToDeliver) {
				await turn.output.finishRaw(outcomeToDeliver).catch((error: unknown) => {
					log.logWarn("delivery.close.failed", "Delivery close failed", {
						channelId: event.channelId,
						reason: errorMessage(error),
					});
				});
			}
		}
	};

	/** Release a turn `reserveEvent` began for an event that admission then refused. */
	const releaseReservation = (event: ChannelEvent): void => {
		if (!deps.reservedTurns.delete(event)) return;
		getRunner(event.channelId)?.endTurn();
	};

	/**
	 * A human message on a channel with no usable desk (D4): nothing is archived, no runner is built
	 * and no model is called. `/help` still answers (and `/desk`, before this); everything else gets
	 * the one reason and the next step.
	 */
	const replyWithoutDesk = async (
		event: ChannelEvent,
		resolution: Exclude<ChannelResolution, { kind: "bound" }>,
		transport: Transport,
	): Promise<void> => {
		const command = parseBuiltInCommand(event.text);
		if (command?.name === "help") {
			await replyTo(transport, event, renderBuiltInHelp(command.args), { title: "/help", markdown: true });
			return;
		}
		await replyTo(transport, event, formatNoDeskReply(resolution), { markdown: true });
	};

	/**
	 * A human message that only gets an answer — a command, a refusal — still has its own turn as
	 * far as the transport is concerned: its output port is opened and finished around the reply,
	 * so a transport that follows each message to an end (the Web API) always sees one.
	 */
	const answerOnly = async (transport: Transport, event: ChannelEvent, work: () => Promise<void>): Promise<void> => {
		const output = trackOutput(transport.openTurn(turnInfoOf(event), { quiet: true }));
		try {
			await work();
		} finally {
			const executionDesk = resolvedDesk(deps.resolveChannel(event.channelId));
			await output
				.finishRaw({
					kind: "completed",
					usage: createEmptyUsageTotals(),
					...(executionDesk !== undefined ? { executionDesk } : {}),
				})
				.catch((error: unknown) => {
					log.logWarn("delivery.close.failed", "Delivery close failed", {
						channelId: event.channelId,
						reason: errorMessage(error),
					});
				});
		}
	};

	const runDeskCommand = async (event: ChannelEvent, args: string, transport: Transport): Promise<void> => {
		const logCtx = { channelId: event.channelId, userName: senderOf(event).userName };
		log.logEvent("info", "runtime.command.started", "Executing command", {
			ctx: logCtx,
			fields: { command: "desk" },
		});
		const response = await deps.runRuntimeCommand(event, "desk", args);
		const delivered = await replyTo(transport, event, response, { title: "/desk", markdown: true });
		if (!delivered) {
			log.logWarn("delivery.command_reply.failed", "Command reply delivery failed", {
				channelId: event.channelId,
				fields: { command: "desk", chars: response.length },
			});
		}
	};

	const runEventTurn = async (inboundEvent: ChannelEvent): Promise<void> => {
		if (isShuttingDown()) {
			log.logInfoEvent("runtime.shutdown.event_ignored", "Event ignored during shutdown", {
				channelId: inboundEvent.channelId,
			});
			return;
		}
		const transport = transports.forChannel(inboundEvent.channelId);
		if (!transport) {
			log.logWarn("runtime.turn.no_transport", "Turn dropped: no transport hosts the channel", {
				channelId: inboundEvent.channelId,
				fields: { dispatchId: inboundEvent.dispatchId },
			});
			releaseReservation(inboundEvent);
			return;
		}

		const resolution = deps.resolveChannel(inboundEvent.channelId);
		if (isSyntheticEvent(inboundEvent)) {
			// D7's authoritative check (the rule is `admitsSyntheticEvent`; `reserveEvent` applies it early).
			if (!admitsSyntheticEvent(resolution, inboundEvent)) {
				log.logInfoEvent("dispatch.wake.desk_mismatch", "Wake dropped: channel not bound to the wake's desk", {
					channelId: inboundEvent.channelId,
					fields: {
						dispatchId: inboundEvent.dispatchId,
						wakeDesk: inboundEvent.desk,
						boundDesk: resolvedDesk(resolution),
					},
				});
				releaseReservation(inboundEvent);
				await getDurableDispatch()?.markCompleted(inboundEvent.dispatchId);
				return;
			}
		} else {
			// `/desk` runs outside any turn, bound or not: nothing is archived and no runner is built,
			// so `/desk bind` sees this channel idle and the next queued message already resolves
			// against the new binding (D5).
			const command = parseBuiltInCommand(inboundEvent.text);
			// Authorization is checked where the work runs, not only where it was admitted: a queued
			// message outlives the binding it arrived under (an earlier `/desk bind` may have moved it).
			const boundDesk = resolvedDesk(resolution);
			if (
				inboundEvent.allowedDesks &&
				boundDesk !== undefined &&
				!inboundEvent.allowedDesks.includes(boundDesk) &&
				command?.name !== "desk"
			) {
				releaseReservation(inboundEvent);
				await answerOnly(transport, inboundEvent, () =>
					replyTo(transport, inboundEvent, `当前身份无权使用工位 \`${boundDesk}\`。`).then(() => undefined),
				);
				return;
			}
			if (command?.name === "desk") {
				releaseReservation(inboundEvent);
				await answerOnly(transport, inboundEvent, () => runDeskCommand(inboundEvent, command.args, transport));
				return;
			}
			if (resolution.kind !== "bound") {
				await answerOnly(transport, inboundEvent, () => replyWithoutDesk(inboundEvent, resolution, transport));
				return;
			}
			const structuredInput = inboundEvent.source === "human" && Boolean(inboundEvent.context?.messages.length);
			if (!structuredInput && command && isStatelessIdleBuiltIn(command)) {
				releaseReservation(inboundEvent);
				await answerOnly(transport, inboundEvent, async () => {
					const commandStartedAt = Date.now();
					const logCtx = { channelId: inboundEvent.channelId, userName: senderOf(inboundEvent).userName };
					log.logEvent("info", "runtime.command.started", "Executing command", {
						ctx: logCtx,
						fields: { command: command.name },
					});
					try {
						const response =
							command.name === "help"
								? renderBuiltInHelp(command.args)
								: await deps.runRuntimeCommand(inboundEvent, command.name as RuntimeCommandName, command.args);
						const delivered = await replyTo(transport, inboundEvent, response, {
							title: `/${command.name}`,
							markdown: true,
						});
						if (!delivered) {
							log.logWarn("delivery.command_reply.failed", "Command reply delivery failed", {
								channelId: inboundEvent.channelId,
								fields: { command: command.name, chars: response.length },
							});
						}
						log.logEvent("info", "runtime.command.completed", "Command completed", {
							ctx: logCtx,
							fields: { command: command.name, durationMs: Date.now() - commandStartedAt },
						});
					} catch (err) {
						log.logEvent("warn", "runtime.command.failed", "Command failed", {
							ctx: logCtx,
							fields: {
								command: command.name,
								durationMs: Date.now() - commandStartedAt,
								error: errorMessage(err),
							},
						});
						throw err;
					}
				});
				return;
			}
		}

		const runner = getRunner(inboundEvent.channelId);
		if (!runner) {
			// The binding went away since the checks above: nothing can run, but the message still ends.
			if (!isSyntheticEvent(inboundEvent)) await answerOnly(transport, inboundEvent, async () => undefined);
			return;
		}
		const turn = await admitTurn(inboundEvent, runner);
		if (!turn) return;
		const task = (async () => {
			try {
				await executeTurn(turn, runner, transport, isSyntheticEvent(inboundEvent));
			} catch (err) {
				turn.threw = true;
				log.logEvent("error", "agent.turn.failed", "Turn failed", {
					ctx: { channelId: turn.event.channelId, userName: senderOf(turn.event).userName },
					fields: { error: errorMessage(err) },
				});
			} finally {
				await finishTurn(turn, runner);
			}
		})();

		activeTasks.add(task);
		try {
			await task;
		} finally {
			activeTasks.delete(task);
		}
	};

	return runEventTurn;
}
