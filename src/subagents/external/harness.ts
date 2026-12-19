import { isPlainObject } from "../../shared/type-guards.js";
import type { UsageTotals } from "../../usage/totals.js";
import type { ExternalFailureKind, RunHarness, SubAgentThinkingLevel } from "../run-record.js";

/**
 * The harness adapter seam. Every external run is reduced to the same process
 * model (D3: one prompt, one short-lived process); what differs between harnesses is argv
 * assembly, static role checks, capability flags, and stdout parsing — all owned here rather than
 * scattered as harness-name branches across discovery, tools, and orchestration.
 */

export interface ExternalInvocationInput {
	/** The role's `command`, already shell-word-split — never re-parsed here, never shelled out. */
	argv: string[];
	/** The harness's own model string (`SubAgentConfig.externalModelRef`), passed through unresolved. */
	model?: string;
	thinkingLevel?: SubAgentThinkingLevel;
	artifactDir: string;
	/** Path to the stdin prompt file (D1 layout: `<artifactDir>/prompt.txt`). */
	promptFile: string;
	/** Path to the role's system-prompt file (`<artifactDir>/system-prompt.txt`), for harnesses
	 *  that reference it by flag (e.g. claude-code's `--append-system-prompt-file`). Undefined
	 *  when the role declares no system prompt at all (a capability entry with an empty body):
	 *  the file is then not written, so no harness may reference a path that does not exist. */
	systemPromptFile?: string;
	/** Set when this invocation continues an earlier run (`subagent_run op=follow_up`, D6). */
	resumeSessionId?: string;
}

export interface BuildInvocationResult {
	executable: string;
	args: string[];
	/** Whether this harness can be continued later via `resumeSessionId`. */
	resumable: boolean;
	/** Harness defaults override the inherited environment. Explicit role values take precedence. */
	defaultEnv?: Record<string, string>;
	/**
	 * claude-code only: a session id it picked and passed via `--session-id` *before* running,
	 * so `resume` does not depend on first successfully parsing a `result` event out of a run that
	 * might crash before producing one. The orchestrator persists this immediately after spawn,
	 * not just at settlement.
	 */
	presetSessionId?: string;
	/** non-fatal invocation-time warnings (e.g. an argv token dropped because its
	 *  placeholder had no value) — persisted onto the run record so `/subagents show` can surface
	 *  them, since a silently-dropped flag can otherwise look identical to a role that never wanted it. */
	warnings?: string[];
}

export type ExternalProtocolStatus = "completed" | "failed" | "absent" | "unparsable";

export interface ExecutedCommandFact {
	command: string;
	/** Exit code when the harness reports it (e.g. codex-cli `command_execution.exit_code`). */
	exitCode?: number;
	/** Observed outcome when exitCode is unavailable (`false` = ok, `true` = error). */
	failed?: boolean;
}

/** Deterministic runtime facts extracted from a structured harness's `events.jsonl`. */
export interface ExternalExecutionDigest {
	turns?: number;
	toolCalls?: number;
	commands?: ExecutedCommandFact[];
	filesEdited?: string[];
	deniedActions?: string[];
}

export interface ExternalOutcome {
	finalText: string;
	/** Whether a protocol terminal event was observed at all. `false` ⇒ status can never be `completed`. */
	terminalSeen: boolean;
	protocolStatus: ExternalProtocolStatus;
	exitCode?: number;
	/** The harness's own session/thread id, captured for a later `resume` even if this run failed midway. */
	sessionId?: string;
	/** Runtime-observed resolved model identifier reported by the CLI stream, when available. */
	model?: string;
	usage?: Partial<UsageTotals>;
	/** `cursor-cli`/`exec` are always false: neither reports tokens. */
	usageKnown: boolean;
	/** `cursor-cli`/`codex-cli`/`antigravity-cli`/`exec` are always false: none of them reports a cost field. */
	costKnown: boolean;
	stderrTail?: string;
	errorMessage?: string;
	observedExecutionActivity?: boolean;
	/** Usage in an intermediate frame can prove activity even when it is excluded from accounting. */
	observedNonZeroUsage?: boolean;
	/** Structured execution telemetry parsed from `events.jsonl`, undefined when nothing was observed. */
	execution?: ExternalExecutionDigest;
	failureKind?: ExternalFailureKind;
	preExecution?: boolean;
	resumeMismatch?: boolean;
	authRefused?: boolean;
	quotaRefused?: boolean;
}

