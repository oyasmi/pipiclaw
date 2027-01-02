/**
 * The steps that turn a user's message into a submitted prompt: preparing the input, gathering the
 * turn-dynamic context, preparing images, the preventive-compaction guard, the seams the model
 * fallback drives, and queueing a steer into a running turn. Stateless apart from the per-turn
 * `TurnProgress` it fills in; `ChannelRunner.run()` calls these in order.
 */
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { InboundImage } from "../../channel/channel-event.js";
import type { GroupTurnContext } from "../../channel/ingress.js";
import type { TurnInfo } from "../../channel/transport.js";
import type { DeskConversation } from "../../desk/types.js";
import * as log from "../../log.js";
import type { FallbackRunDeps } from "../../models/fallback.js";
import { formatModelReference } from "../../models/reference.js";
import { errorMessage } from "../../shared/text-utils.js";
import type { TaskBrief } from "../../tasks/brief.js";
import type { ModelSelection } from "../session/model-selection.js";
import { SessionRetryAttempt } from "../session/session-adapter.js";
import { tagHumanSteerMessage } from "../session/session-events.js";
import type { SessionHost } from "../session/session-host.js";
import {
	type HumanSteerOptions,
	MAX_USER_MESSAGE_CHARS,
	type RunnerProfile,
	type RunState,
	type TaskSteerScope,
} from "../types.js";
import { estimateIncomingMessageTokens } from "./context-budget.js";
import { clipUserInput } from "./progress-formatter.js";
import {
	buildFirstTurnMemoryBootstrap,
	buildTaskDigestForTurn,
	deskTurnContextFingerprint,
	renderDeskTurnContext,
} from "./turn-context.js";
import { renderFallbackSwitch } from "./turn-error.js";
import {
	formatUserMessage,
	type PreparedInboundImages,
	persistOversizedInput,
	prepareInboundImages,
	shouldPreserveRawInput,
} from "./turn-input.js";
import type { TurnOutput } from "./turn-output.js";
import { assembleTurnPrompt } from "./turn-prompt.js";
import type { TurnHandle, TurnStateMachine } from "./turn-state.js";

/** What `run()` accumulates across its steps; the epilogue reports it as the turn was actually sent. */
export interface TurnProgress {
	promptSubmitted: boolean;
	fallbackAttempted: boolean;
	fallbackTargetRef: string | undefined;
	promptText: string;
	taskDigestText: string;
	omittedTaskDigestText?: string;
	taskDigestFingerprint?: string;
	durableMemoryBootstrapText: string;
	bootstrapPrepared: boolean;
	turnContextFingerprint?: string;
	images: PreparedInboundImages;
}

interface PreparedTurnInput {
	clippedInput: string;
	userMessage: string;
	preserveRawInput: boolean;
}

export function createTurnProgress(): TurnProgress {
	return {
		promptSubmitted: false,
		fallbackAttempted: false,
		fallbackTargetRef: undefined,
		promptText: "",
		taskDigestText: "",
		durableMemoryBootstrapText: "",
		bootstrapPrepared: false,
		images: { images: [], notices: [], dimensionNotes: [] },
	};
}

export interface TurnPipelineDeps {
	profile: RunnerProfile;
	conversation: DeskConversation;
	workspaceDir: string;
	/** The channel's human name for the capsule; absent when the channel index has none. */
	describeChannel?: (channelId: string) => string | undefined;
	host: SessionHost;
	models: ModelSelection;
	turnState: TurnStateMachine;
	isRetired: () => boolean;
	/** The live run state: `ChannelRunner` replaces it at the start of every run. */
	getRunState: () => RunState;
}

export class TurnPipeline {
	private readonly conversation: DeskConversation;
	private readonly channelId: string;
	private readonly deskDir: string;
	private readonly workspaceDir: string;
	private readonly host: SessionHost;
	private readonly models: ModelSelection;
	private readonly turnState: TurnStateMachine;
	private lastCommittedTaskDigest?: {
		session: AgentSession;
		compactionRevision: number;
		fingerprint: string;
	};

