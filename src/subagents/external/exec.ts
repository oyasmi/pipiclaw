import {
	type BuildInvocationResult,
	type ExternalHarness,
	type ExternalInvocationInput,
	type ExternalOutcome,
	type ExternalOutcomeParserInput,
	type ExternalOutcomeStreamParser,
	type ParseOutcomeInput,
	parseOutcomeFromText,
} from "./harness.js";

/**
 * `exec` harness. The generic escape hatch: run the command as-is, prompt on
 * stdin, whatever it prints on stdout is the result. No protocol, no flags, no placeholders beyond
 * what the shared helper already offers — there is nothing harness-specific to inject because
 * there is no known CLI contract to inject it into.
 *
 * `exec` has no protocol terminal event to observe at all, so `terminalSeen` is always `false` and
 * completion evidence is exit code alone — weaker than a structured harness, which is why `exec` is
 * barred from `purpose=verify` and always reports `usageKnown`/`costKnown: false`.
 */

const MAX_OUTPUT_CHARS = 16_000;

export const execHarness: ExternalHarness = {
	id: "exec",
	parserVersion: 1,
	resumable: false,
	requiresProtocolTerminal: false,
	supportsImplicitVerifyThinking: false,

	buildInvocation(input: ExternalInvocationInput): BuildInvocationResult {
		if (input.argv.length === 0) {
			throw new Error("exec: command produced no argv tokens");
		}
		const [executable, ...args] = input.argv;
		return { executable, args, resumable: false };
	},

	createOutcomeParser(input: ExternalOutcomeParserInput): ExternalOutcomeStreamParser {
		let captured = "";
		let truncated = false;
		return {
			feedChunk(chunk: string): boolean {
				if (truncated) return false;
				if (!chunk) return true;
				const remaining = MAX_OUTPUT_CHARS - captured.length;
				if (chunk.length > remaining) {
					captured += chunk.slice(0, remaining);
					truncated = true;
					return false;
				}
				captured += chunk;
				return true;
			},
			finish(): ExternalOutcome {
				// The full, untruncated capture always stays on disk as this run's events.jsonl — a
				// truncated reply must say so explicitly rather than silently dropping the tail.
				const finalText = truncated
					? `${captured}\n\n[... output truncated at ${MAX_OUTPUT_CHARS} characters; the full capture is this run's events.jsonl ...]`
					: captured;
				return {
					finalText,
					terminalSeen: false, // Always false, even on success — exec has no protocol terminal.
					protocolStatus: input.exitCode === 0 ? "completed" : "failed",
					exitCode: input.exitCode,
					usageKnown: false,
					costKnown: false,
					stderrTail: input.stderrTail,
					errorMessage: input.exitCode === 0 ? undefined : `exec exited with code ${input.exitCode ?? "unknown"}`,
				};
			},
		};
	},

	parseOutcome(input: ParseOutcomeInput): ExternalOutcome {
		return parseOutcomeFromText(this, input);
	},
};
