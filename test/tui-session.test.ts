import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type ProgramStatus, resetCapabilitiesCache, setCapabilities, type Terminal } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { interpret } from "../src/tui/commands.js";
import type { Frontend, FrontendCallbacks } from "../src/tui/frontend.js";
import { PiTuiFrontend, resolveTuiMarkdownLink } from "../src/tui/pitui-frontend.js";
import { EventRenderer, traitsOf } from "../src/tui/render.js";
import { type Connection, type ConversationItem, type SessionLink, TuiSession } from "../src/tui/session.js";

class FakeFrontend implements Frontend {
	callbacks!: FrontendCallbacks;
	calls: Array<[string, string?]> = [];
	statuses: string[] = [];
	activities: Array<string | undefined> = [];
	start(callbacks: FrontendCallbacks): void {
		this.callbacks = callbacks;
	}
	showUser(text: string): void {
		this.calls.push(["user", text]);
	}
	showHistoryDivider(text: string): void {
		this.calls.push(["divider", text]);
	}
	appendProgress(text: string): void {
		this.calls.push(["progress", text]);
	}
	streamText(delta: string): void {
		this.calls.push(["stream", delta]);
	}
	showFinal(text: string): void {
		this.calls.push(["final", text]);
	}
	showControlReply(text: string): void {
		this.calls.push(["control", text]);
	}
	showNotice(text: string): void {
		this.calls.push(["notice", text]);
	}
	clearProgress(): void {
		this.calls.push(["clear"]);
	}
	clearScreen(): void {
		this.calls.push(["clearScreen"]);
	}
	setWorking(): void {}
	setActivity(text: string | undefined): void {
		this.activities.push(text);
	}
	setStatus(text: string): void {
		this.statuses.push(text);
	}
	setBusy(): void {}
	showBanner(): void {}
	stop(): void {
		this.calls.push(["stop"]);
	}
}

function fakeLink(items: () => ConversationItem[] = () => []) {
	const sent: Array<Record<string, unknown>> = [];
	const state = { closed: 0, reachable: true, onEvent: (_event: never) => {}, onClose: () => {} };
	const link: SessionLink = {
		conversationId: "conv_1",
		connect(onEvent, onClose) {
			state.onEvent = onEvent as never;
			state.onClose = onClose;
			const connection: Connection = {
				send: (event) => void sent.push(event),
				close: () => void state.closed++,
			};
			return connection;
		},
		listItems: async (after) => {
			const all = items();
			const index = after ? all.findIndex((item) => item.id === after) : -1;
			return all.slice(index + 1);
		},
		recentItems: async (limit) => items().slice(-limit),
		lastItemId: async () => items().at(-1)?.id,
		reachable: () => state.reachable,
	};
	return { link, sent, state, emit: (event: Record<string, unknown>) => state.onEvent(event as never) };
}

const created = (id: string) => ({ type: "response.created", response: { id } });
const completed = (id: string) => ({ type: "response.completed", response: { id, status: "completed" } });

describe("terminal input", () => {
	it("keeps /stop, /steer, /followup, /clear and /exit local and sends everything else to the server", () => {
		expect(interpret("/exit")).toEqual({ kind: "exit" });
		expect(interpret("/clear")).toEqual({ kind: "clear" });
		expect(interpret("/stop")).toEqual({ kind: "stop" });
		expect(interpret("/steer 换个方向")).toEqual({ kind: "steer", text: "换个方向" });
		expect(interpret("/followup 之后再做")).toEqual({ kind: "followup", text: "之后再做" });
		expect(interpret("/steer").kind).toBe("noop");
		for (const text of ["你好", "/new", "/status", "/model fast", "/desk bind lab"]) {
			expect(interpret(text)).toEqual({ kind: "send", text });
		}
	});
});