	constructor(private readonly deps: TurnPipelineDeps) {
		this.conversation = deps.conversation;
		this.channelId = deps.conversation.channelId;
		this.deskDir = deps.conversation.deskDir;
		this.workspaceDir = deps.workspaceDir;
		this.host = deps.host;
		this.models = deps.models;
		this.turnState = deps.turnState;
	}

	private get runState(): RunState {
		return this.deps.getRunState();
	}

	private get session(): AgentSession {
		return this.host.session;
	}

	/** Oversized input is spilled to disk and clipped; the user is told. Slash commands pass through raw. */
	async prepareUserInput(turn: TurnInfo, ctx: TurnOutput): Promise<PreparedTurnInput> {
		const normalizedInputLength = turn.text.replace(/\r/g, "").trim().length;
		let oversizedInputPath: string | undefined;
		if (normalizedInputLength > MAX_USER_MESSAGE_CHARS) {
			oversizedInputPath = await persistOversizedInput(this.deskDir, this.channelId, turn.text);
			ctx.emit({
				type: "commentary",
				level: "notice",
				text: oversizedInputPath
					? `⚠️ 消息过长（${normalizedInputLength} 字符），已截断至约 ${MAX_USER_MESSAGE_CHARS} 字符后处理；完整内容已存到 \`${oversizedInputPath}\`，需要时让我读取这个文件查看被省略的部分。`
					: `⚠️ 消息过长（${normalizedInputLength} 字符），已截断至约 ${MAX_USER_MESSAGE_CHARS} 字符后处理。`,
			});
		}
		const clippedInput = clipUserInput(turn.text, MAX_USER_MESSAGE_CHARS, oversizedInputPath);
		return {
			clippedInput,
			userMessage: formatUserMessage(
				clippedInput,
				turn.userName,
				undefined,
				turn.groupContext && !turn.groupContext.senderIdUnmentionable && !turn.user.startsWith("$:")
					? turn.user
					: undefined,
			),
			preserveRawInput: shouldPreserveRawInput(turn.text),
		};
	}

	/**
	 * The turn-dynamic context: the channel capsule (returned) plus, recorded on `turn`, the task
	 * digest and the first-turn memory bootstrap. A raw-passthrough input (a slash command) gets none.
	 */
	async gatherTurnContext(
		preserveRawInput: boolean,
		turn: TurnProgress,
		groupContext?: GroupTurnContext,
	): Promise<string> {
		if (preserveRawInput) return "";
		// Channel facts are turn-dynamic by design, but repeating an identical capsule on every
		// consecutive turn wastes input tokens. Omit it when unchanged and no group hint applies;
		// first turns, post-compaction turns, and desk/cwd changes always emit it.
		const channelLabel = this.deps.describeChannel?.(this.channelId);
		const fingerprint = deskTurnContextFingerprint(this.conversation, channelLabel, this.workspaceDir);
		const unchanged = !groupContext && this.host.lastCommittedTurnContextFingerprint === fingerprint;
		const channelCapsuleText = unchanged
			? ""
			: renderDeskTurnContext(this.conversation, channelLabel, this.workspaceDir, groupContext);
		if (!unchanged) {
			turn.turnContextFingerprint = fingerprint;
		}

		// The task digest reads the whole tasks/ directory and depends on nothing the memory
		// bootstrap below produces, so it runs alongside it rather than queuing behind it.
		// Settled into a result object rather than left as a bare promise: if the bootstrap
		// throws first we would otherwise leave a rejection unobserved, which Node's default
		// policy turns into a process exit. Rethrown at the await, so a digest failure still
		// fails the turn exactly as it did when this ran inline. A task step gets none: its
		// brief already carries its own task, and the desk's other tasks are noise there.
		const taskDigestPromise = (
			this.host.tasksEnabled && this.deps.profile.kind !== "task"
				? buildTaskDigestForTurn(this.deskDir, this.channelId)
				: Promise.resolve("")
		).then(
			(text) => ({ text }) as { text: string; error?: never },
			(error: unknown) => ({ error }) as { text?: never; error: unknown },
		);

		await this.prepareMemoryBootstrap(turn);

		const taskDigestResult = await taskDigestPromise;
		if (taskDigestResult.error !== undefined) {
			throw taskDigestResult.error;
		}
		const rawTaskDigest = taskDigestResult.text ?? "";
		const hasWaitingForUser = rawTaskDigest.includes("· waiting for the user:");
		const digestUnchanged =
			rawTaskDigest.length > 0 && !hasWaitingForUser && this.isTaskDigestCommitted(rawTaskDigest);
		turn.taskDigestText = digestUnchanged ? "" : rawTaskDigest;
		turn.omittedTaskDigestText = digestUnchanged ? rawTaskDigest : undefined;
		turn.taskDigestFingerprint = rawTaskDigest;
		return channelCapsuleText;
	}

