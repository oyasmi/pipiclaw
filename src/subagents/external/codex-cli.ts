import { isRecord } from "../../shared/type-guards.js";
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
	expandPlaceholders,
	finiteNonNegative,
	formatDroppedPlaceholderWarnings,
	normalizeCommandPreview,
	type ParseOutcomeInput,
	parseOutcomeFromText,
	selectPartialOutput,
	verifyResumedSession,
} from "./harness.js";

/**
 * `codex-cli` harness. One prompt, one short-lived process, NDJSON on stdout
 * (`--json -`). Chosen as the first structured harness because its process model already matches
 * D3 with nothing to reduce — no FIFO, no long-lived session to reconcile.
 *
 * The event shapes below are the design doc's D4 table, not a live-verified schema snapshot: the
 * risk section calls this out explicitly (CLI schema drift is an accepted, ongoing maintenance
 * cost). `parseOutcome` is written so a shape mismatch degrades to `unparsable` rather than
 * throwing — that contract is load-bearing, unlike the exact field names.
 */

// Codex's `thinkingLevel` values line up 1:1 with pipiclaw's own except at the bottom of the
// scale (D4's translation table): "off" has no weaker codex equivalent than "none", and "minimal"
// is model-dependent (some models 400 on it), so both clamp up to the next real level.
const THINKING_LEVEL_TO_CODEX_EFFORT: Record<string, string> = {
	off: "none",
	minimal: "low",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "max",
};

function toCodexEffort(level: string | undefined): string | undefined {
	if (!level) return undefined;
	return THINKING_LEVEL_TO_CODEX_EFFORT[level] ?? level;
}

