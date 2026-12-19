import { splitShellWords } from "../../shared/shell-words.js";
import { isPlainObject, isRecord } from "../../shared/type-guards.js";
import { addUsage, createEmptyUsageTotals, type UsageTotals } from "../../usage/totals.js";
import {
	type BuildInvocationResult,
	buildExecutionDigest,
	createJsonlOutcomeParser,
	type ExecutedCommandFact,
	type ExternalHarness,
	type ExternalInvocationInput,
	type ExternalOutcome,
	type ExternalOutcomeParserInput,
	type ExternalOutcomeStreamParser,
	type ExternalRoleWarningInput,
	expandPlaceholders,
	formatDroppedPlaceholderWarnings,
	normalizeCommandPreview,
	type ParseOutcomeInput,
	parseOutcomeFromText,
	selectPartialOutput,
} from "./harness.js";

/**
 * `pi-cli` harness. One prompt, one short-lived `pi --mode json` process.
 *
 * Protocol facts verified against `@earendil-works/pi-coding-agent 1.10.0`:
 * - `--mode json` selects headless print mode and reads piped stdin without needing `-p`
 *   (which consumes a following non-flag token as a prompt message).
 * - Built-in flags only accept space-separated two-token form (`--model foo`, `--thinking high`);
 *   `--flag=value` is routed into `unknownFlags`, `--effort` is ignored as unknown, and `-m` exits
 *   with `Unknown option`.
 * - `--append-system-prompt <file>` reads file contents directly and must be passed on follow-ups
 *   too so `diffSystemPromptSections` preserves the `addendum` section and KV prompt cache.
 * - Fresh runs let `pi` mint its own session id and emit it on line 1 (`{"type":"session",...}`);
 *   `SessionManager._persist` flushes the session file only after the first user/assistant message,
 *   so fresh `sessionId` is exposed only once a conversation message finishes.
 * - Follow-ups use `--session <id>` (never `--session-id`, which silently creates a new empty
 *   session with the same id when missing) and verify the header `id` via `verifiesResumeSession`.
 * - `agent_settled` is the authoritative protocol terminal event (after retries/compaction). In
 *   JSON mode, `pi` exits 0 even when the final assistant message has `stopReason` `"error"`,
 *   `"aborted"`, or `"length"`, so completion requires `agent_settled` (`!aborted`) plus a final
 *   assistant message with `stopReason === "stop"`.
 */

const PROGRESS_LABEL_MAX_CHARS = 80;
const TOOL_SUBJECT_FIELDS = [
	"command",
	"path",
	"pattern",
	"file_path",
	"target_file",
	"url",
	"query",
	"description",
] as const;

const PI_DEFAULT_TOOLS = ["read", "bash", "edit", "write"] as const;
const PI_WRITE_TOOLS = new Set(["bash", "powershell", "edit", "write"]);
const PI_SHELL_TOOL_NAMES = new Set(["bash", "powershell"]);
const PI_EDIT_TOOL_NAMES = new Set(["edit", "write"]);

/** Flags that consume the next argv token as their value in `pi`'s `parseArgs`. */
const PI_VALUE_FLAGS = new Set([
	"--mode",
	"--model",
	"--provider",
	"--thinking",
	"--api-key",
	"--system-prompt",
	"--append-system-prompt",
	"--name",
	"-n",
	"--session",
	"--session-id",
	"--fork",
	"--session-dir",
	"--agent-dir",
	"--models",
	"--tools",
	"-t",
	"--exclude-tools",
	"-xt",
	"--extension",
	"-e",
	"--skill",
	"--prompt-template",
	"--theme",
	"--use-theme",
	"--tui-mode",
	"--export",
]);

/** Built-in flags that must not be written as `--flag=value` because `pi` treats them as unknown extension flags. */
const PI_BUILTIN_EQ_FLAGS = [
	"--mode=",
	"--model=",
	"--provider=",
	"--thinking=",
	"--api-key=",
	"--system-prompt=",
	"--append-system-prompt=",
	"--name=",
	"--session=",
	"--session-id=",
	"--fork=",
	"--session-dir=",
	"--agent-dir=",
	"--models=",
	"--tools=",
	"--exclude-tools=",
	"--extension=",
] as const;