export interface ExternalOutcomeParserInput {
	/** `undefined` when the process was killed by a signal rather than exiting normally. */
	exitCode?: number;
	stderrTail?: string;
	/** expected resumed conversation id for harnesses that verify resumed sessions. */
	expectedResumeSessionId?: string;
}

export interface ParseOutcomeInput extends ExternalOutcomeParserInput {
	/** Raw contents of `events.jsonl` (structured harnesses) or captured stdout (`exec`). */
	eventsText: string;
}

export interface ExternalOutcomeStreamParser {
	/** Feed a UTF-8 text chunk from `events.jsonl` (structured) or stdout (`exec`).
	 *  Return `false` when enough data has been consumed and the caller can stop reading early. */
	feedChunk(chunk: string): boolean;
	/** Finalize after EOF and produce the unified outcome. Must never throw. */
	finish(): ExternalOutcome;
}

export interface ExternalRoleWarningInput {
	/** Role filename, so a warning can be traced back to the file that produced it. */
	entryName: string;
	harness: string;
	command: string;
	mutates: "read" | "write";
	/** Resolved memory mode. Anything other than `none` discloses desk memory to the external process. */
	memory: string;
	/** True when frontmatter `model` is set. External models are never taken from the invocation. */
	modelConfigured: boolean;
	/** Configured frontmatter `thinkingLevel`, when set. */
	thinkingLevel?: string;
}

export interface ExternalHarness {
	readonly id: RunHarness;
	/**
	 * bumped by hand whenever this adapter's `parseOutcome` schema assumptions
	 * change. Persisted on the run and shown by `/subagents show`, so a failure caused by upstream
	 * CLI schema drift is distinguishable from a failure the target CLI itself reported.
	 */
	readonly parserVersion: number;
	/** Whether `subagent_run op=follow_up` can resume a finished run on this harness. */
	readonly resumable: boolean;
	/** Whether completion requires a protocol terminal event (false only for raw `exec`, D4/D9). */
	readonly requiresProtocolTerminal: boolean;
	/** Whether `purpose=verify` supplies the default thinking level when the role omits one. */
	readonly supportsImplicitVerifyThinking: boolean;
	/** True when `systemPrompt` is passed via a CLI flag rather than prepended on stdin (`claude-code`). */
	readonly acceptsSystemPromptFlag?: boolean;
	/** True when resumed runs persist and verify `expectedResumeSessionId` in `parseOutcome`. */
	readonly verifiesResumeSession?: boolean;
	/** Assemble argv. The command line is never joined into a single shell string. */
	buildInvocation(input: ExternalInvocationInput): BuildInvocationResult;
	/** Create a streaming parser that consumes `events.jsonl` / stdout chunks in O(1) heap. */
	createOutcomeParser(input: ExternalOutcomeParserInput): ExternalOutcomeStreamParser;
	/** Parse stdout into a unified outcome. Must never throw — a parse failure degrades to
	 *  `protocolStatus: "unparsable"`, not an exception. */
	parseOutcome(input: ParseOutcomeInput): ExternalOutcome;
	/**
	 * map one raw output line, still mid-run, to a short human-readable step label. Must never
	 * throw, and returns `undefined` for a line that carries no progress-worthy information.
	 */
	toProgressLabel?(line: string): string | undefined;
	/** Optional discovery-time static role warnings owned by this harness. */
	roleWarnings?(input: ExternalRoleWarningInput): string[];
}