export const codexCliHarness: ExternalHarness = {
	id: "codex-cli",
	parserVersion: 3,
	resumable: true,
	requiresProtocolTerminal: true,
	supportsImplicitVerifyThinking: true,
	verifiesResumeSession: true,

	buildInvocation(input: ExternalInvocationInput): BuildInvocationResult {
		if (input.argv.length === 0) {
			throw new Error("codex-cli: command produced no argv tokens");
		}
		const [executable, ...rest] = input.argv;
		const existing = detectExistingFlags(rest, { codexConfigFlag: true });
		const effort = toCodexEffort(input.thinkingLevel);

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

		const baseArgs = [...expandedRest];
		if (!existing.model && input.model && !used.has("$MODEL")) {
			baseArgs.push("-m", input.model);
		}
		if (!existing.effort && effort && !used.has("$EFFORT")) {
			baseArgs.push("-c", `model_reasoning_effort=${effort}`);
		}

		// Resume is a subcommand, not a flag: `<father args> resume <thread_id> --json -`, so the
		// base flags above must come first and `--json -` last regardless (D4).
		const args = input.resumeSessionId
			? [...baseArgs, "resume", input.resumeSessionId, "--json", "-"]
			: [...baseArgs, "--json", "-"];

		return {
			executable,
			args,
			resumable: true,
			warnings: dropped.length > 0 ? formatDroppedPlaceholderWarnings(dropped) : undefined,
		};
	},

	createOutcomeParser(input: ExternalOutcomeParserInput): ExternalOutcomeStreamParser {
		let sessionId: string | undefined;
		let terminalSeen = false;
		let protocolStatus: ExternalOutcome["protocolStatus"] = "absent";
		let errorMessage: string | undefined;
		let usage: ExternalOutcome["usage"];
		let usageKnown = false;
		const expectedResumeId = input.expectedResumeSessionId?.trim() || undefined;
		let matchedExpectedSession = false;
		let mismatchedSessionId: string | undefined;

		let observedExecutionActivity = false;
		let observedNonZeroUsage = false;
		let turnStarts = 0;
		let turnTerminals = 0;
		const seenToolItemIds = new Set<string>();
		let anonymousToolStarts = 0;
		let anonymousToolCompletes = 0;
		const commands: ExecutedCommandFact[] = [];
		const commandsById = new Map<string, ExecutedCommandFact>();
		const filesEdited = new Set<string>();
		const agentMessages: string[] = [];

		return createJsonlOutcomeParser({
			isKnownFrame: (record) =>
				record.type === "thread.started" ||
				record.type === "turn.started" ||
				record.type === "turn.completed" ||
				record.type === "turn.failed" ||
				record.type === "error" ||
				(typeof record.type === "string" && record.type.startsWith("item.") && isRecord(record.item)),
			onRecord(record) {
				const threadId = record.thread_id ?? (record.thread as Record<string, unknown> | undefined)?.id;
				if (typeof threadId === "string") {
					const trimmedId = threadId.trim();
					if (trimmedId) {
						sessionId = trimmedId;
						if (expectedResumeId) {
							if (trimmedId === expectedResumeId) matchedExpectedSession = true;
							else mismatchedSessionId ??= trimmedId;
						}
					}
				}

				if (record.type === "turn.started") {
					turnStarts += 1;
				}

				if (typeof record.type === "string" && record.type.startsWith("item.") && isRecord(record.item)) {
					const item = record.item;
					// Future item types can also execute work. Only an explicit error item is diagnostic.
					observedExecutionActivity ||= item.type !== "error";
					if (record.type === "item.completed" && item.type === "agent_message" && typeof item.text === "string") {
						agentMessages.push(item.text);
					}
					const itemType = typeof item.type === "string" ? item.type : undefined;
					if (itemType && !CODEX_NON_TOOL_ITEM_TYPES.has(itemType)) {
						const itemId = typeof item.id === "string" && item.id.trim() ? item.id.trim() : undefined;
						if (itemId) {
							seenToolItemIds.add(itemId);
						} else if (record.type === "item.started") {
							anonymousToolStarts += 1;
						} else if (record.type === "item.completed") {
							anonymousToolCompletes += 1;
						}
						if (itemType === "command_execution") {
							recordCodexCommand(item, itemId, commands, commandsById);
						} else if (itemType === "file_change") {
							for (const filePath of collectCodexFileChangePaths(item)) {
								filesEdited.add(filePath);
							}
						}
					}
				}

				if (record.type === "turn.completed" || record.type === "turn.failed") {
					terminalSeen = true;
					turnTerminals += 1;
					protocolStatus = record.type === "turn.completed" ? "completed" : "failed";
					if (record.type === "turn.failed") {
						const terminalError = codexError(record.error);
						const isGeneric = terminalError && /^(?:turn\.failed|unknown error|error)$/i.test(terminalError);
						errorMessage =
							(isGeneric ? (errorMessage ?? terminalError) : (terminalError ?? errorMessage)) ??
							"codex-cli reported turn.failed";
					}
					if (isRecord(record.usage)) {
						const rawInput = finiteNonNegative(record.usage.input_tokens);
						const output = finiteNonNegative(record.usage.output_tokens);
						const cachedInput = finiteNonNegative(record.usage.cached_input_tokens);
						const cacheRead = Math.min(rawInput, cachedInput);
						usage = { input: rawInput - cacheRead, output, cacheRead, total: rawInput + output };
						observedNonZeroUsage ||= rawInput > 0 || output > 0 || cachedInput > 0;
						usageKnown = true;
					}
				} else if (record.type === "error" && !terminalSeen) {
					errorMessage = codexError(record) ?? errorMessage;
				}
			},
			finish({ parsedAnyLine, hasNonWhitespace, complete }) {
				if (!parsedAnyLine && hasNonWhitespace) {
					protocolStatus = "unparsable";
				}
				if (protocolStatus === "completed") errorMessage = undefined;
				else errorMessage ??= input.stderrTail?.trim() || undefined;

				const verified = verifyResumedSession({
					harnessId: "codex-cli",
					sessionNoun: "thread",
					expectedResumeId,
					matchedExpected: matchedExpectedSession,
					mismatchedId: mismatchedSessionId,
					parsedAnyLine,
					terminalSeen,
					protocolStatus,
					errorMessage,
					fallbackSessionId: sessionId,
				});
				sessionId = verified.sessionId;
				protocolStatus = verified.protocolStatus;
				errorMessage = verified.errorMessage;

				const finalText = terminalSeen
					? (agentMessages[agentMessages.length - 1] ?? "")
					: selectPartialOutput(agentMessages);
				const execution = buildExecutionDigest({
					turns: Math.max(turnStarts, turnTerminals),
					toolCalls: seenToolItemIds.size + Math.max(anonymousToolStarts, anonymousToolCompletes),
					commands,
					filesEdited,
				});

				return {
					finalText,
					terminalSeen,
					protocolStatus,
					exitCode: input.exitCode,
					sessionId,
					usage,
					usageKnown,
					costKnown: false, // codex-cli never reports a cost field.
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

	// P1a: item types worth surfacing mid-run — shell commands, file edits, and todo-list progress.
	// `agent_message`/everything else has nothing to show before the run is over.
	toProgressLabel(line: string): string | undefined {
		let event: unknown;
		try {
			event = JSON.parse(line.trim());
		} catch {
			return undefined;
		}
		if (typeof event !== "object" || event === null) return undefined;
		const record = event as Record<string, unknown>;
		if (record.type !== "item.started" && record.type !== "item.updated") return undefined;
		const item = record.item as Record<string, unknown> | undefined;
		if (!item) return undefined;
		if (item.type === "command_execution" && typeof item.command === "string") {
			const firstLine = item.command.split("\n")[0]?.trim();
			return firstLine ? firstLine.slice(0, 80) : undefined;
		}
		if (item.type === "file_change") {
			const paths = collectCodexFileChangePaths(item);
			if (paths.length === 1) return `Edit ${paths[0]}`.slice(0, 80);
			if (paths.length > 1) return `Edit ${paths[0]} (+${paths.length - 1})`.slice(0, 80);
		}
		if (item.type === "todo_list" && Array.isArray(item.items)) {
			const total = item.items.length;
			if (total === 0) return undefined;
			const done = item.items.filter((entry) => isRecord(entry) && entry.completed === true).length;
			return `待办 ${done}/${total}`;
		}
		return undefined;
	},
};

const CODEX_NON_TOOL_ITEM_TYPES = new Set(["agent_message", "reasoning", "error", "todo_list"]);

function recordCodexCommand(
	item: Record<string, unknown>,
	itemId: string | undefined,
	commands: ExecutedCommandFact[],
	commandsById: Map<string, ExecutedCommandFact>,
): void {
	const preview = typeof item.command === "string" ? normalizeCommandPreview(item.command) : "";
	const exitCode = typeof item.exit_code === "number" && Number.isInteger(item.exit_code) ? item.exit_code : undefined;
	const failed =
		item.status === "failed"
			? true
			: exitCode !== undefined
				? exitCode !== 0
				: item.status === "completed"
					? false
					: undefined;
	let fact = itemId ? commandsById.get(itemId) : undefined;
	if (!fact && !itemId && preview) {
		const prev = commands[commands.length - 1];
		if (prev && prev.command === preview && prev.exitCode === undefined && prev.failed === undefined) {
			fact = prev;
		}
	}
	if (fact) {
		if (!fact.command && preview) fact.command = preview;
		if (exitCode !== undefined) fact.exitCode = exitCode;
		if (failed !== undefined) fact.failed = failed;
		return;
	}
	if (!preview) return;
	fact = {
		command: preview,
		...(exitCode !== undefined ? { exitCode } : {}),
		...(failed !== undefined ? { failed } : {}),
	};
	commands.push(fact);
	if (itemId) commandsById.set(itemId, fact);
}

function collectCodexFileChangePaths(item: Record<string, unknown>): string[] {
	const paths: string[] = [];
	const pushPath = (value: unknown) => {
		if (typeof value === "string" && value.trim()) paths.push(value.trim());
	};
	if (Array.isArray(item.changes)) {
		for (const entry of item.changes) {
			if (typeof entry === "string") {
				pushPath(entry);
			} else if (isRecord(entry)) {
				pushPath(entry.path ?? entry.file_path ?? entry.target_path);
			}
		}
	}
	pushPath(item.path ?? item.file_path);
	return Array.from(new Set(paths));
}

function codexError(value: unknown): string | undefined {
	if (!isRecord(value)) return undefined;
	const message = typeof value.message === "string" ? value.message.trim() : "";
	const code = typeof value.code === "string" || typeof value.code === "number" ? String(value.code) : "";
	return [code, message].filter(Boolean).join(": ") || undefined;
}
