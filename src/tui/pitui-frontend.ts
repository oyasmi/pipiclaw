/**
 * Rich pi-tui frontend: differential rendering, a scrolling transcript, a live
 * status line + working spinner, and an editor with history and slash-command
 * autocomplete.
 *
 * Layout (top → bottom): transcript, status line, spinner, editor.
 *
 * Ctrl-C and Ctrl-D are intercepted via a global input listener (raw mode does
 * not raise SIGINT). The two-stage Ctrl-C policy lives in the app; here we just
 * surface the events.
 */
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
	type ProgramResumeCommand,
	type ProgramStatus,
	type SlashCommand,
	type Terminal,
	Text,
	type TUI,
	TuiMainScreen,
} from "@earendil-works/pi-tui";
import { bold, cyan, dim, gray, italic, strikethrough, underline, yellow } from "./colors.js";
import type { Frontend, FrontendCallbacks, ProgramState } from "./frontend.js";

const MARKDOWN_THEME: MarkdownTheme = {
	heading: (t) => bold(cyan(t)),
	link: (t) => underline(cyan(t)),
	linkUrl: (t) => dim(t),
	code: (t) => yellow(t),
	codeBlock: (t) => yellow(t),
	codeBlockBorder: (t) => gray(t),
	quote: (t) => dim(t),
	quoteBorder: (t) => gray(t),
	hr: (t) => gray(t),
	listBullet: (t) => cyan(t),
	bold: (t) => bold(t),
	italic: (t) => italic(t),
	strikethrough: (t) => strikethrough(t),
	underline: (t) => underline(t),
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

export interface ProgramResumeConfig {
	token: string;
	command: ProgramResumeCommand;
}

export interface PiTuiFrontendOptions {
	/** Slash commands to offer in editor autocomplete. */
	commands?: SlashCommand[];
	/** Base path for the autocomplete provider (file completion is disabled). */
	basePath?: string;
	/** Short session title included in OSC 7501 working/done program status reports. */
	sessionTitle?: string;
	/** Authenticated OSC 7577 resume registration, present only when the terminal supplied a token. */
	programResume?: ProgramResumeConfig;
	/** Override terminal implementation (for deterministic unit tests). */
	terminal?: Terminal;
}

const PROGRAM_STATUS_APP = "pipiclaw";

function firstLine(text: string | undefined): string | undefined {
	const line = text?.split(/\r?\n/, 1)[0]?.trim();
	return line || undefined;
}

export class PiTuiFrontend implements Frontend {
	private readonly terminal: Terminal;
	private readonly ui: TUI;
	private readonly transcript = new Container();
	private readonly statusLine = new Text("", 1, 0);
	private readonly spinnerContainer = new Container();
	private readonly editor: Editor;
	private readonly loader: Loader;
	private readonly editorContainer = new Container();
	private readonly sessionTitle?: string;
	private readonly programResume?: ProgramResumeConfig;
	private turnProgress: Component[] = [];
	private streamPreview: Markdown | undefined;
	private streamBuffer = "";
	private removeInputListener: (() => void) | undefined;
	private spinnerShown = false;
	private currentProgramStatus: ProgramStatus = { state: "idle", app: PROGRAM_STATUS_APP };
	private lastProgramStatusKey: string | undefined;
	private programResumeReported = false;
	private programResumeCleared = false;

	constructor(options: PiTuiFrontendOptions = {}) {
		this.terminal = options.terminal ?? new ProcessTerminal();
		this.ui = new TuiMainScreen(this.terminal, true);
		this.sessionTitle = options.sessionTitle;
		this.programResume = options.programResume;
		this.editor = new Editor(this.ui, EDITOR_THEME, { paddingX: 1 });
		this.loader = new Loader(
			this.ui,
			(s) => cyan(s),
			(s) => gray(s),
			"处理中…",
		);
		if (options.commands?.length) {
			this.editor.setAutocompleteProvider(
				new CombinedAutocompleteProvider(options.commands, options.basePath ?? process.cwd(), null),
			);
		}
		this.editorContainer.addChild(this.editor as Component);
		this.ui.addChild(this.transcript);
		this.ui.addChild(this.statusLine);
		this.ui.addChild(this.spinnerContainer);
		this.ui.addChild(this.editorContainer);
	}

	start(callbacks: FrontendCallbacks): void {
		this.editor.onSubmit = (text: string) => {
			if (text.length === 0) return;
			// Raw mode gives no terminal echo and the editor clears on submit, so
			// render the user's message into the transcript ourselves.
			this.showUser(text);
			callbacks.onSubmit(text);
		};
		// Use pi-tui's key matcher, not a raw byte compare: with the Kitty keyboard
		// protocol active, Ctrl-C/Ctrl-D arrive as CSI escape sequences, not \x03/\x04.
		this.removeInputListener = this.ui.addInputListener((data: string) => {
			if (matchesKey(data, "ctrl+c")) {
				callbacks.onInterrupt();
				return { consume: true };
			}
			if (matchesKey(data, "ctrl+d") && this.editor.getText().length === 0) {
				callbacks.onEof();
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

	/** Echo the user's submitted message into the transcript. */
	showUser(text: string): void {
		this.transcript.addChild(new Text(`${cyan(bold("›"))} ${text}`, 1, 0));
		this.ui.requestRender();
	}

	appendProgress(text: string): void {
		this.clearStreamPreview();
		const line = new Text(dim(text), 1, 0);
		this.transcript.addChild(line);
		this.turnProgress.push(line);
		this.ui.requestRender();
	}

	streamText(delta: string): void {
		if (!delta) return;
		this.streamBuffer += delta;
		if (!this.streamPreview) {
			this.streamPreview = new Markdown(this.streamBuffer, 1, 1, MARKDOWN_THEME, undefined, { renderLatex: false });
			this.transcript.addChild(this.streamPreview);
		} else {
			this.streamPreview.setText(this.streamBuffer);
		}
		this.ui.requestRender();
	}

	showFinal(markdown: string): void {
		this.clearStreamPreview();
		this.transcript.addChild(new Markdown(markdown, 1, 1, MARKDOWN_THEME, undefined, { renderLatex: false }));
		// The turn's progress becomes permanent scrollback; stop tracking it so a
		// later clearProgress cannot retract it.
		this.turnProgress = [];
		this.ui.requestRender();
	}

	showNotice(text: string): void {
		this.clearStreamPreview();
		this.transcript.addChild(new Text(gray(text), 1, 0));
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

	setStatus(text: string): void {
		this.statusLine.setText(text ? gray(text) : "");
		this.ui.requestRender();
	}

	setBusy(busy: boolean): void {
		if (!busy) this.clearStreamPreview();
		this.showSpinner(busy);
		if (busy) this.setProgramState("working");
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
		process.on("SIGINT", ignoreSigint);
		process.once("SIGCONT", () => {
			clearInterval(keepAlive);
			process.removeListener("SIGINT", ignoreSigint);
			this.ui.start();
			this.lastProgramStatusKey = undefined;
			this.reportProgramStatus(this.currentProgramStatus);
			this.reportProgramResume(true);
			this.ui.requestRender(true);
		});
		try {
			this.ui.stop();
			process.kill(0, "SIGTSTP");
		} catch (error) {
			clearInterval(keepAlive);
			process.removeListener("SIGINT", ignoreSigint);
			throw error;
		}
	}

	private showSpinner(on: boolean): void {
		if (on === this.spinnerShown) return;
		this.spinnerShown = on;
		if (on) {
			this.spinnerContainer.addChild(this.loader);
			this.loader.start();
		} else {
			this.loader.stop();
			this.spinnerContainer.clear();
		}
		this.ui.requestRender();
	}

	stop(): void {
		this.ui.setSuspendSignalHandler(undefined);
		this.removeInputListener?.();
		this.removeInputListener = undefined;
		this.loader.stop();
		this.reportProgramStatus({ state: "idle", app: PROGRAM_STATUS_APP });
		this.ui.stop();
	}
}