/**
 * The D4 status table, shared by the live post-exit path and restart reconciliation so
 * both judge a run identically. Harnesses with `requiresProtocolTerminal: false` (`exec`) fold
 * exit code directly into `protocolStatus` because they emit no protocol terminal event.
 */
export function classifyExternalOutcome(
	harnessOrId: Pick<ExternalHarness, "requiresProtocolTerminal"> | RunHarness,
	outcome: ExternalOutcome,
): { status: "completed" | "failed"; failureReason?: string } {
	const requiresTerminal =
		typeof harnessOrId === "string" ? harnessOrId !== "exec" : harnessOrId.requiresProtocolTerminal;
	if (!requiresTerminal) {
		return outcome.protocolStatus === "completed"
			? { status: "completed" }
			: { status: "failed", failureReason: outcome.errorMessage ?? `exec exited with code ${outcome.exitCode}` };
	}
	if (outcome.terminalSeen && outcome.protocolStatus === "completed") {
		return { status: "completed" };
	}
	if (outcome.protocolStatus === "failed") {
		return { status: "failed", failureReason: outcome.errorMessage ?? "The harness reported a protocol failure." };
	}
	if (outcome.exitCode === 0 && outcome.protocolStatus === "absent") {
		return {
			status: "failed",
			failureReason: "The process exited normally but no protocol terminal event was observed.",
		};
	}
	if (outcome.protocolStatus === "unparsable") {
		return { status: "failed", failureReason: outcome.errorMessage ?? "The harness output could not be parsed." };
	}
	return {
		status: "failed",
		failureReason: outcome.errorMessage ?? "The process ended without a recognized terminal state.",
	};
}

/** Flags a `command` frontmatter value can already carry, in which case a harness must not append the same-named one (D4). */
export interface ExistingFlags {
	model: boolean;
	effort: boolean;
}

export interface DetectExistingFlagsOptions {
	/** Recognize `-m` / `-m=...` as a short model flag (default true; `agy` supports `--model` only). */
	shortModelFlag?: boolean;
	/** Recognize `--thinking` / `--thinking=...` as an effort alias (default true; `agy` supports `--effort` only). */
	thinkingAlias?: boolean;
	/** Recognize Codex CLI's `-c` / `--config` `model=...` and `model_reasoning_effort=...` overrides (default false). */
	codexConfigFlag?: boolean;
}

const CODEX_CONFIG_FLAG_PATTERN = /^(-c|--config)$/;
const CODEX_MODEL_VALUE_PREFIX = "model=";
const CODEX_EFFORT_VALUE_PREFIX = "model_reasoning_effort=";

/** Which flags the user's own `command` already spells out, scoped to the target CLI's flag grammar (D4). */
export function detectExistingFlags(argv: readonly string[], options: DetectExistingFlagsOptions = {}): ExistingFlags {
	const shortModel = options.shortModelFlag ?? true;
	const thinkingAlias = options.thinkingAlias ?? true;
	const codexConfig = options.codexConfigFlag ?? false;
	let model = false;
	let effort = false;
	for (let i = 0; i < argv.length; i++) {
		const token = argv[i]!;
		if (token === "--model" || token.startsWith("--model=")) model = true;
		if (shortModel && (token === "-m" || token.startsWith("-m="))) model = true;
		if (token === "--effort" || token.startsWith("--effort=")) effort = true;
		if (thinkingAlias && (token === "--thinking" || token.startsWith("--thinking="))) effort = true;
		if (codexConfig) {
			if (CODEX_CONFIG_FLAG_PATTERN.test(token)) {
				const value = argv[i + 1];
				if (value?.startsWith(CODEX_MODEL_VALUE_PREFIX)) model = true;
				if (value?.startsWith(CODEX_EFFORT_VALUE_PREFIX)) effort = true;
			} else if (token.startsWith("-c=") || token.startsWith("--config=")) {
				const value = token.slice(token.indexOf("=") + 1);
				if (value.startsWith(CODEX_MODEL_VALUE_PREFIX)) model = true;
				if (value.startsWith(CODEX_EFFORT_VALUE_PREFIX)) effort = true;
			}
		}
	}
	return { model, effort };
}