	private isTaskDigestCommitted(fingerprint: string): boolean {
		const last = this.lastCommittedTaskDigest;
		if (!last) return false;
		return (
			last.session === this.host.session &&
			last.compactionRevision === this.host.compaction.revision &&
			this.host.lastCommittedTurnContextFingerprint !== undefined &&
			last.fingerprint === fingerprint
		);
	}

	private async prepareMemoryBootstrap(turn: TurnProgress): Promise<boolean> {
		if (turn.bootstrapPrepared || !this.host.firstTurnMemoryBootstrapPending) return false;
		turn.durableMemoryBootstrapText = await buildFirstTurnMemoryBootstrap(this.deskDir, this.workspaceDir);
		turn.bootstrapPrepared = true;
		return Boolean(turn.durableMemoryBootstrapText);
	}

	async preparePrompt(
		input: PreparedTurnInput,
		turn: TurnProgress,
		channelCapsule: string,
		taskContract?: TaskBrief["contract"],
	) {
		let restoredContract: string | undefined;
		let effectiveCapsule = channelCapsule;
		// Check the final projection after compaction. Rebudget when we attach missing context;
		// each source can be added at most once. Keep the task inputs and their receipts intact.
		while (true) {
			const assembled = assembleTurnPrompt({
				...input,
				channelCapsule: effectiveCapsule,
				durableMemoryBootstrap: turn.durableMemoryBootstrapText,
				taskDigest: turn.taskDigestText,
				taskContract: restoredContract,
			});
			turn.promptText = assembled.text;
			await this.maybeRunPreventiveCompactionForIncomingText(turn.promptText, turn.images.images.length);
			if (input.preserveRawInput) return assembled.stats;
			const addedMemory = await this.prepareMemoryBootstrap(turn);
			let addedCapsule = false;
			if (!effectiveCapsule && !this.host.lastCommittedTurnContextFingerprint) {
				const channelLabel = this.deps.describeChannel?.(this.channelId);
				effectiveCapsule = renderDeskTurnContext(this.conversation, channelLabel, this.workspaceDir);
				turn.turnContextFingerprint = deskTurnContextFingerprint(
					this.conversation,
					channelLabel,
					this.workspaceDir,
				);
				addedCapsule = true;
			}
			let addedTaskDigest = false;
			if (
				!turn.taskDigestText &&
				turn.omittedTaskDigestText &&
				!this.isTaskDigestCommitted(turn.omittedTaskDigestText)
			) {
				turn.taskDigestText = turn.omittedTaskDigestText;
				turn.omittedTaskDigestText = undefined;
				addedTaskDigest = true;
			}
			if (
				!restoredContract &&
				taskContract &&
				!this.host.contextIncludes((text) => text.includes(taskContract.tag))
			) {
				restoredContract = clipUserInput(taskContract.text, MAX_USER_MESSAGE_CHARS, taskContract.path);
				continue;
			}
			if (!addedMemory && !addedCapsule && !addedTaskDigest) return assembled.stats;
		}
	}

	/** Inbound images for the current model, with a notice to the user for each one that was left out. */
	async prepareTurnImages(turn: TurnInfo, ctx: TurnOutput): Promise<PreparedInboundImages> {
		const prepared = await prepareInboundImages(turn.images, this.session.model ?? this.models.activeModel);
		for (const notice of prepared.notices) {
			ctx.emit({ type: "commentary", level: "notice", text: notice });
		}
		return prepared;
	}

