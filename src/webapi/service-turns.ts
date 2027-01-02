/**
 * `ChannelContext` adapters mapping runtime turn events onto Web API `LiveResponse` objects.
 */
import type { ChannelContext, TurnEvent, TurnOutcome } from "../channel/channel-context.js";
import type { TurnInfo } from "../channel/transport.js";
import { toApiUsage, toPipiclawTurnUsage } from "./response-record.js";
import type { LiveResponse } from "./response-state.js";
import type { ConversationRecord } from "./store.js";

export interface ResponseTurnHost {
	recordContinuation(live: LiveResponse, outcome: TurnOutcome): void;
	splitForSteer(current: LiveResponse, ref?: string): LiveResponse | undefined;
	getConversation(id: string): ConversationRecord | undefined;
	openSyntheticLive(conversation: ConversationRecord): LiveResponse;
	finishSyntheticLive(live: LiveResponse, outcome: TurnOutcome): void;
}

/** A turn that answers a request: its events become the response's items. */
export class ResponseTurn implements ChannelContext {
	constructor(
		private readonly host: ResponseTurnHost,
		private current: LiveResponse,
		private readonly quiet: boolean,
	) {}

	emit(event: TurnEvent): void {
		const live = this.current;
		switch (event.type) {
			case "tool.start":
				if (!this.quiet) live.beginToolCall(event.callId, event.tool, event.args);
				return;
			case "tool.end":
				if (!this.quiet)
					live.endToolCall(event.callId, event.ok, event.output, event.failure, event.diff, event.privateInput);
				return;
			case "reasoning.delta":
				if (!this.quiet) live.appendReasoning(event.delta);
				return;
			case "reasoning":
				if (!this.quiet) live.addReasoning(event.text);
				return;
			case "text.delta":
				if (!this.quiet) live.appendText(event.delta);
				return;
			case "commentary":
				if (!this.quiet) live.addMessage("commentary", event.text, event.level);
				return;
			case "answer":
				live.addMessage("final_answer", event.text);
				return;
			case "steer.applied": {
				const successor = this.host.splitForSteer(live, event.ref);
				if (successor) this.current = successor;
				return;
			}
			case "tool.update":
				return;
			case "compaction":
				if (!this.quiet && event.phase === "start") {
					live.addMessage("commentary", "⏳ 正在压缩上下文…", "notice");
				}
				return;
		}
	}

	async finish(outcome: TurnOutcome): Promise<void> {
		const live = this.current;
		this.host.recordContinuation(live, outcome);
		if (outcome.executionDesk) live.record.desk = outcome.executionDesk;
		const usage = toApiUsage(outcome.usage);
		const turnUsage = toPipiclawTurnUsage(outcome.usage);
		switch (outcome.kind) {
			case "completed":
			case "silent":
				live.complete(usage, turnUsage);
				return;
			case "failed":
				live.fail(outcome.message ?? "回合异常结束。", usage);
				return;
			case "cancelled":
				live.cancel();
				return;
		}
	}
}

/**
 * A wake's turn: no request behind it.
 * - For `awaited` wakes (job/delegation completions and inbound triggers), defers announcing a
 *   streaming `LiveResponse` until the first substantive visible event (`tool.*`, `text.delta`,
 *   `commentary`, `answer`) so a `[SILENT]` turn produces zero responses and zero SSE/WS noise
 *   while real follow-up streams live.
 * - For periodic background `EVENT` wakes, stays quiet and only emits a response on `answer`.
 */
export class SyntheticTurn implements ChannelContext {
	private readonly conversation: ConversationRecord | undefined;
	private live: LiveResponse | undefined;

	constructor(
		private readonly host: ResponseTurnHost,
		turn: TurnInfo,
		private readonly awaited: boolean,
	) {
		this.conversation = host.getConversation(turn.channelId.slice("webapi:".length));
	}

	private ensureOpen(): LiveResponse | undefined {
		if (!this.conversation) return undefined;
		this.live ??= this.host.openSyntheticLive(this.conversation);
		return this.live;
	}

	emit(event: TurnEvent): void {
		if (!this.awaited) {
			if (event.type === "answer") this.ensureOpen()?.addMessage("final_answer", event.text);
			return;
		}
		switch (event.type) {
			case "tool.start":
				this.ensureOpen()?.beginToolCall(event.callId, event.tool, event.args);
				return;
			case "tool.end":
				this.ensureOpen()?.endToolCall(
					event.callId,
					event.ok,
					event.output,
					event.failure,
					event.diff,
					event.privateInput,
				);
				return;
			case "text.delta":
				this.ensureOpen()?.appendText(event.delta);
				return;
			case "commentary":
				this.ensureOpen()?.addMessage("commentary", event.text, event.level);
				return;
			case "answer":
				this.ensureOpen()?.addMessage("final_answer", event.text);
				return;
			case "reasoning.delta":
				// Defer reasoning until substantive visible work has opened the response so a
				// think-then-[SILENT] wake stays completely silent on the wire.
				this.live?.appendReasoning(event.delta);
				return;
			case "reasoning":
				this.live?.addReasoning(event.text);
				return;
			case "steer.applied":
			case "tool.update":
			case "compaction":
				return;
		}
	}

	async finish(outcome: TurnOutcome): Promise<void> {
		if (!this.live) {
			if (outcome.kind === "failed" && outcome.message?.trim()) {
				const opened = this.ensureOpen();
				if (opened) this.host.finishSyntheticLive(opened, outcome);
			}
			return;
		}
		this.host.finishSyntheticLive(this.live, outcome);
	}
}