/** True when `argv` already specifies `--output-format` with a value other than `expected`. */
export function outputFormatConflicts(argv: readonly string[], expected = "stream-json"): boolean {
	for (let i = 0; i < argv.length; i++) {
		const token = argv[i];
		if (token === "--output-format") {
			if (argv[i + 1] !== expected) return true;
		} else if (token?.startsWith("--output-format=") && token.slice("--output-format=".length) !== expected) {
			return true;
		}
	}
	return false;
}

/** Run a harness's streaming parser over an in-memory string (used by `parseOutcome`). */
export function parseOutcomeFromText(
	harness: Pick<ExternalHarness, "createOutcomeParser">,
	input: ParseOutcomeInput,
): ExternalOutcome {
	const parser = harness.createOutcomeParser({
		exitCode: input.exitCode,
		stderrTail: input.stderrTail,
		expectedResumeSessionId: input.expectedResumeSessionId,
	});
	if (input.eventsText) parser.feedChunk(input.eventsText);
	return parser.finish();
}

export interface JsonlParseState {
	parsedAnyLine: boolean;
	hasNonWhitespace: boolean;
	complete: boolean;
}

/**
 * Streaming NDJSON parser that splits strictly on LF (`\n`, never `readline`, so Unicode line
 * separators inside JSON strings remain intact) and feeds each parsed plain object directly into
 * `onRecord` without buffering every line or parsed record in memory.
 */
export function createJsonlOutcomeParser(handlers: {
	isKnownFrame: (record: Record<string, unknown>) => boolean;
	onRecord: (record: Record<string, unknown>) => void;
	finish: (state: JsonlParseState) => ExternalOutcome;
}): ExternalOutcomeStreamParser {
	let remainder = "";
	let parsedAnyLine = false;
	let hasNonWhitespace = false;
	let complete = true;

	const processLine = (rawLine: string) => {
		const trimmed = rawLine.trim();
		if (!trimmed) return;
		hasNonWhitespace = true;
		let event: unknown;
		try {
			event = JSON.parse(trimmed);
		} catch {
			complete = false;
			return;
		}
		if (isPlainObject(event)) {
			parsedAnyLine = true;
			if (!handlers.isKnownFrame(event)) complete = false;
			handlers.onRecord(event);
		} else {
			complete = false;
		}
	};

	return {
		feedChunk(chunk: string): boolean {
			if (!chunk) return true;
			let start = 0;
			let nl = chunk.indexOf("\n", start);
			if (nl === -1) {
				remainder += chunk;
				return true;
			}
			processLine(remainder + chunk.slice(0, nl));
			remainder = "";
			start = nl + 1;
			nl = chunk.indexOf("\n", start);
			while (nl !== -1) {
				processLine(chunk.slice(start, nl));
				start = nl + 1;
				nl = chunk.indexOf("\n", start);
			}
			if (start < chunk.length) {
				remainder = chunk.slice(start);
			}
			return true;
		},
		finish(): ExternalOutcome {
			if (remainder.length > 0) {
				processLine(remainder);
				remainder = "";
			}
			return handlers.finish({ parsedAnyLine, hasNonWhitespace, complete });
		},
	};
}

export interface ResumeSessionCheckInput {
	harnessId: RunHarness;
	sessionNoun: "session" | "conversation" | "thread";
	expectedResumeId: string | undefined;
	matchedExpected: boolean;
	mismatchedId: string | undefined;
	parsedAnyLine: boolean;
	terminalSeen: boolean;
	protocolStatus: ExternalProtocolStatus;
	errorMessage: string | undefined;
	fallbackSessionId: string | undefined;
}