describe("TuiSession", () => {
	let session: TuiSession | undefined;
	afterEach(() => {
		session?.exit();
		session = undefined;
	});

	async function open(
		link: SessionLink,
		frontend = new FakeFrontend(),
		extra: Partial<ConstructorParameters<typeof TuiSession>[0]> = {},
	) {
		session = new TuiSession({
			link,
			frontend,
			traits: traitsOf("progress"),
			label: "t",
			pollIntervalMs: 20,
			...extra,
		});
		void session.startInteractive();
		await vi.waitFor(() => expect(frontend.callbacks).toBeDefined());
		return { session, frontend };
	}

	it("steers a running turn, queues /followup behind it, and stops with a reconnect-able close", async () => {
		const { link, sent, state, emit } = fakeLink();
		const { session, frontend } = await open(link);

		session.submit("第一件事");
		expect(sent[0]).toMatchObject({ type: "response.create", conversation: "conv_1", input: "第一件事" });
		emit(created("resp_1"));
		expect(session.busy).toBe(true);

		session.submit("补充一点");
		expect(sent[1]).toMatchObject({ type: "response.steer", previous_response_id: "resp_1", input: "补充一点" });
		// A command is the server's to judge, not steered into the running turn as text.
		session.submit("/model fast");
		expect(sent[2]).toMatchObject({ type: "response.create", input: "/model fast", stream_id: "control" });
		session.submit("/followup 稍后");
		expect(sent).toHaveLength(3);
		expect(frontend.statuses.at(-1)).toContain("排队 1 条");
		session.submit("/clear");
		expect(frontend.calls).toContainEqual(["clearScreen"]);

		// Ctrl-O toggles progress display live between progress and final-only modes.
		frontend.callbacks.onToggleProgress?.();
		expect(frontend.statuses.at(-1)).toContain("仅最终回复");
		expect(frontend.calls.at(-1)).toEqual(["notice", expect.stringContaining("Ctrl-O")]);
		frontend.callbacks.onToggleProgress?.();
		expect(frontend.statuses.at(-1)).not.toContain("仅最终回复");

		// The turn ends: the queued /model create is still unanswered, so the session stays busy and
		// the follow-up waits; once everything is done, the follow-up goes out.
		emit(completed("resp_1"));
		expect(session.busy).toBe(true);
		emit(created("resp_2"));
		emit(completed("resp_2"));
		expect(sent[3]).toMatchObject({ type: "response.create", input: "稍后" });
		expect(session.busy).toBe(true);
		emit(created("resp_3"));
		emit(completed("resp_3"));
		expect(session.busy).toBe(false);

		// Stop closes the connection (the API's cancel) and forgets queued follow-ups.
		session.submit("又一件事");
		emit(created("resp_4"));
		session.submit("/followup 不会发送");
		const staleClose = state.onClose;
		session.submit("/stop");
		expect(sent.at(-1)).toMatchObject({ type: "response.cancel", response_id: "resp_4" });
		expect(state.closed).toBe(1);
		expect(session.busy).toBe(false);
		expect(frontend.calls).toContainEqual(["notice", "已停止。"]);
		session.submit("再来");
		expect(sent.at(-1)).toMatchObject({ input: "再来" });
		// The closed connection's late events must not touch the new one's state.
		staleClose();
		expect(session.busy).toBe(true);

		// The runtime went away under the live connection (another terminal embedded it and exited):
		// the user is told once how to recover, not left with a terminal that silently does nothing.
		state.reachable = false;
		state.onClose();
		session.submit("还在吗");
		state.onClose();
		const recover = frontend.calls.filter(([kind, text]) => kind === "notice" && text?.includes("pipiclaw tui"));
		expect(recover).toHaveLength(1);
		expect(session.busy).toBe(false);

		// Once the daemon socket comes back, polling clears the gone state and informs the user.
		state.reachable = true;
		await vi.waitFor(() =>
			expect(frontend.calls.some(([kind, text]) => kind === "notice" && text?.includes("已重新连接"))).toBe(true),
		);
	});

	it("isolates concurrent control commands from active streaming and refreshes desk status after /desk", async () => {
		const { link, sent, emit } = fakeLink();
		let currentLabel = "常驻服务 · 工位 default · ~/a";
		const { session, frontend } = await open(link, new FakeFrontend(), {
			label: currentLabel,
			refreshContext: async () => currentLabel,
		});
		session.submit("干活");
		emit(created("resp_1"));
		emit({ type: "response.output_text.delta", delta: "前半段" });

		// A mid-turn control command answers via showControlReply and must NOT mark the main turn answered.
		session.submit("/status");
		emit({ ...created("resp_cmd"), stream_id: "control" });
		emit({
			type: "response.output_item.done",
			stream_id: "control",
			item: { id: "cmd_1", type: "message", phase: "final_answer", content: [{ text: "状态正常" }] },
		});
		emit({ ...completed("resp_cmd"), stream_id: "control" });
		expect(frontend.calls).toContainEqual(["control", "状态正常"]);

		// Main turn deltas after `/status` continue streaming rather than being swallowed.
		emit({ type: "response.output_text.delta", delta: "后半段" });
		expect(frontend.calls.filter(([kind]) => kind === "stream")).toEqual([
			["stream", "前半段"],
			["stream", "后半段"],
		]);

		session.submit("改一下");
		expect(sent.at(-1)).toMatchObject({ type: "response.steer", previous_response_id: "resp_1" });
		emit({ type: "response.steer.accepted" });
		emit({
			type: "response.incomplete",
			response: { id: "resp_1", status: "incomplete", incomplete_details: { reason: "steered" } },
		});
		expect(session.busy).toBe(true);
		emit(created("resp_2"));
		expect(session.busy).toBe(true);
		emit(completed("resp_2"));
		expect(session.busy).toBe(false);

		// `/desk` completion refreshes the live status label.
		currentLabel = "常驻服务 · 工位 lab · ~/b";
		session.submit("/desk bind lab");
		emit({ ...created("resp_desk"), stream_id: "control" });
		emit({ ...completed("resp_desk"), stream_id: "control" });
		await vi.waitFor(() => expect(frontend.statuses.at(-1)).toContain("工位 lab"));

		// `/skill:<name>` runs a full LLM turn and must stay on the main stream, never `stream_id: "control"`.
		session.submit("/skill:review check this");
		expect(sent.at(-1)).toMatchObject({ type: "response.create", input: "/skill:review check this" });
		expect(sent.at(-1)?.stream_id).toBeUndefined();
	});

	it("shows what the server said on its own while idle, once, and not what its own turns said", async () => {
		const items: ConversationItem[] = [
			{ id: "old", type: "message", role: "assistant", phase: "final_answer", content: [{ text: "旧消息" }] },
		];
		const { link, emit } = fakeLink(() => items);
		const { session, frontend } = await open(link);
		const finals = () => frontend.calls.filter(([kind]) => kind === "final").map(([, text]) => text);
		expect(finals()).toEqual([]);

		items.push({
			id: "wake",
			type: "message",
			role: "assistant",
			phase: "final_answer",
			content: [{ text: "后台作业完成" }],
		});
		await vi.waitFor(() => expect(finals()).toEqual(["后台作业完成"]));
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(finals()).toEqual(["后台作业完成"]);

		// An answer to the terminal's own message arrives on its stream; the poll must not repeat it.
		session.submit("问个问题");
		emit(created("resp_1"));
		items.push({
			id: "mine",
			type: "message",
			role: "assistant",
			phase: "final_answer",
			content: [{ text: "我的回答" }],
		});
		emit({
			type: "response.output_item.done",
			item: {
				id: "mine",
				type: "message",
				phase: "final_answer",
				content: [{ type: "output_text", text: "我的回答" }],
			},
		});
		// A report that landed in the same window was not drawn by the stream: it must still show.
		items.push({
			id: "report",
			type: "message",
			role: "assistant",
			phase: "final_answer",
			content: [{ text: "委派完成" }],
		});
		emit(completed("resp_1"));
		await vi.waitFor(() => expect(finals()).toEqual(["后台作业完成", "我的回答", "委派完成"]));
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(finals()).toEqual(["后台作业完成", "我的回答", "委派完成"]);
	});

	it("replays recent visible user/assistant turns on resume with a divider and advances the poll cursor", async () => {
		const items: ConversationItem[] = [
			{ id: "u1", type: "message", role: "user", content: [{ text: "上次的问题" }] },
			{ id: "c1", type: "message", role: "assistant", phase: "commentary", content: [{ text: "中间提示" }] },
			{ id: "a1", type: "message", role: "assistant", phase: "final_answer", content: [{ text: "上次的回答" }] },
		];
		const { link } = fakeLink(() => items);
		const { frontend } = await open(link, new FakeFrontend(), { replayHistory: true });
		expect(frontend.calls).toEqual([
			["user", "上次的问题"],
			["final", "上次的回答"],
			["divider", "以上为上次对话 · 输入 /new 开启新会话"],
		]);
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect(frontend.calls.filter(([kind]) => kind === "final")).toEqual([["final", "上次的回答"]]);
	});
});

