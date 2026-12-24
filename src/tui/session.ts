/**
 * One terminal conversation as a Web API client: a WebSocket carrying
 * `response.create` and `response.steer`, the events drawn by `render.ts` (with isolated
 * rendering for concurrent control commands), recent-history replay on resume, and — while
 * idle — a poll of the conversation's items so what the server says on its own (a finished
 * background job, a task report) shows up.
 *
 * Ctrl-C and `/stop` close the connection, which the API defines as cancelling what it was
 * running; a fresh one is opened for the next message. This file knows the shapes of the
 * connection and the items API only through `SessionLink`, so tests drive it with a fake.
 */
import {
	formatFollowupQueued,
	formatNoRunningTurn,
	formatSteerQueued,
	isKnownCommandName,
	slashCommandName,
} from "../commands/catalog.js";
import * as log from "../log.js";
import { errorMessage } from "../shared/text-utils.js";
import { bold, dim } from "./colors.js";
import { interpret } from "./commands.js";
import type { Frontend, ProgramState, TranscriptRenderer } from "./frontend.js";
import { type DeliveryTraits, EventRenderer, type StreamEvent, type TuiResponseMode, traitsOf } from "./render.js";

/** How often an idle terminal asks the server for items it did not start. */
export const TUI_POLL_INTERVAL_MS = 3000;

const CONTROL_STREAM = "control";
const HISTORY_FETCH_LIMIT = 12;
const HISTORY_MAX_MESSAGES = 6;
const HISTORY_MAX_CHARS = 500;

export interface Connection {
	send(event: Record<string, unknown>): void;
	close(): void;
}

export interface ConversationItem {
	id: string;
	type: string;
	role?: string;
	phase?: string;
	content?: Array<{ type?: string; text?: string }>;
}

/** Everything the session needs from the server. */
export interface SessionLink {
	conversationId: string;
	/** Open a connection; `onEvent` gets every server event, `onClose` fires when it ends. */
	connect(
		onEvent: (event: StreamEvent & Record<string, unknown>) => void,
		onClose: () => void,
		onError?: (error: unknown) => void,
	): Connection;
	/** Items after `after` (all of them when absent), oldest first. */
	listItems(after: string | undefined): Promise<ConversationItem[]>;
	/** Most recent `limit` items, oldest first (used to replay context when resuming a conversation). */
	recentItems?(limit: number): Promise<ConversationItem[]>;
	/** The conversation's newest item, without reading the rest. */
	lastItemId(): Promise<string | undefined>;
	/**
	 * Whether the runtime is still there to connect to. A terminal may be using a runtime another
	 * terminal embedded (no daemon); that one exiting takes the runtime with it.
	 */
	reachable(): boolean;
}

export interface SessionOptions {
	link: SessionLink;
	frontend: Frontend;
	traits: DeliveryTraits;
	/** Shown in the status line and default welcome banner. */
	label: string;
	/** Optional custom welcome banner lines (replaces the default minimal banner). */
	bannerLines?: string[];
	/** Replay recent messages when resuming an existing conversation. */
	replayHistory?: boolean;
	/** Re-read active desk/cwd label after a `/desk` command completes. */
	refreshContext?: () => Promise<string | undefined>;
	/** What the server said while the conversation was being set up (e.g. `/desk bind`'s reply). */
	notices?: string[];
	pollIntervalMs?: number;
}

function itemText(item: ConversationItem): string {
	return (item.content ?? [])
		.map((part) => part.text ?? "")
		.join("")
		.trim();
}

function compactHistoryText(text: string): string {
	const chars = Array.from(text);
	if (chars.length <= HISTORY_MAX_CHARS) return text;
	return `${chars
		.slice(0, HISTORY_MAX_CHARS - 1)
		.join("")
		.trimEnd()}…\n\n*（历史内容已折叠）*`;
}