const PI_SESSION_CONTROL_FLAGS = new Set(["-c", "--continue", "-r", "--resume", "--session", "--session-id", "--fork"]);

const KNOWN_PI_SIMPLE_EVENT_TYPES = new Set([
	"agent_start",
	"agent_end",
	"turn_start",
	"queue_update",
	"compaction_start",
	"compaction_end",
	"auto_retry_start",
	"auto_retry_end",
	"summarization_retry_scheduled",
	"summarization_retry_attempt_start",
	"summarization_retry_finished",
	"entry_appended",
	"session_info_changed",
	"thinking_level_changed",
	"bash_execution_update",
]);

interface PiFlagScan {
	hasModelFlag: boolean;
	hasThinkingFlag: boolean;
	modeConflict: boolean;
	hasSessionControlFlag: boolean;
	hasNoSessionFlag: boolean;
	hasPrintWithInlineArg: boolean;
	unsupportedFlagSyntax: string[];
	noTools: boolean;
	noBuiltinTools: boolean;
	noMcp: boolean;
	noExtensions: boolean;
	toolsArg?: string[];
	excludeToolsArg?: string[];
}

function splitCsvTools(value: string): string[] {
	return value
		.split(",")
		.map((item) => item.trim())
		.filter((item) => item.length > 0);
}

function scanPiFlags(tokens: readonly string[]): PiFlagScan {
	const scan: PiFlagScan = {
		hasModelFlag: false,
		hasThinkingFlag: false,
		modeConflict: false,
		hasSessionControlFlag: false,
		hasNoSessionFlag: false,
		hasPrintWithInlineArg: false,
		unsupportedFlagSyntax: [],
		noTools: false,
		noBuiltinTools: false,
		noMcp: false,
		noExtensions: false,
	};

	for (let i = 0; i < tokens.length; i += 1) {
		const token = tokens[i]!;
		if (token === "--") break;

		if (token === "-m" || token.startsWith("-m=") || token === "--effort" || token.startsWith("--effort=")) {
			scan.unsupportedFlagSyntax.push(token);
			continue;
		}
		if (PI_BUILTIN_EQ_FLAGS.some((prefix) => token.startsWith(prefix))) {
			scan.unsupportedFlagSyntax.push(token);
			if (token.startsWith("--mode=") && token.slice("--mode=".length) !== "json") {
				scan.modeConflict = true;
			}
			if (token.startsWith("--session=") || token.startsWith("--session-id=") || token.startsWith("--fork=")) {
				scan.hasSessionControlFlag = true;
			}
			continue;
		}

		if (token === "-p" || token === "--print") {
			const next = tokens[i + 1];
			if (next !== undefined && !next.startsWith("@") && (!next.startsWith("-") || next.startsWith("---"))) {
				scan.hasPrintWithInlineArg = true;
				i += 1;
			}
			continue;
		}

		if (PI_SESSION_CONTROL_FLAGS.has(token)) {
			scan.hasSessionControlFlag = true;
		}
		if (token === "--no-session") {
			scan.hasNoSessionFlag = true;
			continue;
		}
		if (token === "--no-tools" || token === "-nt") {
			scan.noTools = true;
			continue;
		}
		if (token === "--no-builtin-tools" || token === "-nbt") {
			scan.noBuiltinTools = true;
			continue;
		}
		if (token === "--no-mcp") {
			scan.noMcp = true;
			continue;
		}
		if (token === "--no-extensions" || token === "-ne") {
			scan.noExtensions = true;
			continue;
		}

		if (PI_VALUE_FLAGS.has(token)) {
			const value = i + 1 < tokens.length ? tokens[i + 1] : undefined;
			if (token === "--model" && value !== undefined) {
				scan.hasModelFlag = true;
			} else if (token === "--thinking" && value !== undefined) {
				scan.hasThinkingFlag = true;
			} else if (token === "--mode" && value !== undefined && value !== "json") {
				scan.modeConflict = true;
			} else if ((token === "--tools" || token === "-t") && value !== undefined) {
				scan.toolsArg = splitCsvTools(value);
			} else if ((token === "--exclude-tools" || token === "-xt") && value !== undefined) {
				scan.excludeToolsArg = splitCsvTools(value);
			}
			if (value !== undefined) i += 1;
		}
	}

	return scan;
}