export interface ResumeSessionCheckResult {
	sessionId: string | undefined;
	protocolStatus: ExternalProtocolStatus;
	errorMessage: string | undefined;
	resumeMismatch: boolean;
}

/**
 * Shared follow-up session verification: when a run resumes `expectedResumeId`, reject mismatched
 * or unconfirmed session ids reported in stream events so a CLI that silently allocates a fresh
 * session never settles as a clean continuation.
 */
export function verifyResumedSession(input: ResumeSessionCheckInput): ResumeSessionCheckResult {
	const { expectedResumeId, harnessId, sessionNoun } = input;
	if (!expectedResumeId) {
		return {
			sessionId: input.fallbackSessionId,
			protocolStatus: input.protocolStatus,
			errorMessage: input.errorMessage,
			resumeMismatch: false,
		};
	}
	if (input.mismatchedId !== undefined) {
		return {
			sessionId: undefined,
			protocolStatus: "failed",
			errorMessage: `${harnessId} session mismatch: expected ${sessionNoun} "${expectedResumeId}" but CLI reported "${input.mismatchedId}". Inspect events.jsonl/stderr.log and start a new delegation with full context.`,
			resumeMismatch: true,
		};
	}
	if (!input.matchedExpected) {
		if (input.parsedAnyLine || input.terminalSeen) {
			const missingReason = `${harnessId} session verification failed: expected ${sessionNoun} "${expectedResumeId}" was not confirmed in stream events. Inspect events.jsonl/stderr.log and start a new delegation with full context.`;
			return {
				sessionId: undefined,
				protocolStatus: "failed",
				errorMessage: input.errorMessage ? `${input.errorMessage}; ${missingReason}` : missingReason,
				resumeMismatch: input.protocolStatus === "completed",
			};
		}
		return {
			sessionId: undefined,
			protocolStatus: input.protocolStatus,
			errorMessage: input.errorMessage,
			resumeMismatch: false,
		};
	}
	return {
		sessionId: expectedResumeId,
		protocolStatus: input.protocolStatus,
		errorMessage: input.errorMessage,
		resumeMismatch: false,
	};
}

