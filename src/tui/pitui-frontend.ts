/**
 * Rich pi-tui frontend: differential rendering, a scrolling transcript, a
 * truncated single-line status bar, a stage + elapsed-time working spinner,
 * and an editor with input history and slash-command autocomplete.
 *
 * Layout (top → bottom): transcript, status line, spinner, editor.
 *
 * Ctrl-C, Ctrl-D, Ctrl-L and Ctrl-Z are intercepted via a global input listener
 * (raw mode does not raise SIGINT). Two-stage exit lives in the session;
 * clearing a non-empty draft on idle Ctrl-C is handled directly here.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	CombinedAutocompleteProvider,
	type Component,
	Container,
	Editor,
	type EditorTheme,
	formatProgramResume,
	formatProgramResumeClear,
	Loader,
	Markdown,
	type MarkdownTheme,
	matchesKey,
	ProcessTerminal,
	type ProgramStatus,
	type SlashCommand,
	type Terminal,
	Text,
	TruncatedText,
	type TUI,
	TuiMainScreen,
} from "@earendil-works/pi-tui";
import { bold, cyan, dim, gray, green, italic, red, strikethrough, underline, yellow } from "./colors.js";
import type { Frontend, FrontendCallbacks, ProgramResumeConfig, ProgramState } from "./frontend.js";
import { highlightCode } from "./highlight.js";

const MARKDOWN_THEME: MarkdownTheme = {
	heading: (t) => bold(cyan(t)),
	link: (t) => underline(cyan(t)),
	linkUrl: (t) => dim(t),
	code: (t) => cyan(t),
	codeBlock: (t) => t,
	codeBlockBorder: (t) => gray(t),
	quote: (t) => dim(italic(t)),
	quoteBorder: (t) => gray(t),
	hr: (t) => gray(t),
	listBullet: (t) => cyan(t),
	bold: (t) => bold(t),
	italic: (t) => italic(t),
	strikethrough: (t) => strikethrough(t),
	underline: (t) => underline(t),
	highlightCode,
};

const EDITOR_THEME: EditorTheme = {
	borderColor: (t) => gray(t),
	selectList: {
		selectedPrefix: (t) => cyan(t),
		selectedText: (t) => bold(t),
		description: (t) => gray(t),
		scrollInfo: (t) => gray(t),
		noMatch: (t) => gray(t),
	},
};

export interface PiTuiFrontendOptions {
	/** Slash commands to offer in editor autocomplete. */
	commands?: SlashCommand[];
	/** Base path for the autocomplete provider (file completion is disabled). */
	basePath?: string;
	/** Persisted input history entries to seed into the editor (oldest first). */
	history?: string[];
	/** Called whenever the user submits a non-empty prompt so callers can persist history. */
	onHistoryAdd?: (text: string) => void;
	/** Short session title included in OSC 7501 working/done program status reports. */
	sessionTitle?: string;
	/** Authenticated OSC 7577 resume registration, present only when the terminal supplied a token. */
	programResume?: ProgramResumeConfig;
	/** Override terminal implementation (for deterministic unit tests). */
	terminal?: Terminal;
}

const PROGRAM_STATUS_APP = "pipiclaw";
const DEFAULT_ACTIVITY = "处理中";
const SPINNER_TICK_MS = 1000;

/**
 * Resolve a Markdown link href for terminal OSC 8 hyperlinks: keep http/https/mailto/file URLs,
 * and convert existing local file paths (stripping `:line[:col]` or `#L…` suffixes) to `file://`.
 */