export class TuiSession {
	private readonly mainRenderer: EventRenderer;
	private readonly controlRenderer: EventRenderer;
	private responseMode: TuiResponseMode;
	private label: string;
	private connection: Connection | undefined;
	/**
	 * Which connection the callbacks belong to. Closing a connection is asynchronous, so a stale
	 * connection's last events and its `close` can arrive after a new one is already running.
	 */
	private connectionId = 0;
	/** Items the stream already showed, so the items poll does not show them a second time. */
	private readonly shown = new Set<string>();
	/** Creates sent but not yet announced by the server. */
	private unacked = 0;
	/** Responses running now. */
	private active = 0;
	/** Steers the server accepted whose successor response has not been announced yet. */
	private awaitingSuccessors = 0;
	private readonly followups: string[] = [];
	private cursor: string | undefined;
	private polling = false;
	private generation = 0;
	private pendingDeskRefresh = false;
	private exitArmed = false;
	private runtimeGoneReported = false;
	private exiting = false;
	private restingProgramState: { state: ProgramState; message?: string } = { state: "idle" };
	private timer: NodeJS.Timeout | undefined;
	private exitResolve!: () => void;
	private readonly exited = new Promise<void>((resolve) => {
		this.exitResolve = resolve;
	});

	constructor(private readonly options: SessionOptions) {
		this.label = options.label;
		this.responseMode = options.traits.progressStyle === "none" ? "final" : "progress";
		this.mainRenderer = new EventRenderer(options.frontend, options.traits);
		// Control commands (e.g. `/status` mid-turn) use a dedicated renderer so they never touch
		// the main turn's `answered` flag, streaming preview, progress lines, or activity spinner.
		const controlOut: TranscriptRenderer = {
			appendProgress: () => undefined,
			showFinal: (markdown) => {
				if (options.frontend.showControlReply) options.frontend.showControlReply(markdown);
				else options.frontend.showFinal(markdown);
			},
			showNotice: (text) => options.frontend.showNotice(text),
			clearProgress: () => undefined,
			setWorking: () => undefined,
		};
		this.controlRenderer = new EventRenderer(controlOut, { progressStyle: "none", finalDelivery: "final" });
	}

	get busy(): boolean {
		return this.unacked > 0 || this.active > 0 || this.awaitingSuccessors > 0;
	}

	/** Interactive mode: wire input, optionally replay recent history, run initial prompt, resolve on exit. */
	async startInteractive(initialPrompt?: string): Promise<void> {
		const { frontend } = this.options;
		const replayed = this.options.replayHistory ? await this.loadRecentItems() : undefined;
		this.cursor = replayed !== undefined ? replayed.at(-1)?.id : await this.lastItemId();

		frontend.start({
			onSubmit: (text) => this.submit(text),
			onInterrupt: () => this.interrupt(),
			onInputCleared: () => {
				this.exitArmed = false;
			},
			onToggleProgress: () => this.toggleResponseMode(),
			onEof: () => this.exit(),
		});
		const banner = this.options.bannerLines
			? this.options.bannerLines.join("\n")
			: [
					`${bold("pipiclaw")} ${dim("· 轻量终端控制台")}`,
					dim(this.label),
					dim("输入消息开始；/help 查看命令。"),
				].join("\n");
		frontend.showBanner(banner);
		if (replayed && replayed.length > 0) {
			this.renderHistoryReplay(replayed);
		}
		for (const notice of this.options.notices ?? []) frontend.showFinal(notice);
		this.updateStatus();
		const poll = this.options.pollIntervalMs ?? TUI_POLL_INTERVAL_MS;
		this.timer = setInterval(() => void this.pollItems(), poll);
		this.timer.unref?.();
		if (initialPrompt?.trim()) this.submit(initialPrompt);
		return this.exited;
	}

	submit(text: string): void {
		if (this.exiting) return;
		// Any submitted line disarms a pending "press Ctrl-C again to exit".
		this.exitArmed = false;
		const intent = interpret(text);
		switch (intent.kind) {
			case "noop":
				if (intent.hint) this.options.frontend.showNotice(intent.hint);
				return;
			case "clear":
				this.options.frontend.clearScreen?.();
				return;
			case "exit":
				this.exit();
				return;
			case "stop":
				if (this.busy) this.stop();
				else this.options.frontend.showNotice(formatNoRunningTurn("stop"));
				return;
			case "followup":
				if (this.busy) {
					this.followups.push(intent.text);
					this.options.frontend.showNotice(formatFollowupQueued());
					this.updateStatus();
				} else {
					this.create(intent.text);
				}
				return;
			case "steer":
				if (this.busy) this.steer(intent.text);
				else this.create(intent.text);
				return;
			case "send":
				// While a turn runs, a message steers it; a command goes to the server, which says
				// whether it may run now.
				if (this.busy && slashCommandName(intent.text) === null) this.steer(intent.text);
				else this.create(intent.text);
				return;
		}
	}