describe("EventRenderer", () => {
	it("handles progress/final modes, activity stages, compact reasoning, and deduplicated stream errors", () => {
		const run = (mode: Parameters<typeof traitsOf>[0]) => {
			const frontend = new FakeFrontend();
			const renderer = new EventRenderer(frontend, traitsOf(mode));
			renderer.handle({ type: "response.created" });
			renderer.handle({
				type: "response.output_item.added",
				item: { type: "mcp_call", name: "bash", arguments: '{"command":"ls"}' },
			});
			renderer.handle({
				type: "response.output_item.done",
				item: { type: "mcp_call", status: "failed", error: { content: "boom\nmore" }, pipiclaw_failure: "boom" },
			});
			renderer.handle({
				type: "response.output_item.done",
				item: { type: "reasoning", summary: [{ text: "思".repeat(200) }] },
			});
			renderer.handle({ type: "response.output_text.delta", delta: "答" });
			renderer.handle({ type: "response.output_text.delta", delta: "案" });
			renderer.handle({
				type: "response.output_item.done",
				item: { type: "message", phase: "final_answer", content: [{ text: "答案" }] },
			});
			renderer.handle({ type: "response.completed" });
			return { calls: frontend.calls, activities: frontend.activities };
		};
		const progress = run("progress");
		const progressLines = progress.calls.filter(([kind]) => kind === "progress").map(([, text]) => text ?? "");
		expect(progressLines).toHaveLength(3);
		expect(progressLines[2]).toMatch(/^✦ .+…$/);
		expect(Array.from(progressLines[2]!).length).toBeLessThanOrEqual(142);
		expect(progress.activities).toContain("思考中");
		expect(progress.activities).toContain("生成回复中");
		expect(progress.activities.at(-1)).toBeUndefined();
		expect(progress.calls.filter(([kind]) => kind === "stream")).toEqual([
			["stream", "答"],
			["stream", "案"],
		]);
		expect(progress.calls.filter(([kind]) => kind === "final")).toEqual([["final", "答案"]]);

		const finalOnly = run("final");
		expect(finalOnly.calls.filter(([kind]) => kind === "progress")).toEqual([]);
		expect(finalOnly.calls.filter(([kind]) => kind === "stream")).toEqual([]);
		expect(finalOnly.calls.filter(([kind]) => kind === "final")).toEqual([["final", "答案"]]);

		// Stream-internal `error` (with sequence_number) followed by `response.failed` renders once.
		const errFrontend = new FakeFrontend();
		const errRenderer = new EventRenderer(errFrontend, traitsOf("progress"));
		errRenderer.handle({ type: "error", sequence_number: 4, message: "upstream timeout" });
		errRenderer.handle({ type: "response.failed", response: { error: { message: "upstream timeout" } } });
		expect(errFrontend.calls.filter(([kind]) => kind === "notice")).toEqual([["notice", "✕ upstream timeout"]]);
		// Standalone rejection (without sequence_number) still renders.
		errRenderer.handle({ type: "error", error: { message: "bad request" } });
		expect(errFrontend.calls.filter(([kind]) => kind === "notice")).toEqual([
			["notice", "✕ upstream timeout"],
			["notice", "✕ bad request"],
		]);
	});
});