export function isNonNegativeFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function nonEmptyTrimmedString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function collapseWhitespace(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

export function firstNonEmptyStringField(
	record: Record<string, unknown>,
	fields: readonly string[],
): string | undefined {
	for (const field of fields) {
		const value = nonEmptyTrimmedString(record[field]);
		if (value) return value;
	}
	return undefined;
}

const DEFAULT_PROGRESS_LABEL_MAX_CHARS = 80;

/** Format a compact `<toolName> <subject>` progress label from tool call arguments. */
export function formatToolProgressLabel(
	toolName: string,
	args: Record<string, unknown> | undefined,
	subjectFields: readonly string[],
	maxChars = DEFAULT_PROGRESS_LABEL_MAX_CHARS,
): string | undefined {
	const name = collapseWhitespace(toolName);
	if (!name) return undefined;
	let subject: string | undefined;
	if (args) {
		for (const field of subjectFields) {
			const value = args[field];
			if (typeof value !== "string") continue;
			const raw = field === "command" || field === "CommandLine" ? (value.split(/\r?\n/)[0] ?? "") : value;
			const collapsed = collapseWhitespace(raw);
			if (collapsed) {
				subject = collapsed;
				break;
			}
		}
	}
	return collapseWhitespace(subject ? `${name} ${subject}` : name).slice(0, maxChars);
}

export function finiteNonNegative(value: unknown): number {
	const number = typeof value === "number" || typeof value === "string" ? Number(value) : 0;
	return Number.isFinite(number) && number >= 0 ? number : 0;
}

const PLACEHOLDERS = ["$MODEL", "$EFFORT", "$PROMPT_FILE", "$SYSTEM_PROMPT_FILE"] as const;
export type Placeholder = (typeof PLACEHOLDERS)[number];

/**
 * Expand `$MODEL`/`$EFFORT`/`$PROMPT_FILE`/`$SYSTEM_PROMPT_FILE` wherever they appear in argv
 * (D4). Unresolved placeholder tokens are dropped and returned in `dropped` (spec 042 D10).
 */
export function expandPlaceholders(
	argv: string[],
	values: Partial<Record<Placeholder, string>>,
): { argv: string[]; used: Set<Placeholder>; dropped: string[] } {
	const used = new Set<Placeholder>();
	const dropped: string[] = [];
	const expanded: string[] = [];
	for (const token of argv) {
		let result = token;
		for (const placeholder of PLACEHOLDERS) {
			const value = values[placeholder];
			if (value !== undefined && result.includes(placeholder)) {
				used.add(placeholder);
				result = result.split(placeholder).join(value);
			}
		}
		if (PLACEHOLDERS.some((placeholder) => result.includes(placeholder))) {
			dropped.push(token);
			continue;
		}
		expanded.push(result);
	}
	return { argv: expanded, used, dropped };
}

/** Turn `expandPlaceholders`'s `dropped` tokens into run-visible warning strings (spec 042 D10). */
export function formatDroppedPlaceholderWarnings(dropped: string[]): string[] {
	return dropped.map(
		(token) =>
			`Dropped argv token "${token}": it references a placeholder with no value configured for this run (e.g. no "model:" set for $MODEL).`,
	);
}

const COMMAND_PREVIEW_MAX_CHARS = 60;
const DIGEST_MAX_COMMANDS = 6;
const DIGEST_MAX_FILES_EDITED = 10;
const DIGEST_SHOW_FILES_EDITED = 6;
const DIGEST_SHOW_DENIED = 5;
const SUBSTANTIVE_PARTIAL_CHARS = 120;

/** First line of a shell command, whitespace-collapsed and bounded for deterministic summaries. */
export function normalizeCommandPreview(raw: string): string {
	const firstLine = raw.split(/\r?\n/)[0] ?? "";
	return firstLine.replace(/\s+/g, " ").trim().slice(0, COMMAND_PREVIEW_MAX_CHARS);
}

/**
 * Restrained multi-turn fallback for interrupted/timed-out runs (`!terminalSeen`, spec 075 D10).
 * Keeps the last message when it is already substantive or when no earlier message was substantive;
 * otherwise preserves up to the last two substantive earlier messages before the final short line.
 */
export function selectPartialOutput(messages: readonly string[]): string {
	const nonEmpty = messages.map((entry) => entry.trim()).filter(Boolean);
	if (nonEmpty.length === 0) return "";
	const last = nonEmpty[nonEmpty.length - 1]!;
	if (last.length >= SUBSTANTIVE_PARTIAL_CHARS) return last;
	const substantiveEarlier = nonEmpty.slice(0, -1).filter((entry) => entry.length >= SUBSTANTIVE_PARTIAL_CHARS);
	if (substantiveEarlier.length === 0) return last;
	const kept = substantiveEarlier.slice(-2);
	if (kept[kept.length - 1] !== last) kept.push(last);
	return kept.join("\n\n");
}

function compactCommands(commands: readonly ExecutedCommandFact[]): ExecutedCommandFact[] {
	const deduped: ExecutedCommandFact[] = [];
	for (const entry of commands) {
		const cmd = entry.command.trim();
		if (!cmd) continue;
		const normalized: ExecutedCommandFact = {
			command: cmd.slice(0, COMMAND_PREVIEW_MAX_CHARS),
			...(entry.exitCode !== undefined ? { exitCode: entry.exitCode } : {}),
			...(entry.failed !== undefined ? { failed: entry.failed } : {}),
		};
		const prev = deduped[deduped.length - 1];
		if (
			prev &&
			prev.command === normalized.command &&
			prev.exitCode === normalized.exitCode &&
			prev.failed === normalized.failed
		) {
			continue;
		}
		deduped.push(normalized);
	}
	return deduped.length > DIGEST_MAX_COMMANDS ? deduped.slice(-DIGEST_MAX_COMMANDS) : deduped;
}

/** Build a normalized `ExternalExecutionDigest`, or `undefined` when nothing was observed. */
export function buildExecutionDigest(input: {
	turns?: number;
	toolCalls?: number;
	commands?: readonly ExecutedCommandFact[];
	filesEdited?: Iterable<string>;
	deniedActions?: readonly string[];
}): ExternalExecutionDigest | undefined {
	const turns = input.turns && input.turns > 0 ? Math.floor(input.turns) : undefined;
	const toolCalls = input.toolCalls && input.toolCalls > 0 ? Math.floor(input.toolCalls) : undefined;
	const commands = input.commands ? compactCommands(input.commands) : [];
	const filesEdited = input.filesEdited
		? Array.from(new Set(Array.from(input.filesEdited, (file) => file.trim()).filter(Boolean))).slice(
				0,
				DIGEST_MAX_FILES_EDITED,
			)
		: [];
	const deniedActions = input.deniedActions ? input.deniedActions.map((entry) => entry.trim()).filter(Boolean) : [];
	if (!turns && !toolCalls && commands.length === 0 && filesEdited.length === 0 && deniedActions.length === 0) {
		return undefined;
	}
	return {
		...(turns !== undefined ? { turns } : {}),
		...(toolCalls !== undefined ? { toolCalls } : {}),
		...(commands.length > 0 ? { commands } : {}),
		...(filesEdited.length > 0 ? { filesEdited } : {}),
		...(deniedActions.length > 0 ? { deniedActions } : {}),
	};
}

function formatCommandFact(fact: ExecutedCommandFact): string {
	if (fact.exitCode !== undefined) {
		return fact.exitCode === 0 ? `${fact.command} (ok)` : `${fact.command} (exit ${fact.exitCode})`;
	}
	if (fact.failed === true) return `${fact.command} (failed)`;
	if (fact.failed === false) return `${fact.command} (ok)`;
	return fact.command;
}

/** Compact, single-line runtime-observed execution summary for wakes, task briefs, and `show` (spec 075 D10). */
export function formatExecutionDigest(digest: ExternalExecutionDigest | undefined): string | undefined {
	if (!digest) return undefined;
	const parts: string[] = [];
	const counts: string[] = [];
	if (digest.turns && digest.turns > 0) counts.push(`${digest.turns} ${digest.turns === 1 ? "turn" : "turns"}`);
	if (digest.toolCalls && digest.toolCalls > 0) {
		counts.push(`${digest.toolCalls} ${digest.toolCalls === 1 ? "tool call" : "tool calls"}`);
	}
	if (counts.length > 0) parts.push(counts.join(", "));
	if (digest.commands && digest.commands.length > 0) {
		parts.push(`commands: ${digest.commands.map(formatCommandFact).join(", ")}`);
	}
	if (digest.filesEdited && digest.filesEdited.length > 0) {
		const shown = digest.filesEdited.slice(0, DIGEST_SHOW_FILES_EDITED).join(", ");
		const extra =
			digest.filesEdited.length > DIGEST_SHOW_FILES_EDITED
				? ` (+${digest.filesEdited.length - DIGEST_SHOW_FILES_EDITED} more)`
				: "";
		parts.push(`edited: ${shown}${extra}`);
	}
	if (digest.deniedActions && digest.deniedActions.length > 0) {
		const shown = digest.deniedActions.slice(0, DIGEST_SHOW_DENIED).join(", ");
		const extra =
			digest.deniedActions.length > DIGEST_SHOW_DENIED
				? ` (+${digest.deniedActions.length - DIGEST_SHOW_DENIED} more)`
				: "";
		parts.push(`denied: ${shown}${extra}`);
	}
	return parts.length > 0 ? parts.join(" | ") : undefined;
}