	/** The seams `runPromptWithFallback` drives: submit the prompt, observe/reset the error, switch model. */
	buildFallbackDeps(info: TurnInfo, ctx: TurnOutput, turn: TurnProgress, ownTurn: TurnHandle): FallbackRunDeps {
		let attempt: SessionRetryAttempt | undefined;
		const canRetry = () =>
			!this.deps.isRetired() &&
			this.turnState.current() === ownTurn &&
			!ownTurn.stopRequested &&
			(!attempt || this.host.session === attempt.session);
		const imported = Boolean(info.context?.messages.length);
		const submit = async (session: AgentSession, text: string) => {
			const revision = this.host.compaction.revision;
			const promptText =
				turn.images.dimensionNotes.length > 0 ? `${text}\n\n${turn.images.dimensionNotes.join("\n")}` : text;
			const prompt = () =>
				session.prompt(promptText, turn.images.images.length > 0 ? { images: turn.images.images } : undefined);
			if (imported && info.context) {
				this.runState.userMessagesStarted = 1;
				await this.host.promptContext(info.context);
			} else if (info.context) await this.host.promptContext(info.context, prompt);
			else await prompt();
			turn.promptSubmitted = true;
			if (revision === this.host.compaction.revision) {
				if (turn.bootstrapPrepared) this.host.firstTurnMemoryBootstrapPending = false;
				if (turn.turnContextFingerprint)
					this.host.lastCommittedTurnContextFingerprint = turn.turnContextFingerprint;
				if (turn.taskDigestFingerprint !== undefined) {
					this.lastCommittedTaskDigest = turn.taskDigestFingerprint
						? {
								session,
								compactionRevision: revision,
								fingerprint: turn.taskDigestFingerprint,
							}
						: undefined;
				}
			}
		};
		return {
			prompt: async (text) => {
				try {
					await this.host.runPrompt(async () => {
						if (!canRetry()) return;
						if (imported && info.context) this.host.importContext(info.context);
						attempt = new SessionRetryAttempt(this.session, imported);
						await submit(attempt.session, text);
					});
				} catch (err) {
					this.runState.stopReason = "error";
					this.runState.errorMessage = errorMessage(err);
					log.logEvent("warn", "agent.turn.attempt_failed", "Turn attempt failed", {
						ctx: this.runState.logCtx ?? { channelId: this.channelId },
						fields: { error: this.runState.errorMessage },
					});
				}
			},
			getRunError: () => ({
				stopReason: this.runState.stopReason,
				errorMessage: this.runState.errorMessage,
			}),
			resetRunError: () => {
				this.runState.stopReason = "stop";
				this.runState.errorMessage = undefined;
				this.runState.finalOutcome = { kind: "none" };
				// The retried prompt is this turn's first user message again, not an injected one.
				this.runState.userMessagesStarted = 0;
				this.runState.lastCompactionError = undefined;
			},
			canRetry,
			prepareRetry: () => {
				const captured = attempt;
				const classified = captured?.prepare();
				if (!captured || !classified || !canRetry()) return null;
				return {
					kind: classified.kind,
					run: (text, onReady) =>
						this.host.runPrompt(async () => {
							if (!canRetry()) return "stale";
							try {
								if (!captured.omitFailedContext()) return "stale";
							} catch (error) {
								throw this.host.markContextFault(captured.session, error);
							}
							if (!canRetry()) return "stale";
							onReady();
							await submit(captured.session, text);
							return "attempted";
						}),
				};
			},
			getCurrentModelRef: () => formatModelReference(this.session.model ?? this.models.activeModel),
			resolveFallbackModel: () => this.models.resolveFallbackModel(),
			setModel: async (model) => {
				await this.models.setModelWithThinkingPreservation(model);
				if (!canRetry()) return;
				// The fallback model's vision support can differ from the one this turn started
				// on; re-resolve against it rather than resend whatever was prepared for the
				// model that just failed.
				turn.images = await this.prepareTurnImages(info, ctx);
			},
			notifySwitch: (from, to, errorSummary) => {
				turn.fallbackTargetRef = to;
				if (this.runState.logCtx) {
					log.logModelFallback(this.runState.logCtx, from, to, errorSummary);
				}
				ctx.emit({ type: "commentary", level: "warning", text: renderFallbackSwitch(from, to, errorSummary) });
			},
			markPrimaryFailed: () => {
				this.models.markPrimaryFailed();
			},
		};
	}

