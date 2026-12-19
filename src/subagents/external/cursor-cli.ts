import { splitShellWords } from "../../shared/shell-words.js";
import { isPlainObject } from "../../shared/type-guards.js";
import {
	type BuildInvocationResult,
	buildExecutionDigest,
	createJsonlOutcomeParser,
	detectExistingFlags,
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
	outputFormatConflicts,
	type ParseOutcomeInput,
	parseOutcomeFromText,
	verifyResumedSession,
} from "./harness.js";

/**
 * `cursor-cli` harness. One prompt, one short-lived `agent -p` process. The CLI assigns
 * the session id in `system/init`; this adapter never invents one. Effort is not a separate flag:
 * it is folded into the model id (`name[effort=high]`). Print mode does not write files unless the
 * role command passes `-f`, `--force`, or `--yolo` — those are not appended here.
 *
 * Event shapes follow the Cursor CLI stream-json docs and `agent --help` for 2026.10.22-27dcf5f.
 * `parseOutcome` degrades on schema drift; it does not throw.
 */

const THINKING_LEVEL_TO_CURSOR_EFFORT: Record<string, string> = {
	off: "low",
	minimal: "low",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "max",
};

const PROGRESS_LABEL_MAX_CHARS = 80;
const TOOL_SUBJECT_FIELDS = ["command", "path", "file_path", "target_file", "pattern", "url", "query"] as const;

function toCursorEffort(level: string): string {
	return THINKING_LEVEL_TO_CURSOR_EFFORT[level] ?? level;
}

/** A single trailing `[...]` list. `auto` and anything else that contains `[` is left untouched. */
function decorateCursorModel(model: string, effort: string): { model: string; warning?: string } {
	if (model.trim() === "auto") {
		return {
			model,
			warning: 'Left model id "auto" unchanged: the auto router does not accept [effort=...] overrides.',
		};
	}
	if (!model.includes("[")) return { model: `${model}[effort=${effort}]` };
	const match = /^([^[\]]*)\[([^[\]]*)\]$/.exec(model);
	if (!match) {
		return {
			model,
			warning: `Left model id "${model}" unchanged: it contains "[" but is not a single trailing bracket list, so effort= was not added.`,
		};
	}
	const inner = match[2] ?? "";
	if (/(?:^|,)\s*effort=/.test(inner)) {
		return {
			model,
			warning: `Left model id "${model}" unchanged: its bracket list already sets effort=.`,
		};
	}
	const nextInner = inner.trim() === "" ? `effort=${effort}` : `${inner},effort=${effort}`;
	return { model: `${match[1]}[${nextInner}]` };
}

const FORCE_TOKENS = new Set(["-f", "--force", "--yolo"]);

function hasWorktreeToken(token: string): boolean {
	return token === "--worktree" || token === "-w" || token.startsWith("--worktree=");
}

function hasTrustFlag(argv: string[]): boolean {
	return argv.some((token) => token === "--trust" || token.startsWith("--trust="));
}

