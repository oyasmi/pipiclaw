/**
 * Rolling progress viewport for DingTalk DM AI Cards.
 *
 * Keeps a bounded fixed-height snapshot (status header + up to 5 recent activities + optional
 * latest thinking line) strictly under DingTalk's 1 KB per-request budget, so every update can
 * be sent as a clean full-snapshot frame (`isFull: true`) without folding jumps or append drift.
 */
export const CARD_REQUEST_MAX_BYTES = 1000;
const ROLLING_WINDOW_SIZE = 5;
const HEADER_BYTES = 80;
const ACTIVITY_LINE_BYTES = 140;
const THINKING_LINE_BYTES = 160;
const ELLIPSIS = "…";

export interface ProgressActivity {
	marker: "" | "➜" | "✓" | "✕" | "✦";
	text: string;
	tail?: boolean;
}

/**
 * Make one line of model or tool text safe to drop into a markdown list.
 *
 * Fences, backticks, links and angle brackets are rewritten because cutting one in half leaves
 * the document unfinished. A run of emphasis markers (`**`, `__`) is split with a zero-width
 * space so it cannot open a span; a single `*` or `_` stays, which keeps globs and file names.
 */
function inert(text: string): string {
	return text
		.replace(/￼/g, "")
		.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
		.replace(/\r/g, "")
		.replace(/\s+/g, " ")
		.replace(/```/g, "")
		.replace(/`/g, "'")
		.replace(/\[/g, "［")
		.replace(/\]/g, "］")
		.replace(/\\/g, "＼")
		.replace(/</g, "＜")
		.replace(/>/g, "＞")
		.replace(/([*_~])\1+/g, (run) => [...run].join("\u200b"))
		.trim();
}

function byteLength(text: string): number {
	return Buffer.byteLength(text);
}

function clip(text: string, maxBytes: number, tail: boolean): string {
	if (byteLength(text) <= maxBytes) return text;
	const budget = maxBytes - byteLength(ELLIPSIS);
	if (budget <= 0) return "";
	let kept = "";
	const chars = [...text];
	if (tail) {
		for (let index = chars.length - 1; index >= 0; index--) {
			const next = `${chars[index] ?? ""}${kept}`;
			if (byteLength(next) > budget) break;
			kept = next;
		}
		return kept ? `${ELLIPSIS}${kept}` : "";
	}
	for (const char of chars) {
		const next = `${kept}${char}`;
		if (byteLength(next) > budget) break;
		kept = next;
	}
	return kept ? `${kept}${ELLIPSIS}` : "";
}

function markedLine(marker: string, text: string, maxBytes: number, tail: boolean): string {
	const body = inert(text);
	if (!body) return "";
	const prefix = marker ? `${marker} ` : "";
	const clipped = clip(body, Math.max(0, maxBytes - byteLength(prefix)), tail);
	if (!clipped) return "";
	return `${prefix}${clipped}`;
}

function listItem(text: string): string {
	return `- ${text}`;
}

/** A tight list whose lines cannot leave a fence, link, or emphasis span open. */
function isCompleteMarkdownList(frame: string): boolean {
	if (/```|`|\[|\]|\\|[<>]|[*_~]{2}/.test(frame)) return false;
	const lines = frame.split("\n");
	return lines.length > 0 && lines.every((line) => line.startsWith("- ") && line === line.trim() && line.length > 2);
}

/** One bounded, complete list item; long model text cannot cause a sudden height jump. */
export function renderProgressLine(activity: ProgressActivity, maxBytes = ACTIVITY_LINE_BYTES): string {
	const text = markedLine(activity.marker, activity.text, Math.max(0, maxBytes - 2), activity.tail === true);
	if (!text) return "";
	const line = listItem(text);
	if (byteLength(line) > maxBytes || !isCompleteMarkdownList(line)) return "";
	return line;
}

interface ProgressEntry {
	id?: string;
	line: string;
}

/** Fixed-height rolling progress viewport with in-place tool status transitions (`➜` → `✓` / `✕`). */
export class ProgressView {
	private entries: ProgressEntry[] = [];
	private thinkingLine = "";

