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
	expandPlaceholders,
	formatDroppedPlaceholderWarnings,
	formatToolProgressLabel,
	isNonNegativeFiniteNumber,
	nonEmptyTrimmedString,
	normalizeCommandPreview,
	type ParseOutcomeInput,
	parseOutcomeFromText,
	selectPartialOutput,
	verifyResumedSession,
} from "./harness.js";
import { collectPiInvocationWarnings, piCliRoleWarnings, scanPiFlags } from "./pi-cli-flags.js";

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

const PI_SHELL_TOOL_NAMES = new Set(["bash", "powershell"]);
const PI_EDIT_TOOL_NAMES = new Set(["edit", "write"]);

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
	model?: string;
	usage?: ParsedPiUsage;
}

function parseAssistantMessage(message: Record<string, unknown>): ParsedAssistantMessage {
	const content = Array.isArray(message.content) ? message.content : [];
	const textParts: string[] = [];
	let hasNonTextActivity = false;
	for (const part of content) {
		if (!isRecord(part) || typeof part.type !== "string") continue;
		if (part.type === "text" && typeof part.text === "string") textParts.push(part.text);
		else if (part.type === "toolCall" || part.type === "thinking") hasNonTextActivity = true;
	}
	const rawModel = nonEmptyTrimmedString(message.responseModel) ?? nonEmptyTrimmedString(message.model);
	const rawProvider = nonEmptyTrimmedString(message.provider);
	const model = rawModel
		? rawProvider && !rawModel.startsWith(`${rawProvider}/`)
			? `${rawProvider}/${rawModel}`
			: rawModel
		: undefined;
	return {
		text: textParts.join(""),
		hasNonTextActivity,
		stopReason: nonEmptyTrimmedString(message.stopReason),
		errorMessage: nonEmptyTrimmedString(message.errorMessage),
		model,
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

export const piCliHarness: ExternalHarness = {
	id: "pi-cli",
	parserVersion: 1,
	resumable: true,
	requiresProtocolTerminal: true,
	supportsImplicitVerifyThinking: true,
	acceptsSystemPromptFlag: true,
	verifiesResumeSession: true,
	roleWarnings: piCliRoleWarnings,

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
		const warnings = collectPiInvocationWarnings(scan, formatDroppedPlaceholderWarnings(dropped));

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

		const expectedResumeId = nonEmptyTrimmedString(input.expectedResumeSessionId);
		let matchedExpectedSession = false;
		let mismatchedSessionId: string | undefined;
		let model: string | undefined;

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

				if (type === "session") {
					const trimmed = nonEmptyTrimmedString(record.id);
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
						} else if (ev.type === "error" && isRecord(ev.error)) {
							const msg = nonEmptyTrimmedString(ev.error.errorMessage);
							if (msg) streamError = msg;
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
						if (parsed.model) model = parsed.model;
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
					const toolCallId = nonEmptyTrimmedString(record.toolCallId);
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
					} else if (PI_EDIT_TOOL_NAMES.has(lowerName)) {
						const editedPath = nonEmptyTrimmedString(args?.path);
						if (editedPath) filesEdited.add(editedPath);
					}
					return;
				}

				if (type === "tool_execution_end" && typeof record.toolName === "string") {
					observedExecutionActivity = true;
					const toolCallId = nonEmptyTrimmedString(record.toolCallId);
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
					} else {
						const msg = nonEmptyTrimmedString(record.errorMessage);
						if (msg) compactionError = msg;
					}
					return;
				}

				if (type === "entry_appended" && isRecord(record.entry) && record.entry.type === "usage") {
					recordUsage(parsePiUsage(record.entry.usage));
					return;
				}

				if (type === "auto_retry_end") {
					if (record.success === false) {
						const msg = nonEmptyTrimmedString(record.finalError);
						if (msg) autoRetryFinalError = msg;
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

				const verified = verifyResumedSession({
					harnessId: "pi-cli",
					sessionNoun: "session",
					expectedResumeId,
					matchedExpected: matchedExpectedSession,
					mismatchedId: mismatchedSessionId,
					parsedAnyLine,
					terminalSeen,
					protocolStatus,
					errorMessage,
					fallbackSessionId: hasPersistedMessage ? headerSessionId : undefined,
				});
				const sessionId = verified.sessionId;
				protocolStatus = verified.protocolStatus;
				errorMessage = verified.errorMessage;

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
					...(model ? { model } : {}),
					usage: hasAnyUsage ? accumulatedUsage : undefined,
					usageKnown: hasAnyUsage,
					costKnown,
					stderrTail: input.stderrTail,
					errorMessage,
					observedExecutionActivity:
						observedExecutionActivity || (parsedAnyLine && complete && errorMessage ? false : undefined),
					observedNonZeroUsage,
					execution,
					resumeMismatch: verified.resumeMismatch,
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
		return formatToolProgressLabel(
			event.toolName,
			isPlainObject(event.args) ? event.args : undefined,
			TOOL_SUBJECT_FIELDS,
		);
	},
};