describe("PiTuiFrontend terminal protocols", () => {
	function fakeTerminal() {
		let onInput: ((data: string) => void) | undefined;
		const writes: string[] = [];
		const statuses: ProgramStatus[] = [];
		const counts = { start: 0, stop: 0 };
		const terminal: Terminal = {
			start(inputCb) {
				onInput = inputCb;
				counts.start++;
			},
			stop() {
				counts.stop++;
			},
			async drainInput() {},
			write(data: string) {
				writes.push(data);
			},
			get columns() {
				return 80;
			},
			get rows() {
				return 24;
			},
			get kittyProtocolActive() {
				return false;
			},
			moveBy() {},
			hideCursor() {},
			showCursor() {},
			clearLine() {},
			clearFromCursor() {},
			clearScreen() {},
			setTitle() {},
			setProgress() {},
			setProgramStatus(status: ProgramStatus) {
				statuses.push(status);
			},
		};
		return { terminal, writes, statuses, counts, sendInput: (data: string) => onInput?.(data) };
	}

	afterEach(() => vi.restoreAllMocks());

	it("reports deduplicated OSC 7501 statuses, manages OSC 7577 resume lifecycle, and suspends/resumes on Ctrl+Z", () => {
		const fake = fakeTerminal();
		const submitted: string[] = [];
		let interrupted = 0;
		let inputCleared = 0;
		let cleared = 0;
		const historyAdded: string[] = [];
		const frontend = new PiTuiFrontend({
			terminal: fake.terminal,
			history: ["earlier prompt"],
			onHistoryAdd: (text) => historyAdded.push(text),
			sessionTitle: "工位 default",
			programResume: {
				token: "secret-token",
				command: { argv: ["pipiclaw", "tui", "--desk", "default"], cwd: "/tmp" },
			},
		});

		frontend.start({
			onSubmit: (text) => submitted.push(text),
			onInterrupt: () => interrupted++,
			onInputCleared: () => inputCleared++,
			onClear: () => cleared++,
			onEof: () => {},
		});
		expect(fake.statuses).toEqual([{ state: "idle", app: "pipiclaw" }]);
		const osc7577 = () => fake.writes.filter((w) => w.startsWith("\x1b]7577;"));
		expect(osc7577()).toHaveLength(1);
		expect(osc7577()[0]).toContain("argv=");

		// Typing a draft and pressing Ctrl-C while idle clears the draft instead of firing onInterrupt.
		fake.sendInput("draft text");
		fake.sendInput("\x03");
		expect(inputCleared).toBe(1);
		expect(interrupted).toBe(0);
		// Pressing Ctrl-C on an empty draft fires onInterrupt.
		fake.sendInput("\x03");
		expect(interrupted).toBe(1);

		// Submitting adds to editor history, so Up arrow + Enter recalls and re-submits it.
		fake.sendInput("hello");
		fake.sendInput("\r");
		expect(submitted).toEqual(["hello"]);
		expect(historyAdded).toEqual(["hello"]);
		fake.sendInput("\x1b[A"); // Up arrow
		fake.sendInput("\r");
		expect(submitted).toEqual(["hello", "hello"]);

		// Ctrl-L clears the screen and notifies callback.
		fake.sendInput("\x0c");
		expect(cleared).toBe(1);

		// Working -> deduplicated -> done -> error
		frontend.setProgramState("working");
		frontend.setProgramState("working");
		frontend.setProgramState("done");
		frontend.setProgramState("error", "boom\nsecond line");
		expect(fake.statuses).toEqual([
			{ state: "idle", app: "pipiclaw" },
			{ state: "working", app: "pipiclaw", message: "工位 default" },
			{ state: "done", app: "pipiclaw", message: "工位 default" },
			{ state: "error", app: "pipiclaw", message: "boom" },
		]);

		// Ctrl+Z stops TUI, sends SIGTSTP, and SIGCONT restores + re-reports OSC 7577 and status.
		if (process.platform !== "win32") {
			const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
			fake.sendInput("\x1a");
			expect(fake.counts.stop).toBe(1);
			expect(killSpy).toHaveBeenCalledWith(0, "SIGTSTP");
			process.emit("SIGCONT");
			expect(fake.counts.start).toBe(2);
			expect(osc7577()).toHaveLength(2);
			expect(fake.statuses.at(-1)).toEqual({ state: "error", app: "pipiclaw", message: "boom" });
		}

		// Explicit quit clears OSC 7577; stop() alone resets OSC 7501 to idle.
		frontend.clearProgramResume();
		expect(osc7577().at(-1)).toContain("clear=1");
		frontend.stop();
		expect(fake.statuses.at(-1)).toEqual({ state: "idle", app: "pipiclaw" });
	});

	it("resolves local markdown file links against basePath and updates basePath via setSessionMeta", async () => {
		const dirA = mkdtempSync(join(tmpdir(), "pipiclaw-tui-link-a-"));
		const dirB = mkdtempSync(join(tmpdir(), "pipiclaw-tui-link-b-"));
		try {
			const fileA = join(dirA, "notes.md");
			const fileB = join(dirB, "target.ts");
			writeFileSync(fileA, "ok");
			writeFileSync(fileB, "export const x = 1;\n");

			expect(resolveTuiMarkdownLink("https://example.com/a", dirA)).toBe("https://example.com/a");
			expect(resolveTuiMarkdownLink("mailto:a@b.com", dirA)).toBe("mailto:a@b.com");
			expect(resolveTuiMarkdownLink("file:///tmp/a", dirA)).toBe("file:///tmp/a");
			expect(resolveTuiMarkdownLink("notes.md", dirA)).toBe(pathToFileURL(fileA).href);
			expect(resolveTuiMarkdownLink("target.ts:12:4", dirB)).toBe(pathToFileURL(fileB).href);
			expect(resolveTuiMarkdownLink("target.ts#L10-L20", dirB)).toBe(pathToFileURL(fileB).href);
			expect(resolveTuiMarkdownLink("missing.md", dirA)).toBeUndefined();
			expect(resolveTuiMarkdownLink("   ", dirA)).toBeUndefined();
			expect(resolveTuiMarkdownLink("~", dirA)).toBe(pathToFileURL(homedir()).href);

			// pi-tui only emits OSC 8 hyperlinks when the detected terminal supports them;
			// force capability on so CI/headless environments exercise the resolveLink path.
			setCapabilities({ images: null, trueColor: false, hyperlinks: true });
			const fake = fakeTerminal();
			const frontend = new PiTuiFrontend({ terminal: fake.terminal, basePath: dirA });
			frontend.start({ onSubmit: () => {}, onInterrupt: () => {}, onEof: () => {} });
			frontend.setSessionMeta?.({ basePath: dirB });
			frontend.showFinal("[open](target.ts:1)");
			await vi.waitFor(() => {
				const output = fake.writes.join("");
				expect(output).toContain(pathToFileURL(fileB).href);
			});
			frontend.stop();
		} finally {
			resetCapabilitiesCache();
			rmSync(dirA, { recursive: true, force: true });
			rmSync(dirB, { recursive: true, force: true });
		}
	});
});