	// ---- sending ---------------------------------------------------------------------------

	private ensureConnection(): Connection {
		if (this.runtimeGoneReported && this.options.link.reachable()) {
			this.runtimeGoneReported = false;
		}
		if (!this.connection) {
			const id = ++this.connectionId;
			this.connection = this.options.link.connect(
				(event) => {
					if (id === this.connectionId) this.onEvent(event);
				},
				() => {
					if (id === this.connectionId) this.onClose();
				},
				() => {
					if (id === this.connectionId) this.onError();
				},
			);
		}
		return this.connection;
	}

	private create(text: string): void {
		this.generation++;
		this.unacked++;
		const cmdName = slashCommandName(text);
		// Route only known built-in / session commands to the isolated control stream. `/skill:<name>`
		// and prompt templates execute full LLM turns and must stay on the main stream for streaming,
		// progress, steering, and OSC status transitions.
		const isControlCommand = cmdName !== null && isKnownCommandName(cmdName);
		if (cmdName === "desk") this.pendingDeskRefresh = true;
		this.ensureConnection().send({
			type: "response.create",
			model: "pipiclaw",
			conversation: this.options.link.conversationId,
			input: text,
			// The connection runs the requests of one stream in order, so a command typed while a turn
			// runs gets its own stream: the server decides whether it may run now, without waiting.
			...(isControlCommand ? { stream_id: CONTROL_STREAM } : {}),
		});
		this.afterStateChange();
	}

	private lastSteerTarget: string | undefined;

	private steer(text: string): void {
		const target = this.lastSteerTarget;
		if (!target) {
			// The running response has not been announced yet: it cannot be steered, so wait for it.
			this.followups.push(text);
			this.options.frontend.showNotice(formatFollowupQueued());
			this.updateStatus();
			return;
		}
		this.ensureConnection().send({ type: "response.steer", previous_response_id: target, input: text });
	}

	private stop(): void {
		const connection = this.connection;
		const target = this.lastSteerTarget;
		this.connection = undefined;
		this.connectionId++;
		this.resetCounters();
		this.followups.length = 0;
		connection?.send({ type: "response.cancel", ...(target ? { response_id: target } : {}) });
		connection?.close();
		this.restingProgramState = { state: "idle" };
		this.options.frontend.showNotice("已停止。");
		this.afterStateChange();
	}

	private resetCounters(): void {
		this.unacked = 0;
		this.active = 0;
		this.awaitingSuccessors = 0;
		this.lastSteerTarget = undefined;
	}

	// ---- events ----------------------------------------------------------------------------