function wildcardMatches(pattern: string, candidate: string): boolean {
	if (!pattern.includes("*")) return pattern === candidate;
	const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
	return new RegExp(`^${escaped}$`).test(candidate);
}

/** Whether built-in write tools (`bash`, `powershell`, `edit`, `write`) remain enabled under `scan`. */
function builtinWriteToolsEnabled(scan: PiFlagScan): boolean {
	let active: string[];
	if (scan.toolsArg) {
		const isModifierList = scan.toolsArg.every((entry) => entry.startsWith("+") || entry.startsWith("-"));
		if (isModifierList) {
			active = scan.noTools || scan.noBuiltinTools ? [] : [...PI_DEFAULT_TOOLS];
			for (const entry of scan.toolsArg) {
				const name = entry.slice(1);
				const idx = active.indexOf(name);
				if (entry.startsWith("+") && idx === -1 && name) active.push(name);
				else if (entry.startsWith("-") && idx !== -1) active.splice(idx, 1);
			}
		} else {
			active = [...scan.toolsArg];
		}
	} else {
		active = scan.noTools || scan.noBuiltinTools ? [] : [...PI_DEFAULT_TOOLS];
	}

	const excluded = scan.excludeToolsArg ?? [];
	for (const writeTool of PI_WRITE_TOOLS) {
		const included = active.some((entry) => wildcardMatches(entry, writeTool));
		if (!included) continue;
		const denied = excluded.some((pattern) => wildcardMatches(pattern, writeTool));
		if (!denied) return true;
	}
	return false;
}

function collapseWhitespace(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

interface ParsedPiUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	total: number;
	cost: UsageTotals["cost"];
	hasCost: boolean;
}

function parsePiUsage(raw: unknown): ParsedPiUsage | undefined {
	if (!isPlainObject(raw)) return undefined;
	if (!isNonNegativeFiniteNumber(raw.input)) return undefined;
	if (!isNonNegativeFiniteNumber(raw.output)) return undefined;
	if (raw.cacheRead !== undefined && !isNonNegativeFiniteNumber(raw.cacheRead)) return undefined;
	if (raw.cacheWrite !== undefined && !isNonNegativeFiniteNumber(raw.cacheWrite)) return undefined;
	if (raw.totalTokens !== undefined && !isNonNegativeFiniteNumber(raw.totalTokens)) return undefined;

	const input = raw.input;
	const output = raw.output;
	const cacheRead = raw.cacheRead ?? 0;
	const cacheWrite = raw.cacheWrite ?? 0;
	const total = raw.totalTokens ?? input + output + cacheRead + cacheWrite;

	let hasCost = false;
	const cost: UsageTotals["cost"] = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	if (isPlainObject(raw.cost) && isNonNegativeFiniteNumber(raw.cost.total)) {
		hasCost = true;
		cost.input = isNonNegativeFiniteNumber(raw.cost.input) ? raw.cost.input : 0;
		cost.output = isNonNegativeFiniteNumber(raw.cost.output) ? raw.cost.output : 0;
		cost.cacheRead = isNonNegativeFiniteNumber(raw.cost.cacheRead) ? raw.cost.cacheRead : 0;
		cost.cacheWrite = isNonNegativeFiniteNumber(raw.cost.cacheWrite) ? raw.cost.cacheWrite : 0;
		cost.total = raw.cost.total;
	}

	return { input, output, cacheRead, cacheWrite, total, cost, hasCost };
}

function isNonZeroPiUsage(usage: ParsedPiUsage): boolean {
	return (
		usage.input > 0 ||
		usage.output > 0 ||
		usage.cacheRead > 0 ||
		usage.cacheWrite > 0 ||
		usage.total > 0 ||
		usage.cost.total > 0
	);
}

function isKnownPiEvent(record: Record<string, unknown>): boolean {
	const type = record.type;
	if (typeof type !== "string") return false;
	if (type === "session") return typeof record.id === "string";
	if (type === "message_start" || type === "message_end" || type === "turn_end") return isRecord(record.message);
	if (type === "message_update") return isRecord(record.assistantMessageEvent);
	if (type === "agent_settled") return typeof record.aborted === "boolean";
	if (type === "tool_execution_start" || type === "tool_execution_update" || type === "tool_execution_end") {
		return typeof record.toolName === "string";
	}
	return KNOWN_PI_SIMPLE_EVENT_TYPES.has(type);
}

