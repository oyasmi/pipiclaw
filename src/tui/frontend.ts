/**
 * Rendering + input contracts for the terminal TUI.
 *
 * `TranscriptRenderer` is the output-only surface the event renderer
 * (`render.ts`) writes to — progress, final answers, notices. It is
 * deliberately small so it is trivial to fake in tests.
 *
 * `Frontend` is the full interactive shell the app drives: a `TranscriptRenderer`
 * plus input events and lifecycle. Two implementations exist — a pi-tui rich UI
 * (`pitui-frontend.ts`) and a plain stdout/readline fallback (`plain-frontend.ts`)
 * for non-TTY / piped / `--print` use; `renderer.ts` picks between them.
 */
import type { ProgramResumeCommand } from "@earendil-works/pi-tui";

export interface ProgramResumeConfig {
	token: string;
	command: ProgramResumeCommand;
}

export interface TranscriptRenderer {
	/** A streamed progress line (tool call, thinking, assistant increment, error). */
	appendProgress(text: string): void;
	/** Incremental assistant text delta for live preview before the message completes. */
	streamText?(delta: string): void;
	/** The final answer for a turn, rendered prominently (Markdown where supported). */
	showFinal(markdown: string): void;
	/** Render a control-stream reply (e.g. mid-turn `/status`) without disturbing active main-turn state. */
	showControlReply?(markdown: string): void;
	/** A side notice (skill change, model fallback, errors), rendered subtly. */
	showNotice(text: string): void;
	/** Collapse the current turn's progress region (used before a replacing final / silence). */
	clearProgress(): void;
	/** Toggle the working indicator (spinner). */
	setWorking(on: boolean): void;
	/** Update the live activity label shown next to the working spinner (e.g. current tool/phase). */
	setActivity?(text: string | undefined): void;
}

export interface FrontendCallbacks {
	/** User submitted a line of input. */
	onSubmit(text: string): void;
	/** User pressed the interrupt key (Ctrl-C) while busy or with an empty editor. */
	onInterrupt(): void;
	/** User pressed Ctrl-C while idle with a non-empty editor; the editor was cleared. */
	onInputCleared?(): void;
	/** User requested clearing the local screen (Ctrl-L). */
	onClear?(): void;
	/** User toggled progress display on/off (Ctrl-O). */
	onToggleProgress?(): void;
	/** End of input (Ctrl-D on an empty line, or stdin closed). */
	onEof(): void;
}

export type ProgramState = "idle" | "working" | "done" | "error";

export interface Frontend extends TranscriptRenderer {
	/** Begin surfacing input events. Non-blocking. */
	start(callbacks: FrontendCallbacks): void;
	/** Echo a user prompt into the transcript (also used when replaying recent conversation history). */
	showUser?(text: string): void;
	/** Show a subtle divider separating replayed history from the current live session. */
	showHistoryDivider?(text: string): void;
	/** Update the status line (runtime mode, desk, path, busy/queue state). */
	setStatus(text: string): void;
	/** Mark a turn in-flight: show the spinner and track busy state for input handling. */
	setBusy(busy: boolean): void;
	/** Update OSC 7501/7577 session metadata when desk/cwd changes mid-session. */
	setSessionMeta?(meta: { sessionTitle?: string; programResume?: ProgramResumeConfig; basePath?: string }): void;
	/** Clear local transcript display without affecting server conversation history. */
	clearScreen?(): void;
	/** Report program status to terminals supporting OSC 7501. */
	setProgramState?(state: ProgramState, message?: string): void;
	/** Clear any OSC 7577 resume command on an intentional user quit. */
	clearProgramResume?(): void;
	/** Show a one-time welcome banner at startup. */
	showBanner(text: string): void;
	/** Tear down: restore the terminal, stop reading input. */
	stop(): void;
}