	private onEvent(event: StreamEvent & Record<string, unknown>): void {
		const errorCode = (event.error as { code?: string } | undefined)?.code;
		if (event.type === "error" && errorCode === "websocket_connection_limit_reached" && !this.busy) {
			return;
		}
		// A command typed mid-turn runs on its own stream: it has its own renderer so it never
		// interferes with the main turn's live streaming or progress state.
		const control = event.stream_id === CONTROL_STREAM;
		(control ? this.controlRenderer : this.mainRenderer).handle(event);
		if (event.type === "response.output_item.done" && event.item?.id) this.shown.add(event.item.id);
		switch (event.type) {
			case "response.created": {
				const id = (event.response as { id?: string } | undefined)?.id;
				if (!control && this.awaitingSuccessors > 0) this.awaitingSuccessors--;
				else if (this.unacked > 0) this.unacked--;
				this.active++;
				if (!control) this.lastSteerTarget = id;
				break;
			}
			case "response.steer.accepted":
				this.awaitingSuccessors++;
				this.options.frontend.showNotice(formatSteerQueued(false));
				break;
			case "response.steer.failed":
				this.options.frontend.showNotice(
					`${(event.error as { message?: string } | undefined)?.message ?? "无法插入这条消息。"}`,
				);
				break;
			case "response.completed":
				if (this.active > 0) this.active--;
				if ((event.response as { id?: string } | undefined)?.id === this.lastSteerTarget) {
					this.lastSteerTarget = undefined;
				}
				if (!control) this.restingProgramState = { state: "done" };
				if (control && this.pendingDeskRefresh) {
					this.pendingDeskRefresh = false;
					void this.refreshLabel();
				}
				break;
			case "response.failed": {
				if (this.active > 0) this.active--;
				if ((event.response as { id?: string } | undefined)?.id === this.lastSteerTarget) {
					this.lastSteerTarget = undefined;
				}
				if (control && this.pendingDeskRefresh) this.pendingDeskRefresh = false;
				const errMsg = (event.response as { error?: { message?: string } } | undefined)?.error?.message;
				if (!control) this.restingProgramState = { state: "error", ...(errMsg ? { message: errMsg } : {}) };
				break;
			}
			case "response.incomplete":
				if (this.active > 0) this.active--;
				if ((event.response as { id?: string } | undefined)?.id === this.lastSteerTarget) {
					this.lastSteerTarget = undefined;
				}
				if (control && this.pendingDeskRefresh) this.pendingDeskRefresh = false;
				if (!control) this.restingProgramState = { state: "idle" };
				break;
			case "error":
				// A create the server refused was never announced. An `error` inside a response's stream
				// (it carries a sequence number) is followed by that response's own `response.failed`.
				if (event.sequence_number === undefined && this.unacked > 0) this.unacked--;
				break;
		}
		this.afterStateChange();
	}

	private onError(): void {
		if (!this.reportIfRuntimeGone() && this.busy) {
			this.options.frontend.showNotice("✕ 连接出现异常，请稍后重试。");
		}
	}

	private onClose(): void {
		// The server ended the connection (or it dropped): whatever was running is over.
		this.connection = undefined;
		if (!this.reportIfRuntimeGone() && this.busy) this.options.frontend.showNotice("连接已断开。");
		this.resetCounters();
		this.afterStateChange();
	}

	/** Say once that the runtime is gone, with what to do; whether it is. */
	private reportIfRuntimeGone(): boolean {
		if (this.options.link.reachable()) return false;
		if (!this.runtimeGoneReported) {
			this.runtimeGoneReported = true;
			this.options.frontend.showNotice(
				"⚠️ 运行时已关闭（若为后台服务重启，恢复后可继续输入；若为内嵌运行，按两次 Ctrl-C 退出后重新运行 `pipiclaw tui`）。",
			);
		}
		return true;
	}

	private afterStateChange(): void {
		const { frontend } = this.options;
		frontend.setBusy(this.busy);
		if (this.busy) frontend.setProgramState?.("working");
		else frontend.setProgramState?.(this.restingProgramState.state, this.restingProgramState.message);
		this.updateStatus();
		if (!this.busy && !this.exiting) {
			const next = this.followups.shift();
			if (next !== undefined) {
				this.create(next);
				return;
			}
			void this.pollItems();
		}
	}

	// ---- history replay & dynamic context --------------------------------------------------

	private async loadRecentItems(): Promise<ConversationItem[] | undefined> {
		if (!this.options.link.recentItems) return undefined;
		try {
			return await this.options.link.recentItems(HISTORY_FETCH_LIMIT);
		} catch (error) {
			log.logWarn("tui.history.load_failed", "Could not load recent conversation items", {
				reason: errorMessage(error),
			});
			return undefined;
		}
	}

	private renderHistoryReplay(items: ConversationItem[]): void {
		const visible = items
			.filter(
				(item) =>
					item.type === "message" &&
					(item.role === "user" || (item.role === "assistant" && item.phase !== "commentary")) &&
					itemText(item).length > 0,
			)
			.slice(-HISTORY_MAX_MESSAGES);
		if (visible.length === 0) return;

		const { frontend } = this.options;
		for (const item of visible) {
			const text = compactHistoryText(itemText(item));
			if (item.role === "user") {
				if (frontend.showUser) frontend.showUser(text);
				else frontend.showNotice(`› ${text}`);
			} else {
				frontend.showFinal(text);
			}
		}
		if (frontend.showHistoryDivider) {
			frontend.showHistoryDivider("以上为上次对话 · 输入 /new 开启新会话");
		} else {
			frontend.showNotice("── 以上为上次对话 · 输入 /new 开启新会话 ──");
		}
	}