interface ParsedAssistantMessage {
	text: string;
	hasNonTextActivity: boolean;
	stopReason?: string;
	errorMessage?: string;
	usage?: ParsedPiUsage;
}

function parseAssistantMessage(message: Record<string, unknown>): ParsedAssistantMessage {
	const content = Array.isArray(message.content) ? message.content : [];
	const textParts: string[] = [];
	let hasNonTextActivity = false;
	for (const part of content) {
		if (!isRecord(part) || typeof part.type !== "string") continue;
		if (part.type === "text" && typeof part.text === "string") {
			textParts.push(part.text);
		} else if (part.type === "toolCall" || part.type === "thinking") {
			hasNonTextActivity = true;
		}
	}
	const stopReason =
		typeof message.stopReason === "string" && message.stopReason.trim() ? message.stopReason : undefined;
	const errorMessage =
		typeof message.errorMessage === "string" && message.errorMessage.trim() ? message.errorMessage.trim() : undefined;
	return {
		text: textParts.join(""),
		hasNonTextActivity,
		stopReason,
		errorMessage,
		usage: parsePiUsage(message.usage),
	};
}

function extractBashExitCode(result: unknown): number | undefined {
	if (!isRecord(result)) return undefined;
	const structured = result.structuredContent;
	if (!isRecord(structured)) return undefined;
	const code = structured.exit_code;
	return typeof code === "number" && Number.isInteger(code) ? code : undefined;
}

function formatProgressLabel(toolName: string, args: Record<string, unknown> | undefined): string | undefined {
	const name = collapseWhitespace(toolName);
	if (!name) return undefined;
	let subject: string | undefined;
	if (args) {
		for (const field of TOOL_SUBJECT_FIELDS) {
			const value = args[field];
			if (typeof value !== "string") continue;
			const raw = field === "command" ? (value.split(/\r?\n/)[0] ?? "") : value;
			const collapsed = collapseWhitespace(raw);
			if (collapsed) {
				subject = collapsed;
				break;
			}
		}
	}
	return collapseWhitespace(subject ? `${name} ${subject}` : name).slice(0, PROGRESS_LABEL_MAX_CHARS);
}