export function resolveTuiMarkdownLink(href: string, basePath: string): string | undefined {
	const trimmed = href.trim();
	if (!trimmed) return undefined;
	if (/^(https?|mailto|file):/i.test(trimmed)) return trimmed;
	const filePath = trimmed.replace(/(:\d+(:\d+)?|#L\d+(-L?\d+)?)$/, "");
	if (!filePath) return undefined;
	const expanded =
		filePath === "~" ? homedir() : filePath.startsWith("~/") ? join(homedir(), filePath.slice(2)) : filePath;
	const absolutePath = resolve(basePath, expanded);
	return existsSync(absolutePath) ? pathToFileURL(absolutePath).href : undefined;
}

function firstLine(text: string | undefined): string | undefined {
	const line = text?.split(/\r?\n/, 1)[0]?.trim();
	return line || undefined;
}

function formatElapsedCompact(elapsedMs: number): string {
	const seconds = Math.floor(elapsedMs / 1000);
	if (seconds < 1) return "";
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	const rem = seconds % 60;
	return `${minutes}m${String(rem).padStart(2, "0")}s`;
}

function formatSpinnerMessage(activity: string | undefined, startedAt: number | undefined): string {
	const base = (activity?.trim() || DEFAULT_ACTIVITY).replace(/…+$/, "");
	const elapsed = startedAt !== undefined ? formatElapsedCompact(Date.now() - startedAt) : "";
	return elapsed ? `${base}… ${elapsed}` : `${base}…`;
}

function styleNotice(text: string): string {
	if (text.startsWith("✕")) return red(text);
	if (text.startsWith("⚠️")) return yellow(text);
	if (text.startsWith("✓")) return green(text);
	return gray(text);
}

export class PiTuiFrontend implements Frontend {
	private readonly terminal: Terminal;
	private readonly ui: TUI;
	private readonly transcript = new Container();
	private readonly statusContainer = new Container();
	private readonly spinnerContainer = new Container();
	private readonly editor: Editor;
	private readonly loader: Loader;
	private readonly editorContainer = new Container();
	private readonly onHistoryAdd?: (text: string) => void;
	private basePath: string;
	private readonly markdownTheme: MarkdownTheme = {
		...MARKDOWN_THEME,
		resolveLink: (href) => resolveTuiMarkdownLink(href, this.basePath),
	};
	private sessionTitle?: string;
	private programResume?: ProgramResumeConfig;
	private turnProgress: Component[] = [];
	private streamPreview: Markdown | undefined;
	private streamBuffer = "";
	private removeInputListener: (() => void) | undefined;
	private spinnerShown = false;
	private busy = false;
	private activityText: string | undefined;
	private turnStartedAt: number | undefined;
	private elapsedTimer: NodeJS.Timeout | undefined;
	private currentProgramStatus: ProgramStatus = { state: "idle", app: PROGRAM_STATUS_APP };
	private lastProgramStatusKey: string | undefined;
	private programResumeReported = false;
	private programResumeCleared = false;

	constructor(options: PiTuiFrontendOptions = {}) {
		this.terminal = options.terminal ?? new ProcessTerminal();
		this.ui = new TuiMainScreen(this.terminal, true);
		this.sessionTitle = options.sessionTitle;
		this.basePath = options.basePath ?? process.cwd();
		this.programResume = options.programResume;
		this.onHistoryAdd = options.onHistoryAdd;
		this.editor = new Editor(this.ui, EDITOR_THEME, { paddingX: 1 });
		for (const entry of options.history ?? []) {
			this.editor.addToHistory(entry);
		}
		this.loader = new Loader(
			this.ui,
			(s) => cyan(s),
			(s) => gray(s),
			`${DEFAULT_ACTIVITY}…`,
		);
		if (options.commands?.length) {
			this.editor.setAutocompleteProvider(
				new CombinedAutocompleteProvider(options.commands, options.basePath ?? process.cwd(), null),
			);
		}
		this.editorContainer.addChild(this.editor as Component);
		this.ui.addChild(this.transcript);
		this.ui.addChild(this.statusContainer);
		this.ui.addChild(this.spinnerContainer);
		this.ui.addChild(this.editorContainer);
	}

	start(callbacks: FrontendCallbacks): void {
		this.editor.onSubmit = (text: string) => {
			if (text.length === 0) return;
			this.editor.addToHistory(text);
			this.onHistoryAdd?.(text);
			// Raw mode gives no terminal echo and the editor clears on submit, so
			// render the user's message into the transcript ourselves.
			this.showUser(text);
			callbacks.onSubmit(text);
		};
		// Use pi-tui's key matcher, not a raw byte compare: with the Kitty keyboard
		// protocol active, Ctrl-C/Ctrl-D/Ctrl-L arrive as CSI escape sequences.
		this.removeInputListener = this.ui.addInputListener((data: string) => {
			if (matchesKey(data, "ctrl+c")) {
				if (!this.busy && this.editor.getText().length > 0) {
					this.editor.setText("");
					callbacks.onInputCleared?.();
					this.ui.requestRender();
					return { consume: true };
				}
				callbacks.onInterrupt();
				return { consume: true };
			}
			if (matchesKey(data, "ctrl+d") && this.editor.getText().length === 0) {
				callbacks.onEof();
				return { consume: true };
			}
			if (matchesKey(data, "ctrl+l")) {
				this.clearScreen();
				callbacks.onClear?.();
				return { consume: true };
			}
			if (matchesKey(data, "ctrl+o")) {
				callbacks.onToggleProgress?.();
				return { consume: true };
			}
			if (matchesKey(data, "ctrl+z")) {
				this.handleSuspend();
				return { consume: true };
			}
			return undefined;
		});
		this.ui.setSuspendSignalHandler(() => this.handleSuspend());
		this.ui.setFocus(this.editor);
		this.ui.start();
		this.reportProgramStatus({ state: "idle", app: PROGRAM_STATUS_APP });
		this.reportProgramResume(false);
		this.ui.requestRender();
	}

	showBanner(text: string): void {
		this.transcript.addChild(new Text(text, 1, 1));
		this.ui.requestRender();
	}

	/** Echo a user prompt into the transcript with clear visual separation. */
	showUser(text: string): void {
		this.insertBeforeStreamPreview(new Text(`${bold(cyan("›"))} ${bold(text)}`, 1, 1));
		this.ui.requestRender();
	}

	showHistoryDivider(text: string): void {
		this.transcript.addChild(new Text(dim(`── ${text} ──`), 1, 1));
		this.ui.requestRender();
	}

	appendProgress(text: string): void {
		this.clearStreamPreview();
		const styled = text.startsWith("✕") ? red(text) : dim(text);
		const line = new Text(styled, 1, 0);
		this.transcript.addChild(line);
		this.turnProgress.push(line);
		this.ui.requestRender();
	}

	streamText(delta: string): void {
		if (!delta) return;
		this.streamBuffer += delta;
		if (!this.streamPreview) {
			this.streamPreview = new Markdown(this.streamBuffer, 1, 1, this.markdownTheme, undefined, {
				renderLatex: false,
			});
			this.transcript.addChild(this.streamPreview);
		} else {
			this.streamPreview.setText(this.streamBuffer);
		}
		this.ui.requestRender();
	}

	showFinal(markdown: string): void {
		this.clearStreamPreview();
		this.transcript.addChild(new Markdown(markdown, 1, 1, this.markdownTheme, undefined, { renderLatex: false }));
		// The turn's progress becomes permanent scrollback; stop tracking it so a
		// later clearProgress cannot retract it.
		this.turnProgress = [];
		this.ui.requestRender();
	}

	showControlReply(markdown: string): void {
		// Control replies (e.g. `/status` mid-turn) land above any live streaming preview
		// without clearing the main turn's preview or progress tracking.
		this.insertBeforeStreamPreview(
			new Markdown(markdown, 1, 1, this.markdownTheme, undefined, { renderLatex: false }),
		);
		this.ui.requestRender();
	}

	showNotice(text: string): void {
		this.insertBeforeStreamPreview(new Text(styleNotice(text), 1, 0));
		this.ui.requestRender();
	}

	clearProgress(): void {
		this.clearStreamPreview();
		for (const component of this.turnProgress) {
			this.transcript.removeChild(component);
		}
		this.turnProgress = [];
		this.ui.requestRender();
	}

	clearScreen(): void {
		const activePreview = this.streamPreview;
		this.transcript.clear();
		this.turnProgress = [];
		if (activePreview) {
			this.transcript.addChild(activePreview);
		}
		this.ui.requestRender(true);
	}

	private insertBeforeStreamPreview(component: Component): void {
		if (this.streamPreview) {
			const preview = this.streamPreview;
			this.transcript.removeChild(preview);
			this.transcript.addChild(component);
			this.transcript.addChild(preview);
		} else {
			this.transcript.addChild(component);
		}
	}

	private clearStreamPreview(): void {
		if (this.streamPreview) {
			this.transcript.removeChild(this.streamPreview);
			this.streamPreview = undefined;
		}
		this.streamBuffer = "";
	}

	setWorking(on: boolean): void {
		this.showSpinner(on);
		if (on) this.setProgramState("working");
	}

	setActivity(text: string | undefined): void {
		this.activityText = text;
		if (this.spinnerShown) {
			this.refreshSpinnerMessage();
		}
	}

	setStatus(text: string): void {
		this.statusContainer.clear();
		if (text) {
			this.statusContainer.addChild(new TruncatedText(gray(text), 1, 0));
		}
		this.ui.requestRender();
	}

	setBusy(busy: boolean): void {
		this.busy = busy;
		if (!busy) {
			this.clearStreamPreview();
			this.activityText = undefined;
			this.turnProgress = [];
		}
		this.showSpinner(busy);
		if (busy) this.setProgramState("working");
	}

	setSessionMeta(meta: { sessionTitle?: string; programResume?: ProgramResumeConfig; basePath?: string }): void {
		if (meta.sessionTitle !== undefined) this.sessionTitle = meta.sessionTitle;
		if (meta.basePath !== undefined) this.basePath = meta.basePath;
		if (meta.programResume !== undefined) {
			this.programResume = meta.programResume;
			this.reportProgramResume(true);
		}
	}

	setProgramState(state: ProgramState, message?: string): void {
		const status: ProgramStatus =
			state === "working" || state === "done"
				? {
						state,
						app: PROGRAM_STATUS_APP,
						...((message ?? this.sessionTitle) ? { message: firstLine(message ?? this.sessionTitle) } : {}),
					}
				: state === "error"
					? {
							state: "error",
							app: PROGRAM_STATUS_APP,
							...(firstLine(message) ? { message: firstLine(message) } : {}),
						}
					: { state: "idle", app: PROGRAM_STATUS_APP };
		this.reportProgramStatus(status);
	}

	clearProgramResume(): void {
		this.programResumeCleared = true;
		if (!this.programResume || !this.programResumeReported) return;
		this.programResumeReported = false;
		this.terminal.write(formatProgramResumeClear(this.resumeSender(this.programResume.token)));
	}

	private reportProgramStatus(status: ProgramStatus): void {
		this.currentProgramStatus = status;
		const key = JSON.stringify(status);
		if (key === this.lastProgramStatusKey) return;
		this.lastProgramStatusKey = key;
		this.terminal.setProgramStatus(status);
	}

	private reportProgramResume(force: boolean): void {
		if (!this.programResume || this.programResumeCleared) return;
		if (!force && this.programResumeReported) return;
		const sender = this.resumeSender(this.programResume.token);
		const sequence = formatProgramResume(this.programResume.command, sender);
		if (sequence) {
			this.programResumeReported = true;
			this.terminal.write(sequence);
		} else {
			this.programResumeReported = false;
			this.terminal.write(formatProgramResumeClear(sender));
		}
	}

	private resumeSender(token: string) {
		return { token, pid: process.pid, time: Math.floor(Date.now() / 1000) };
	}

	private handleSuspend(): void {
		if (process.platform === "win32") {
			this.showNotice("Windows 暂不支持挂起到后台。");
			return;
		}
		// Keep the event loop alive while stopped so Node does not exit on fg before SIGCONT runs.
		const keepAlive = setInterval(() => {}, 2 ** 30);
		const ignoreSigint = () => {};
		const onSigcont = () => {
			clearInterval(keepAlive);
			process.removeListener("SIGINT", ignoreSigint);
			this.ui.start();
			this.lastProgramStatusKey = undefined;
			this.reportProgramStatus(this.currentProgramStatus);
			this.reportProgramResume(true);
			this.ui.requestRender(true);
		};
		process.on("SIGINT", ignoreSigint);
		process.once("SIGCONT", onSigcont);
		try {
			this.ui.stop();
			process.kill(0, "SIGTSTP");
		} catch (error) {
			clearInterval(keepAlive);
			process.removeListener("SIGINT", ignoreSigint);
			process.removeListener("SIGCONT", onSigcont);
			this.ui.start();
			throw error;
		}
	}

	private refreshSpinnerMessage(): void {
		this.loader.setMessage(formatSpinnerMessage(this.activityText, this.turnStartedAt));
	}

	private stopElapsedTimer(): void {
		if (this.elapsedTimer) {
			clearInterval(this.elapsedTimer);
			this.elapsedTimer = undefined;
		}
	}

	private showSpinner(on: boolean): void {
		if (on === this.spinnerShown) return;
		this.spinnerShown = on;
		if (on) {
			this.turnStartedAt = Date.now();
			this.refreshSpinnerMessage();
			this.spinnerContainer.addChild(this.loader);
			this.loader.start();
			this.stopElapsedTimer();
			this.elapsedTimer = setInterval(() => this.refreshSpinnerMessage(), SPINNER_TICK_MS);
			this.elapsedTimer.unref?.();
		} else {
			this.stopElapsedTimer();
			this.turnStartedAt = undefined;
			this.loader.stop();
			this.spinnerContainer.clear();
		}
		this.ui.requestRender();
	}

	stop(): void {
		this.stopElapsedTimer();
		this.ui.setSuspendSignalHandler(undefined);
		this.removeInputListener?.();
		this.removeInputListener = undefined;
		this.loader.stop();
		this.reportProgramStatus({ state: "idle", app: PROGRAM_STATUS_APP });
		this.ui.stop();
	}
}