function collapseWhitespace(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function subjectFromArgs(args: Record<string, unknown>): string | undefined {
	for (const field of TOOL_SUBJECT_FIELDS) {
		const value = args[field];
		if (typeof value !== "string") continue;
		const subject = field === "command" ? value.split("\n")[0] : value;
		const collapsed = subject ? collapseWhitespace(subject) : "";
		if (collapsed) return collapsed;
	}
	return undefined;
}

function formatProgressLabel(verb: string, subject: string | undefined): string | undefined {
	const text = collapseWhitespace(subject ? `${verb} ${subject}` : verb);
	if (!text) return undefined;
	return text.slice(0, PROGRESS_LABEL_MAX_CHARS);
}

function argumentsObject(value: unknown): Record<string, unknown> | undefined {
	if (isPlainObject(value)) return value;
	if (typeof value !== "string") return undefined;
	try {
		const parsed: unknown = JSON.parse(value);
		return isPlainObject(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function labelFromToolPayload(payload: Record<string, unknown>): string | undefined {
	const fn = payload.function;
	if (isPlainObject(fn) && typeof fn.name === "string" && fn.name.trim()) {
		const args = argumentsObject(fn.arguments);
		return formatProgressLabel(fn.name.trim(), args ? subjectFromArgs(args) : undefined);
	}
	for (const key of Object.keys(payload)) {
		if (!key.endsWith("ToolCall")) continue;
		const verb = key.slice(0, -"ToolCall".length);
		if (!verb) continue;
		const value = payload[key];
		const args = isPlainObject(value) && isPlainObject(value.args) ? value.args : undefined;
		return formatProgressLabel(verb, args ? subjectFromArgs(args) : undefined);
	}
	return undefined;
}

function assistantText(record: Record<string, unknown>): string | undefined {
	const message = record.message;
	if (!isPlainObject(message) || !Array.isArray(message.content)) return undefined;
	const text = message.content
		.filter(
			(part): part is { type: "text"; text: string } =>
				isPlainObject(part) && part.type === "text" && typeof part.text === "string",
		)
		.map((part) => part.text)
		.join("");
	return text.trim() ? text : undefined;
}

const CURSOR_SHELL_TOOL_NAMES = new Set(["shell", "bash", "run_terminal_cmd", "run_command", "terminal"]);
const CURSOR_EDIT_TOOL_NAMES = new Set([
	"edit",
	"write",
	"edit_file",
	"write_file",
	"search_replace",
	"str_replace",
	"apply_patch",
]);
const CURSOR_PATH_FIELDS = ["path", "file_path", "target_file"] as const;

function firstCursorString(args: Record<string, unknown>, fields: readonly string[]): string | undefined {
	for (const field of fields) {
		const value = args[field];
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return undefined;
}

function extractCursorToolCall(payload: Record<string, unknown>):
	| {
			name: string;
			args?: Record<string, unknown>;
			result?: Record<string, unknown>;
	  }
	| undefined {
	const fn = payload.function;
	if (isPlainObject(fn) && typeof fn.name === "string" && fn.name.trim()) {
		return { name: fn.name.trim(), args: argumentsObject(fn.arguments) };
	}
	for (const key of Object.keys(payload)) {
		if (!key.endsWith("ToolCall")) continue;
		const verb = key.slice(0, -"ToolCall".length);
		if (!verb) continue;
		const value = payload[key];
		if (!isPlainObject(value)) return { name: verb };
		return {
			name: verb,
			args: isPlainObject(value.args) ? value.args : undefined,
			result: isPlainObject(value.result) ? value.result : undefined,
		};
	}
	return undefined;
}

function cursorCommandOutcome(
	event: Record<string, unknown>,
	result: Record<string, unknown> | undefined,
): { exitCode?: number; failed?: boolean } {
	const rawExit = result?.exit_code ?? result?.exitCode ?? event.exit_code ?? event.exitCode;
	const exitCode = typeof rawExit === "number" && Number.isInteger(rawExit) ? rawExit : undefined;
	if (event.is_error === true || result?.rejected !== undefined || result?.error !== undefined) {
		return { exitCode, failed: true };
	}
	if (exitCode !== undefined) return { exitCode, failed: exitCode !== 0 };
	if (result?.success !== undefined) return { failed: false };
	return {};
}

export const cursorCliHarness: ExternalHarness = {
	id: "cursor-cli",
	parserVersion: 2,
	resumable: true,
	requiresProtocolTerminal: true,
	supportsImplicitVerifyThinking: false,
	verifiesResumeSession: true,

	roleWarnings(input: ExternalRoleWarningInput): string[] {
		const tokens = splitShellWords(input.command);
		const hasForce = tokens.some((token) => FORCE_TOKENS.has(token));
		const warnings: string[] = [];
		if (input.mutates === "write" && !hasForce) {
			warnings.push(
				`${input.entryName}: print mode does not write changes to files unless command includes -f, --force, or --yolo`,
			);
		}
		if (input.mutates === "read" && hasForce) {
			warnings.push(
				`${input.entryName}: command includes -f, --force, or --yolo, so the CLI can modify files and the workspace write lock will not stop it`,
			);
		}
		if (tokens.some(hasWorktreeToken)) {
			warnings.push(
				`${input.entryName}: --worktree writes under ~/.cursor/worktrees/, outside the delegation working directory, so the workspace write lock does not cover those files`,
			);
		}
		if (input.thinkingLevel && !input.command.includes("$EFFORT")) {
			warnings.push(
				`${input.entryName}: cursor-cli folds thinkingLevel into --model <m>[effort=...], which current Cursor CLI versions reject; omit thinkingLevel and pick the reasoning tier directly in model (per \`agent models\`)`,
			);
		}
		return warnings;
	},

	buildInvocation(input: ExternalInvocationInput): BuildInvocationResult {
		if (input.argv.length === 0) {
			throw new Error("cursor-cli: command produced no argv tokens");
		}
		const [executable, ...rest] = input.argv;
		const existing = detectExistingFlags(rest);
		const effort = input.thinkingLevel ? toCursorEffort(input.thinkingLevel) : undefined;
		const {
			argv: expandedRest,
			used,
			dropped,
		} = expandPlaceholders(rest, {
			$MODEL: input.model,
			$EFFORT: effort,
			$PROMPT_FILE: input.promptFile,
			$SYSTEM_PROMPT_FILE: input.systemPromptFile,
		});

		const warnings = formatDroppedPlaceholderWarnings(dropped);
		if (outputFormatConflicts(expandedRest)) {
			warnings.push(
				"Appended --output-format stream-json; the command already set a different output format, and settlement parses stream-json.",
			);
		}

		const args = [...expandedRest, "-p", "--output-format", "stream-json"];
		const appendModel = Boolean(input.model) && !existing.model && !used.has("$MODEL");
		if (appendModel && input.model) {
			let modelArg = input.model;
			// `$EFFORT` already carries the level into the command. Decorating the model as well
			// would apply it twice. A command that already has --model/-m is not rewritten.
			if (input.thinkingLevel && !used.has("$EFFORT")) {
				const decorated = decorateCursorModel(input.model, toCursorEffort(input.thinkingLevel));
				modelArg = decorated.model;
				if (decorated.warning) warnings.push(decorated.warning);
			}
			args.push("--model", modelArg);
		} else if (input.thinkingLevel && !input.model && !existing.model) {
			warnings.push(
				"thinkingLevel is set but no model is configured and the command has no --model or -m flag; cursor-cli will use its own default model.",
			);
		} else if (input.thinkingLevel && existing.model && !used.has("$EFFORT")) {
			warnings.push(
				"thinkingLevel is set but the command already passes --model or -m, so effort= was not added. Put effort= inside that model id if this reasoning level should apply.",
			);
		}

		if (!hasTrustFlag(expandedRest)) args.push("--trust");
		if (input.resumeSessionId) args.push("--resume", input.resumeSessionId);

		return {
			executable,
			args,
			resumable: true,
			warnings: warnings.length > 0 ? warnings : undefined,
		};
	},

	createOutcomeParser(input: ExternalOutcomeParserInput): ExternalOutcomeStreamParser {
		let sessionId: string | undefined;
		let model: string | undefined;
		let terminalSeen = false;
		let protocolStatus: ExternalOutcome["protocolStatus"] = "absent";
		let errorMessage: string | undefined;
		const expectedResumeId = input.expectedResumeSessionId?.trim() || undefined;
		let matchedExpectedSession = false;
		let mismatchedSessionId: string | undefined;
		let assistantCandidate: string | undefined;
		let streamedFallback = "";
		let resultText: string | undefined;
		let observedExecutionActivity = false;
		let completeAssistantTurns = 0;
		let resultNumTurns: number | undefined;
		let toolCalls = 0;
		const commands: ExecutedCommandFact[] = [];
		const commandsByCallId = new Map<string, ExecutedCommandFact>();
		const filesEdited = new Set<string>();

		return createJsonlOutcomeParser({
			isKnownFrame: (event) =>
				(event.type === "system" && event.subtype === "init") ||
				event.type === "user" ||
				event.type === "result" ||
				event.type === "error" ||
				event.type === "tool_call" ||
				(event.type === "assistant" && isPlainObject(event.message) && Array.isArray(event.message.content)),
			onRecord(event) {
				if (typeof event.session_id === "string") {
					const trimmedSid = event.session_id.trim();
					if (trimmedSid) {
						sessionId = trimmedSid;
						if (expectedResumeId) {
							if (trimmedSid === expectedResumeId) matchedExpectedSession = true;
							else mismatchedSessionId ??= trimmedSid;
						}
					}
				}
				if (
					event.type === "system" &&
					event.subtype === "init" &&
					typeof event.model === "string" &&
					event.model.trim()
				) {
					model = event.model.trim();
				}

				if (event.type === "assistant") {
					const text = assistantText(event);
					observedExecutionActivity ||= Boolean(text);
					if (text) {
						if (!("timestamp_ms" in event || "model_call_id" in event)) {
							assistantCandidate = text;
							completeAssistantTurns += 1;
						} else {
							streamedFallback = text;
						}
					}
				}
				if (event.type === "tool_call") {
					observedExecutionActivity = true;
					const subtype = typeof event.subtype === "string" ? event.subtype : undefined;
					const payload = isPlainObject(event.tool_call) ? event.tool_call : event;
					const callId =
						typeof event.call_id === "string" && event.call_id
							? event.call_id
							: typeof event.id === "string" && event.id
								? event.id
								: undefined;
					const parsedTool = extractCursorToolCall(payload);
					const lowerName = parsedTool?.name.toLowerCase();
					if (subtype === "started" || subtype === undefined) {
						toolCalls += 1;
						if (lowerName && parsedTool?.args) {
							if (CURSOR_SHELL_TOOL_NAMES.has(lowerName) && typeof parsedTool.args.command === "string") {
								const preview = normalizeCommandPreview(parsedTool.args.command);
								if (preview) {
									const fact: ExecutedCommandFact = { command: preview };
									commands.push(fact);
									if (callId) commandsByCallId.set(callId, fact);
								}
							} else if (CURSOR_EDIT_TOOL_NAMES.has(lowerName)) {
								const filePath = firstCursorString(parsedTool.args, CURSOR_PATH_FIELDS);
								if (filePath) filesEdited.add(filePath);
							}
						}
					} else if (subtype === "completed" && lowerName && CURSOR_SHELL_TOOL_NAMES.has(lowerName)) {
						const outcome = cursorCommandOutcome(event, parsedTool?.result);
						const preview =
							typeof parsedTool?.args?.command === "string"
								? normalizeCommandPreview(parsedTool.args.command)
								: "";
						const fact =
							(callId ? commandsByCallId.get(callId) : undefined) ??
							(preview
								? [...commands]
										.reverse()
										.find((entry) => entry.command === preview && entry.failed === undefined)
								: undefined);
						if (fact) {
							if (outcome.exitCode !== undefined) fact.exitCode = outcome.exitCode;
							if (outcome.failed !== undefined) fact.failed = outcome.failed;
						}
					}
				}
				if (event.type === "error" && typeof event.message === "string" && event.message.trim()) {
					errorMessage = event.message.trim();
				}

				if (event.type === "result") {
					terminalSeen = true;
					if (typeof event.num_turns === "number" && Number.isInteger(event.num_turns) && event.num_turns > 0) {
						resultNumTurns = event.num_turns;
					}
					const subtype = typeof event.subtype === "string" ? event.subtype : undefined;
					const failed = event.is_error === true || (subtype !== undefined && subtype !== "success");
					protocolStatus = failed ? "failed" : "completed";
					if (typeof event.result === "string") resultText = event.result;
					if (failed) {
						const resultMessage = typeof event.result === "string" ? event.result.trim() : "";
						errorMessage =
							resultMessage ||
							errorMessage ||
							(subtype ? `cursor-cli reported ${subtype}` : "cursor-cli reported an error");
					} else {
						errorMessage = undefined;
						observedExecutionActivity ||= Boolean(resultText?.trim());
					}
				}
			},
			finish({ parsedAnyLine: parsedAnyObject, hasNonWhitespace, complete }) {
				if (!parsedAnyObject && hasNonWhitespace) protocolStatus = "unparsable";

				const stderr = input.stderrTail?.trim();
				if (!terminalSeen && !errorMessage && stderr) errorMessage = stderr;

				const verified = verifyResumedSession({
					harnessId: "cursor-cli",
					sessionNoun: "session",
					expectedResumeId,
					matchedExpected: matchedExpectedSession,
					mismatchedId: mismatchedSessionId,
					parsedAnyLine: parsedAnyObject,
					terminalSeen,
					protocolStatus,
					errorMessage,
					fallbackSessionId: sessionId,
				});
				sessionId = verified.sessionId;
				protocolStatus = verified.protocolStatus;
				errorMessage = verified.errorMessage;

				const fallback = resultText?.trim() ? resultText : "";
				// Keep completed runs with empty result strictly free of incremental deltas;
				// only recover streamed assistant text when the run died before a terminal event.
				const finalText = assistantCandidate || fallback || (!terminalSeen ? streamedFallback : "");
				const execution = buildExecutionDigest({
					turns: resultNumTurns ?? (completeAssistantTurns || (fallback ? 1 : 0)),
					toolCalls,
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
					usageKnown: false,
					costKnown: false,
					stderrTail: input.stderrTail,
					errorMessage,
					observedExecutionActivity:
						observedExecutionActivity || (parsedAnyObject && complete && errorMessage ? false : undefined),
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
		if (!isPlainObject(event) || event.type !== "tool_call" || event.subtype !== "started") return undefined;
		const payload = isPlainObject(event.tool_call) ? event.tool_call : event;
		return labelFromToolPayload(payload);
	},
};