export const piCliHarness: ExternalHarness = {
	id: "pi-cli",
	parserVersion: 1,
	resumable: true,
	requiresProtocolTerminal: true,
	supportsImplicitVerifyThinking: true,
	acceptsSystemPromptFlag: true,
	verifiesResumeSession: true,

	roleWarnings(input: ExternalRoleWarningInput): string[] {
		const tokens = splitShellWords(input.command);
		const scan = scanPiFlags(tokens.slice(1));
		const warnings: string[] = [];

		if (scan.modeConflict) {
			warnings.push(
				`${input.entryName}: --mode must be json for pi-cli; Pipiclaw appends --mode json and parses JSONL session events`,
			);
		}
		if (scan.hasSessionControlFlag) {
			warnings.push(
				`${input.entryName}: -c, --continue, -r, --resume, --session, --session-id, and --fork conflict with Pipiclaw's managed sessions and follow_up resumption`,
			);
		}
		if (scan.hasNoSessionFlag) {
			warnings.push(
				`${input.entryName}: --no-session disables session persistence on disk, so follow_up will not be able to resume runs from this role`,
			);
		}
		if (scan.hasPrintWithInlineArg) {
			warnings.push(
				`${input.entryName}: -p/--print followed by a non-flag argument turns that argument into an extra prompt message alongside stdin in pi`,
			);
		}
		if (scan.unsupportedFlagSyntax.length > 0) {
			warnings.push(
				`${input.entryName}: unsupported pi flag syntax (${scan.unsupportedFlagSyntax.join(", ")}); pi rejects -m, ignores --effort, and treats --flag=value on built-in flags as unknown extension flags — use space-separated --model <m> / --thinking <level> / --tools <list>`,
			);
		}

		const canWriteBuiltin = builtinWriteToolsEnabled(scan);
		if (input.mutates === "read") {
			if (canWriteBuiltin) {
				warnings.push(
					`${input.entryName}: pi enables read, bash, edit, and write by default without confirmation prompts; pass --tools read,grep,find,ls --no-mcp --no-extensions so this read role cannot modify files outside the workspace write lock`,
				);
			} else if (!scan.noMcp || !scan.noExtensions) {
				warnings.push(
					`${input.entryName}: --tools restricts built-in write tools, but pi still loads MCP servers and extensions unless --no-mcp and --no-extensions are passed; verify installed tools/extensions are read-only or add both flags`,
				);
			}
		} else if (
			input.mutates === "write" &&
			!canWriteBuiltin &&
			(scan.noTools || scan.noBuiltinTools || scan.toolsArg || scan.excludeToolsArg)
		) {
			warnings.push(
				`${input.entryName}: command disables built-in write tools (bash, edit, write), so this mutates: write role may be unable to modify files`,
			);
		}

		return warnings;
	},

	buildInvocation(input: ExternalInvocationInput): BuildInvocationResult {
		if (input.argv.length === 0) {
			throw new Error("pi-cli: command produced no argv tokens");
		}
		const [executable, ...rest] = input.argv;
		const thinking = input.thinkingLevel;

		const {
			argv: expandedRest,
			used,
			dropped,
		} = expandPlaceholders(rest, {
			$MODEL: input.model,
			$EFFORT: thinking,
			$PROMPT_FILE: input.promptFile,
			$SYSTEM_PROMPT_FILE: input.systemPromptFile,
		});

		const scan = scanPiFlags(expandedRest);
		const warnings = formatDroppedPlaceholderWarnings(dropped);
		if (scan.modeConflict) {
			warnings.push(
				"Appended --mode json; the command already set a different --mode, and settlement parses JSONL events.",
			);
		}
		if (scan.hasSessionControlFlag) {
			warnings.push(
				"Command includes a pi session flag (-c/--continue/-r/--resume/--session/--session-id/--fork); pinning or resuming a session in the role command can share state across runs and conflict with runtime follow_up resumption.",
			);
		}
		if (scan.hasNoSessionFlag) {
			warnings.push(
				"Command includes --no-session; pi will not persist sessions to disk, so follow_up cannot resume.",
			);
		}
		if (scan.hasPrintWithInlineArg) {
			warnings.push(
				"Command includes -p/--print with a following non-flag argument; pi treats that argument as an extra prompt message alongside stdin.",
			);
		}
		if (scan.unsupportedFlagSyntax.length > 0) {
			warnings.push(
				`Command uses unsupported pi flag syntax (${scan.unsupportedFlagSyntax.join(", ")}); pi requires space-separated built-in flags (e.g. --model <m>, --thinking <level>).`,
			);
		}

		const injected: string[] = ["--mode", "json"];
		if (input.model && !scan.hasModelFlag && !used.has("$MODEL")) {
			injected.push("--model", input.model);
		}
		if (thinking && !scan.hasThinkingFlag && !used.has("$EFFORT")) {
			injected.push("--thinking", thinking);
		}
		if (!used.has("$SYSTEM_PROMPT_FILE") && input.systemPromptFile) {
			injected.push("--append-system-prompt", input.systemPromptFile);
		}
		if (input.resumeSessionId) {
			injected.push("--session", input.resumeSessionId);
		}

		// Preserve `--` end-of-options semantics when present in a custom wrapper/command.
		const doubleDashIndex = expandedRest.indexOf("--");
		const args =
			doubleDashIndex === -1
				? [...expandedRest, ...injected]
				: [...expandedRest.slice(0, doubleDashIndex), ...injected, ...expandedRest.slice(doubleDashIndex)];

		return {
			executable,
			args,
			resumable: !scan.hasNoSessionFlag,
			defaultEnv: {
				PI_SKIP_VERSION_CHECK: "1",
			},
			warnings: warnings.length > 0 ? warnings : undefined,
		};
	},

	createOutcomeParser(input: ExternalOutcomeParserInput): ExternalOutcomeStreamParser {
		let headerSessionId: string | undefined;
		let hasPersistedMessage = false;
		let terminalSeen = false;
		let settledAborted = false;
		let protocolStatus: ExternalOutcome["protocolStatus"] = "absent";
		let errorMessage: string | undefined;
		let observedExecutionActivity = false;
		let observedNonZeroUsage = false;

		const expectedResumeId = input.expectedResumeSessionId?.trim() || undefined;
		let matchedExpectedSession = false;
		let mismatchedSessionId: string | undefined;
		let resumeMismatch = false;

		const accumulatedUsage = createEmptyUsageTotals();
		let hasAnyUsage = false;
		let hasAnyCost = false;
		let inFlightUsage: ParsedPiUsage | undefined;
		const inFlightTextBlocks = new Map<number, string>();

		let turnStarts = 0;
		let turnEnds = 0;
		let assistantTurns = 0;
		let lastAssistant: ParsedAssistantMessage | undefined;
		const assistantTexts: string[] = [];
		let streamError: string | undefined;
		let autoRetryFinalError: string | undefined;
		let compactionError: string | undefined;

		const seenToolCallIds = new Set<string>();
		let anonymousToolCalls = 0;
		const commands: ExecutedCommandFact[] = [];
		const commandsByToolId = new Map<string, ExecutedCommandFact>();
		const filesEdited = new Set<string>();

		const recordUsage = (parsed: ParsedPiUsage | undefined) => {
			if (!parsed) return;
			addUsage(accumulatedUsage, parsed);
			hasAnyUsage = true;
			if (parsed.hasCost) hasAnyCost = true;
			if (isNonZeroPiUsage(parsed)) observedNonZeroUsage = true;
		};

		return createJsonlOutcomeParser({
			isKnownFrame: isKnownPiEvent,
			onRecord(record) {
				const type = record.type;

				if (type === "session" && typeof record.id === "string") {
					const trimmed = record.id.trim();
					if (trimmed) {
						headerSessionId = trimmed;
						if (expectedResumeId) {
							if (trimmed === expectedResumeId) matchedExpectedSession = true;
							else mismatchedSessionId ??= trimmed;
						}
					}
					return;
				}

				if (type === "turn_start") {
					turnStarts += 1;
					return;
				}
				if (type === "turn_end") {
					turnEnds += 1;
					return;
				}

				if (type === "message_start" && isRecord(record.message)) {
					if (record.message.role === "assistant") {
						inFlightTextBlocks.clear();
						inFlightUsage = undefined;
					}
					return;
				}

				if (type === "message_update") {
					const parsedUpdateUsage = parsePiUsage(record.usage);
					if (parsedUpdateUsage) {
						inFlightUsage = parsedUpdateUsage;
						if (isNonZeroPiUsage(parsedUpdateUsage)) observedNonZeroUsage = true;
					}
					const ev = record.assistantMessageEvent;
					if (isRecord(ev) && typeof ev.type === "string") {
						const contentIndex =
							typeof ev.contentIndex === "number" && Number.isInteger(ev.contentIndex) && ev.contentIndex >= 0
								? ev.contentIndex
								: 0;
						if (ev.type === "text_delta" && typeof ev.delta === "string") {
							inFlightTextBlocks.set(contentIndex, (inFlightTextBlocks.get(contentIndex) ?? "") + ev.delta);
							if (ev.delta.trim()) observedExecutionActivity = true;
						} else if (ev.type === "text_end" && typeof ev.content === "string") {
							inFlightTextBlocks.set(contentIndex, ev.content);
							if (ev.content.trim()) observedExecutionActivity = true;
						} else if (
							ev.type === "thinking_delta" ||
							ev.type === "thinking_end" ||
							ev.type === "toolcall_start" ||
							ev.type === "toolcall_end"
						) {
							observedExecutionActivity = true;
						} else if (
							ev.type === "error" &&
							isRecord(ev.error) &&
							typeof ev.error.errorMessage === "string" &&
							ev.error.errorMessage.trim()
						) {
							streamError = ev.error.errorMessage.trim();
						}
					}
					return;
				}

				if (type === "message_end" && isRecord(record.message)) {
					const role = record.message.role;
					if (role === "user") {
						hasPersistedMessage = true;
					} else if (role === "assistant") {
						hasPersistedMessage = true;
						assistantTurns += 1;
						inFlightTextBlocks.clear();
						inFlightUsage = undefined;

						const parsed = parseAssistantMessage(record.message);
						recordUsage(parsed.usage);
						observedExecutionActivity ||= Boolean(parsed.text.trim()) || parsed.hasNonTextActivity;
						lastAssistant = parsed;
						if (parsed.text.trim() && parsed.stopReason !== "error") {
							assistantTexts.push(parsed.text);
						}
					} else if (role === "toolResult") {
						recordUsage(parsePiUsage(record.message.usage));
					}
					return;
				}

				if (type === "tool_execution_start" && typeof record.toolName === "string") {
					observedExecutionActivity = true;
					const toolCallId =
						typeof record.toolCallId === "string" && record.toolCallId.trim()
							? record.toolCallId.trim()
							: undefined;
					if (toolCallId) seenToolCallIds.add(toolCallId);
					else anonymousToolCalls += 1;

					const lowerName = record.toolName.trim().toLowerCase();
					const args = isRecord(record.args) ? record.args : undefined;
					if (PI_SHELL_TOOL_NAMES.has(lowerName) && typeof args?.command === "string") {
						const preview = normalizeCommandPreview(args.command);
						if (preview) {
							const fact: ExecutedCommandFact = { command: preview };
							commands.push(fact);
							if (toolCallId) commandsByToolId.set(toolCallId, fact);
						}
					} else if (PI_EDIT_TOOL_NAMES.has(lowerName) && typeof args?.path === "string" && args.path.trim()) {
						filesEdited.add(args.path.trim());
					}
					return;
				}

				if (type === "tool_execution_end" && typeof record.toolName === "string") {
					observedExecutionActivity = true;
					const toolCallId =
						typeof record.toolCallId === "string" && record.toolCallId.trim()
							? record.toolCallId.trim()
							: undefined;
					if (toolCallId) seenToolCallIds.add(toolCallId);

					const lowerName = record.toolName.trim().toLowerCase();
					if (PI_SHELL_TOOL_NAMES.has(lowerName)) {
						const fact = toolCallId ? commandsByToolId.get(toolCallId) : undefined;
						if (fact) {
							const exitCode = extractBashExitCode(record.result);
							if (exitCode !== undefined) fact.exitCode = exitCode;
							fact.failed = record.isError === true ? true : exitCode !== undefined ? exitCode !== 0 : false;
						}
					}
					return;
				}

				if (type === "compaction_end") {
					if (isRecord(record.result)) {
						recordUsage(parsePiUsage(record.result.usage));
					} else if (typeof record.errorMessage === "string" && record.errorMessage.trim()) {
						compactionError = record.errorMessage.trim();
					}
					return;
				}

				if (type === "entry_appended" && isRecord(record.entry) && record.entry.type === "usage") {
					recordUsage(parsePiUsage(record.entry.usage));
					return;
				}

				if (type === "auto_retry_end") {
					if (record.success === false && typeof record.finalError === "string" && record.finalError.trim()) {
						autoRetryFinalError = record.finalError.trim();
					} else if (record.success === true) {
						autoRetryFinalError = undefined;
					}
					return;
				}

				if (type === "agent_settled" && typeof record.aborted === "boolean") {
					terminalSeen = true;
					settledAborted = record.aborted;
				}
			},
			finish({ parsedAnyLine, hasNonWhitespace, complete }) {
				// Fold mid-stream usage only if the process died before `message_end` finalized that turn.
				if (inFlightUsage) {
					recordUsage(inFlightUsage);
				}

				if (!parsedAnyLine && hasNonWhitespace) {
					protocolStatus = "unparsable";
				} else if (terminalSeen) {
					if (settledAborted) {
						protocolStatus = "failed";
						errorMessage = lastAssistant?.errorMessage ?? "pi-cli run was aborted";
					} else if (!lastAssistant) {
						protocolStatus = "failed";
						errorMessage =
							autoRetryFinalError ??
							streamError ??
							compactionError ??
							(input.stderrTail?.trim() || "pi-cli settled without producing an assistant response");
					} else if (lastAssistant.stopReason === "stop") {
						protocolStatus = "completed";
						errorMessage = undefined;
					} else if (lastAssistant.stopReason === "error") {
						protocolStatus = "failed";
						errorMessage =
							lastAssistant.errorMessage ?? autoRetryFinalError ?? streamError ?? "pi-cli reported an error";
					} else if (lastAssistant.stopReason === "aborted") {
						protocolStatus = "failed";
						errorMessage = lastAssistant.errorMessage ?? "pi-cli assistant response was aborted";
					} else if (lastAssistant.stopReason === "length") {
						protocolStatus = "failed";
						errorMessage =
							lastAssistant.errorMessage ??
							"pi-cli response was truncated: the model reached its output token limit";
					} else {
						protocolStatus = "failed";
						errorMessage =
							lastAssistant.errorMessage ??
							`pi-cli ended with unexpected stopReason "${lastAssistant.stopReason ?? "unknown"}"`;
					}
				}

				let sessionId: string | undefined;
				if (expectedResumeId) {
					if (mismatchedSessionId !== undefined) {
						resumeMismatch = true;
						protocolStatus = "failed";
						sessionId = undefined;
						errorMessage = `pi-cli session mismatch: expected session "${expectedResumeId}" but CLI reported "${mismatchedSessionId}". Inspect events.jsonl/stderr.log and start a new delegation with full context.`;
					} else if (!matchedExpectedSession) {
						sessionId = undefined;
						if (parsedAnyLine || terminalSeen) {
							resumeMismatch = protocolStatus === "completed";
							protocolStatus = "failed";
							const missingReason = `pi-cli session verification failed: expected session "${expectedResumeId}" was not confirmed in stream events. Inspect events.jsonl/stderr.log and start a new delegation with full context.`;
							errorMessage = errorMessage ? `${errorMessage}; ${missingReason}` : missingReason;
						}
					} else {
						sessionId = expectedResumeId;
					}
				} else if (hasPersistedMessage) {
					sessionId = headerSessionId;
				}

				if (protocolStatus !== "completed") {
					errorMessage ??=
						lastAssistant?.errorMessage ??
						autoRetryFinalError ??
						streamError ??
						compactionError ??
						(input.stderrTail?.trim() || undefined);
				}

				const inFlightText = [...inFlightTextBlocks.entries()]
					.sort(([a], [b]) => a - b)
					.map(([, text]) => text)
					.join("");
				const partialMessages = inFlightText.trim() ? [...assistantTexts, inFlightText] : assistantTexts;
				const finalText =
					terminalSeen && protocolStatus === "completed"
						? (lastAssistant?.text ?? "")
						: lastAssistant?.text || selectPartialOutput(partialMessages);

				const costKnown = hasAnyCost && (accumulatedUsage.cost.total > 0 || accumulatedUsage.total === 0);
				const execution = buildExecutionDigest({
					turns: Math.max(turnStarts, turnEnds, assistantTurns),
					toolCalls: seenToolCallIds.size + anonymousToolCalls,
					commands,
					filesEdited,
				});

				return {
					finalText,
					terminalSeen,
					protocolStatus,
					exitCode: input.exitCode,
					sessionId,
					usage: hasAnyUsage ? accumulatedUsage : undefined,
					usageKnown: hasAnyUsage,
					costKnown,
					stderrTail: input.stderrTail,
					errorMessage,
					observedExecutionActivity:
						observedExecutionActivity || (parsedAnyLine && complete && errorMessage ? false : undefined),
					observedNonZeroUsage,
					execution,
					resumeMismatch,
				};
			},
		});
	},

	parseOutcome(input: ParseOutcomeInput): ExternalOutcome {
		return parseOutcomeFromText(this, input);
	},

	toProgressLabel(line: string): string | undefined {
		let event: unknown;
		try {
			event = JSON.parse(line.trim());
		} catch {
			return undefined;
		}
		if (!isPlainObject(event)) return undefined;
		if (event.type !== "tool_execution_start" && event.type !== "tool_execution_update") return undefined;
		if (typeof event.toolName !== "string") return undefined;
		return formatProgressLabel(event.toolName, isPlainObject(event.args) ? event.args : undefined);
	},
};