	get hasWork(): boolean {
		return this.entries.length > 0;
	}

	get hasThinking(): boolean {
		return this.thinkingLine.length > 0;
	}

	get hasContent(): boolean {
		return this.entries.length > 0 || this.thinkingLine.length > 0;
	}

	startTool(callId: string, label: string): boolean {
		const line = renderProgressLine({ marker: "➜", text: label }, ACTIVITY_LINE_BYTES);
		if (!line) return false;
		const last = this.entries.at(-1);
		if (last && last.id === callId && last.line === line) return false;
		this.pushEntry({ id: callId, line });
		return true;
	}

	updateTool(callId: string, text: string): boolean {
		const line = renderProgressLine({ marker: "➜", text }, ACTIVITY_LINE_BYTES);
		if (!line) return false;
		const existing = this.entries.find((entry) => entry.id === callId);
		if (existing) {
			if (existing.line === line) return false;
			existing.line = line;
			return true;
		}
		this.pushEntry({ id: callId, line });
		return true;
	}

	finishTool(callId: string, failure?: string): boolean {
		const existing = this.entries.find((entry) => entry.id === callId);
		if (failure) {
			const line = renderProgressLine({ marker: "✕", text: failure }, ACTIVITY_LINE_BYTES);
			if (!line) return false;
			if (existing) {
				if (existing.line === line) return false;
				existing.line = line;
				return true;
			}
			this.pushEntry({ id: callId, line });
			return true;
		}
		if (existing?.line.startsWith("- ➜ ")) {
			// `➜` and `✓` are both 3 UTF-8 bytes, preserving the bounded byte budget.
			existing.line = `- ✓ ${existing.line.slice("- ➜ ".length)}`;
			return true;
		}
		return false;
	}

	recordActivity(marker: "" | "➜" | "✓" | "✕", text: string): boolean {
		const line = renderProgressLine({ marker, text }, ACTIVITY_LINE_BYTES);
		if (!line || line === this.entries.at(-1)?.line) return false;
		this.pushEntry({ line });
		return true;
	}

	setThinking(text: string): boolean {
		const line = renderProgressLine({ marker: "✦", text, tail: true }, THINKING_LINE_BYTES);
		if (!line || line === this.thinkingLine) return false;
		this.thinkingLine = line;
		return true;
	}

	/** Render the current rolling viewport snapshot, guaranteed to fit within `CARD_REQUEST_MAX_BYTES`. */
	render(header: string): string | undefined {
		if (!this.hasContent) return undefined;
		const headerLine = renderProgressLine({ marker: "", text: header }, HEADER_BYTES);
		const activities = this.entries.map((entry) => entry.line);

		const assemble = (items: string[], includeThinking: boolean): string => {
			const lines: string[] = [];
			if (headerLine) lines.push(headerLine);
			lines.push(...items);
			if (includeThinking && this.thinkingLine) lines.push(this.thinkingLine);
			return lines.join("\n");
		};

		let frame = assemble(activities, true);
		while (byteLength(frame) > CARD_REQUEST_MAX_BYTES && activities.length > 1) {
			activities.shift();
			frame = assemble(activities, true);
		}
		if (byteLength(frame) > CARD_REQUEST_MAX_BYTES && activities.length > 0 && this.thinkingLine) {
			frame = assemble(activities, false);
		}
		if (!frame || byteLength(frame) > CARD_REQUEST_MAX_BYTES || !isCompleteMarkdownList(frame)) {
			return headerLine || undefined;
		}
		return frame;
	}

	private pushEntry(entry: ProgressEntry): void {
		this.entries.push(entry);
		if (this.entries.length > ROLLING_WINDOW_SIZE) {
			this.entries = this.entries.slice(-ROLLING_WINDOW_SIZE);
		}
	}
}

/** A one-line card ending. Falls back to a fixed line if the text could not stay plain markdown. */
export function renderCardStatus(text: string): string {
	const line = inert(text);
	if (line && byteLength(line) <= CARD_REQUEST_MAX_BYTES && !/```|`|\[|\]|\\|[<>]|[*_~]{2}/.test(line)) return line;
	return "处理已结束。";
}