	/**
	 * Single source of truth for the busy-message window: steer is accepted while
	 * the prompt is being assembled ("preparing") or while the agent loop is
	 * actually streaming. Re-asserted after every await because the turn can end
	 * while this call was suspended.
	 */
	private assertBusyWindowOpen(): void {
		if (this.turnState.phase() === "preparing") {
			return;
		}
		if (this.turnState.phase() === "streaming" && this.session.isStreaming) {
			return;
		}
		throw new Error("No task is currently running.");
	}

	async queueBusyMessage(
		text: string,
		userName?: string,
		images?: InboundImage[],
		scope?: TaskSteerScope,
		humanSteer?: HumanSteerOptions,
	): Promise<"queued" | "stale"> {
		if (scope && !this.acceptsScope(scope)) return "stale";
		this.assertBusyWindowOpen();

		await this.host.ensureSessionReady();

		const oversized = text.replace(/\r/g, "").trim().length > MAX_USER_MESSAGE_CHARS;
		const oversizedPath = oversized ? await persistOversizedInput(this.deskDir, this.channelId, text) : undefined;
		const clippedText = clipUserInput(text, MAX_USER_MESSAGE_CHARS, oversizedPath);
		if (oversized) {
			log.logWarn("agent.input.clipped", "Queued message clipped", {
				channelId: this.channelId,
				fields: { limitChars: MAX_USER_MESSAGE_CHARS },
			});
		}
		const queuedMessage = formatUserMessage(clippedText, userName);
		const preparedImages = await prepareInboundImages(images, this.session.model ?? this.models.activeModel);
		for (const notice of preparedImages.notices) {
			this.runState.ctx?.emit({ type: "commentary", level: "notice", text: notice });
		}
		const steerMessage =
			preparedImages.dimensionNotes.length > 0
				? `${queuedMessage}\n\n${preparedImages.dimensionNotes.join("\n")}`
				: queuedMessage;

		if (scope && !this.acceptsScope(scope)) return "stale";
		this.assertBusyWindowOpen();

		const queueMessage = async () => {
			if (scope && !this.acceptsScope(scope)) return "stale" as const;
			this.assertBusyWindowOpen();
			const message = {
				role: "user" as const,
				content: [{ type: "text" as const, text: steerMessage }, ...preparedImages.images],
				timestamp: Date.now(),
			};
			if (scope) {
				// Runtime task inputs are already prepared, rather than interactive commands.
				// AgentSession.steer awaits input extensions; the public synchronous primitive
				// keeps the final scope check adjacent to actual submission, including on stop.
				this.session.agent.steer(message);
				return "queued" as const;
			}
			// Human steering messages are already wrapped in `<user_message>` with prepared images;
			// submitting the exact message object via `agent.steer` lets `session-events.ts` correlate
			// `ref` by WeakMap identity and lets turn settlement preserve unapplied human steers when
			// purging unconsumed internal wakes.
			if (humanSteer?.ref !== undefined) {
				tagHumanSteerMessage(message, humanSteer.ref);
			}
			this.runState.queuedHumanSteers.push({
				message,
				ref: humanSteer?.ref,
				onUnapplied: humanSteer?.onUnapplied,
			});
			this.session.agent.steer(message);
			return "queued" as const;
		};

		return this.host.runPrompt(queueMessage);
	}

	private acceptsScope(scope: TaskSteerScope): boolean {
		if (this.deps.isRetired() || this.deps.profile.kind !== "task" || !scope.isCurrent()) return false;
		try {
			return this.deps.profile.session.seq() === scope.seq;
		} catch {
			return false;
		}
	}

	async maybeRunPreventiveCompactionForIncomingText(incomingText: string, imageCount = 0): Promise<void> {
		if (incomingText.trimStart().startsWith("/")) return;
		await this.host.compaction.beforePrompt(estimateIncomingMessageTokens(incomingText, imageCount));
	}
}