	private async refreshLabel(): Promise<void> {
		if (!this.options.refreshContext) return;
		try {
			const updated = await this.options.refreshContext();
			if (updated && updated !== this.label) {
				this.label = updated;
				this.updateStatus();
			}
		} catch (error) {
			log.logWarn("tui.context.refresh_failed", "Could not refresh desk status", { reason: errorMessage(error) });
		}
	}

	// ---- items the server produced on its own ----------------------------------------------

	private async lastItemId(): Promise<string | undefined> {
		try {
			return await this.options.link.lastItemId();
		} catch (error) {
			log.logWarn("tui.items.failed", "Could not read the conversation's items", { reason: errorMessage(error) });
			return undefined;
		}
	}

	private async pollItems(): Promise<void> {
		if (this.polling || this.busy || this.exiting) return;
		const reconnecting = this.runtimeGoneReported;
		if (reconnecting && !this.options.link.reachable()) return;
		this.polling = true;
		const generation = this.generation;
		try {
			const items = await this.options.link.listItems(this.cursor);
			if (reconnecting && this.runtimeGoneReported) {
				this.runtimeGoneReported = false;
				this.options.frontend.showNotice("✓ 已重新连接到后台服务。");
			}
			// A message sent meanwhile owns whatever arrived: it is shown by its own stream.
			if (generation !== this.generation || this.busy) return;
			for (const item of items) {
				this.cursor = item.id;
				// What this terminal's own responses said was drawn by their streams.
				if (this.shown.delete(item.id)) continue;
				if (item.type === "message" && item.role === "assistant" && item.phase !== "commentary") {
					const text = (item.content ?? []).map((part) => part.text ?? "").join("");
					if (text.trim()) this.options.frontend.showFinal(text);
				}
			}
		} catch (error) {
			if (this.reportIfRuntimeGone()) return;
			log.logWarn("tui.poll.failed", "Polling the conversation failed", { reason: errorMessage(error) });
		} finally {
			this.polling = false;
		}
	}

	// ---- Ctrl-C and exit -------------------------------------------------------------------

	private interrupt(): void {
		if (this.busy) {
			this.stop();
			return;
		}
		// Idle: the first Ctrl-C arms the exit prompt, the next one exits (no time window — armed
		// until something is submitted or cleared). Mirrors the Node REPL.
		if (this.exitArmed) {
			this.exit();
			return;
		}
		this.exitArmed = true;
		this.options.frontend.showNotice("再按一次 Ctrl-C 退出。");
	}

	exit(): void {
		if (this.exiting) return;
		this.exiting = true;
		if (this.timer) clearInterval(this.timer);
		const connection = this.connection;
		this.connection = undefined;
		this.connectionId++;
		connection?.close();
		this.options.frontend.clearProgramResume?.();
		this.options.frontend.stop();
		this.exitResolve();
	}

	private toggleResponseMode(): void {
		this.responseMode = this.responseMode === "progress" ? "final" : "progress";
		this.mainRenderer.setTraits(traitsOf(this.responseMode));
		this.options.frontend.showNotice(
			this.responseMode === "final"
				? "已切换为仅显示最终回复（Ctrl-O 切回实时过程）。"
				: "已切换为显示实时过程（Ctrl-O 折叠过程）。",
		);
		this.updateStatus();
	}

	private updateStatus(): void {
		const state = this.busy ? "运行中" : "空闲";
		const modeSuffix = this.responseMode === "final" ? " · 仅最终回复" : "";
		const queueSuffix = this.followups.length > 0 ? ` · 排队 ${this.followups.length} 条` : "";
		this.options.frontend.setStatus(`${this.label} · ${state}${modeSuffix}${queueSuffix}`);
	}
}
