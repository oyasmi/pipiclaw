import { describe, expect, it } from "vitest";
import { claudeCodeHarness } from "../src/subagents/external/claude-code.js";
import { formatExecutionDigest } from "../src/subagents/external/harness.js";

/** Spec 040, D4: argv assembly and stream-json parsing for claude-code. */

const baseInvocation = {
	argv: ["claude"],
	artifactDir: "/tmp/artifacts/run-1",
	promptFile: "/tmp/artifacts/run-1/prompt.txt",
	systemPromptFile: "/tmp/artifacts/run-1/system-prompt.txt",
};

describe("claude-code harness: buildInvocation", () => {
	it("appends -p --output-format stream-json --verbose, a fresh --session-id, and --append-system-prompt-file", () => {
		const result = claudeCodeHarness.buildInvocation(baseInvocation);
		expect(result.executable).toBe("claude");
		expect(result.args).toEqual(
			expect.arrayContaining([
				"-p",
				"--output-format",
				"stream-json",
				"--verbose",
				"--append-system-prompt-file",
				baseInvocation.systemPromptFile,
			]),
		);
		expect(result.args).toContain("--session-id");
		expect(result.presetSessionId).toBeDefined();
		expect(result.args).toContain(result.presetSessionId);
		expect(result.resumable).toBe(true);
	});

	/** A capability entry with an empty body has no system-prompt file on disk, so the flag must be
	 *  dropped rather than pointed at a path that was never written (claude-code exits on a missing
	 *  --append-system-prompt-file target, which would fail every such delegation). */
	it("omits --append-system-prompt-file when the role declares no system prompt", () => {
		const result = claudeCodeHarness.buildInvocation({ ...baseInvocation, systemPromptFile: undefined });
		expect(result.args).not.toContain("--append-system-prompt-file");
		expect(result.args).not.toContain(baseInvocation.systemPromptFile);
		expect(result.args).toEqual(expect.arrayContaining(["-p", "--output-format", "stream-json"]));
	});

	it("uses --resume <session_id> instead of --session-id when resuming, and does not mint a new session id", () => {
		const result = claudeCodeHarness.buildInvocation({ ...baseInvocation, resumeSessionId: "session-abc" });
		expect(result.args).toContain("--resume");
		expect(result.args).toContain("session-abc");
		expect(result.args).not.toContain("--session-id");
		expect(result.presetSessionId).toBeUndefined();
	});

	it("injects --model and --effort (clamping low-end levels) only when the command lacks them", () => {
		const injected = claudeCodeHarness.buildInvocation({ ...baseInvocation, model: "sonnet" });
		expect(injected.args).toEqual(expect.arrayContaining(["--model", "sonnet"]));

		const effort = claudeCodeHarness.buildInvocation({ ...baseInvocation, thinkingLevel: "high" });
		expect(effort.args).toEqual(expect.arrayContaining(["--effort", "high"]));
		for (const thinkingLevel of ["off", "minimal"] as const) {
			const clamped = claudeCodeHarness.buildInvocation({ ...baseInvocation, thinkingLevel });
			expect(clamped.args).toEqual(expect.arrayContaining(["--effort", "low"]));
		}
	});

	it("does not double any directive the command already carries (--model, --effort, system-prompt)", () => {
		const modelResult = claudeCodeHarness.buildInvocation({
			...baseInvocation,
			argv: ["claude", "--model", "opus"],
			model: "sonnet",
		});
		expect(modelResult.args.filter((token) => token === "--model")).toHaveLength(1);
		expect(modelResult.args).toContain("opus");
		expect(modelResult.args).not.toContain("sonnet");

		for (const argv of [
			["claude", "--effort", "low"],
			["claude", "--effort=low"],
		]) {
			const effortResult = claudeCodeHarness.buildInvocation({ ...baseInvocation, argv, thinkingLevel: "xhigh" });
			expect(effortResult.args.filter((token) => token === "--effort")).toHaveLength(
				argv.includes("--effort") ? 1 : 0,
			);
			expect(effortResult.args).not.toContain("xhigh");
		}

		const systemPromptResult = claudeCodeHarness.buildInvocation({
			...baseInvocation,
			argv: ["claude", "--system-prompt-file", "$SYSTEM_PROMPT_FILE"],
		});
		expect(systemPromptResult.args.filter((token) => token === "--append-system-prompt-file")).toHaveLength(0);
		expect(systemPromptResult.args).toContain(baseInvocation.systemPromptFile);
	});

	// Spec 042, D10: before this fix, an unresolved $MODEL reached argv as the literal string
	// "$MODEL" — a config-only bug that made the CLI misbehave silently rather than fail loudly.
	// The sibling "--model" flag is left orphaned (a separate argv token, untouched by placeholder
	// expansion) — the discovery-time check in discovery.ts is what catches that combination before
	// a role is ever dispatched; `warnings` here is the runtime-visible half of that same fix.
	it("drops an argv token referencing $MODEL when no model is configured, and reports a warning", () => {
		const result = claudeCodeHarness.buildInvocation({
			...baseInvocation,
			argv: ["claude", "--model", "$MODEL"],
			// model intentionally omitted
		});
		expect(result.args).not.toContain("$MODEL");
		expect(result.warnings).toBeDefined();
		expect(result.warnings?.[0]).toContain("$MODEL");
	});
});

function streamJson(...records: unknown[]): string {
	return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
}

describe("claude-code harness: parseOutcome", () => {
	it("extracts the result text, cost, usage, execution digest, and permission denials on a successful result event", () => {
		const outcome = claudeCodeHarness.parseOutcome({
			eventsText: streamJson(
				{ type: "system", subtype: "init", session_id: "session-1" },
				{
					type: "assistant",
					message: {
						role: "assistant",
						content: [
							{ type: "tool_use", id: "t1", name: "Edit", input: { file_path: "src/app.ts" } },
							{ type: "tool_use", id: "t2", name: "Bash", input: { command: "npm test\nignored second line" } },
							{ type: "tool_use", id: "t3", name: "Bash", input: { command: "npm run lint" } },
						],
					},
				},
				{
					type: "user",
					message: {
						role: "user",
						content: [
							{ type: "tool_result", tool_use_id: "t2", is_error: false },
							{ type: "tool_result", tool_use_id: "t3", is_error: true },
						],
					},
				},
				{
					type: "result",
					subtype: "success",
					is_error: false,
					num_turns: 3,
					result: "Final answer.",
					session_id: "session-1",
					total_cost_usd: 0.042,
					usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 5 },
				},
			),
			exitCode: 0,
		});
		expect(outcome.finalText).toBe("Final answer.");
		expect(outcome.terminalSeen).toBe(true);
		expect(outcome.protocolStatus).toBe("completed");
		expect(outcome.sessionId).toBe("session-1");
		expect(outcome.costKnown).toBe(true);
		expect(outcome.usageKnown).toBe(true);
		expect(outcome.usage?.cost?.total).toBeCloseTo(0.042);
		expect(outcome.execution).toEqual({
			turns: 3,
			toolCalls: 3,
			commands: [
				{ command: "npm test", failed: false },
				{ command: "npm run lint", failed: true },
			],
			filesEdited: ["src/app.ts"],
		});
		expect(formatExecutionDigest(outcome.execution)).toBe(
			"3 turns, 3 tool calls | commands: npm test (ok), npm run lint (failed) | edited: src/app.ts",
		);

		const withDenials = claudeCodeHarness.parseOutcome({
			eventsText: streamJson({
				type: "result",
				subtype: "success",
				is_error: false,
				num_turns: 1,
				result: "Inspected files.",
				permission_denials: [{ tool_name: "Bash", tool_input: { command: "rm -rf /tmp/x" } }],
			}),
			exitCode: 0,
		});
		expect(withDenials.protocolStatus).toBe("completed");
		expect(withDenials.finalText).toMatch(/^\[claude-code permission notice\].*Bash rm -rf \/tmp\/x/s);
		expect(withDenials.finalText).toContain("Inspected files.");
		expect(withDenials.execution?.deniedActions).toEqual(["Bash rm -rf /tmp/x"]);
	});

	it("reports failed with the harness's own message when is_error is true", () => {
		const outcome = claudeCodeHarness.parseOutcome({
			eventsText: streamJson({ type: "result", subtype: "error_max_turns", is_error: true, result: "" }),
			exitCode: 1,
		});
		expect(outcome.terminalSeen).toBe(true);
		expect(outcome.protocolStatus).toBe("failed");
		expect(outcome.errorMessage).toContain("error_max_turns");
		const rejected = claudeCodeHarness.parseOutcome({
			eventsText: streamJson(
				{
					type: "assistant",
					message: { model: "<synthetic>", content: [{ type: "text", text: "diagnostic only" }] },
				},
				{
					type: "result",
					subtype: "error_during_execution",
					is_error: true,
					result: "",
					errors: [" No conversation found with session ID: a ", "", 1, " log in "],
				},
			),
			exitCode: 1,
		});
		expect(rejected.errorMessage).toBe("No conversation found with session ID: a; log in");
		expect(rejected.finalText).toBe("");
		expect(rejected.observedExecutionActivity).toBe(false);
	});

	it("falls back to the last streamed assistant text/usage when killed before a result event (§1.2), preferring a real result event when present", () => {
		const outcome = claudeCodeHarness.parseOutcome({
			eventsText: streamJson(
				{ type: "system", subtype: "init", session_id: "session-1" },
				{
					type: "assistant",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "Working on it..." }],
						usage: { input_tokens: 50, output_tokens: 10 },
					},
				},
				{
					type: "assistant",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "Partial progress before the kill." }],
						usage: { input_tokens: 80, output_tokens: 25 },
					},
				},
			),
			exitCode: undefined,
		});
		expect(outcome.finalText).toBe("Partial progress before the kill.");
		expect(outcome.observedExecutionActivity).toBe(true);
		expect(outcome.usageKnown).toBe(true);
		expect(outcome.usage?.input).toBe(80);
		expect(outcome.usage?.output).toBe(25);
		// A partial-text fallback is not proof the run finished -- only a real `result` event may say so.
		expect(outcome.terminalSeen).toBe(false);
		expect(outcome.protocolStatus).toBe("absent");

		const withResult = claudeCodeHarness.parseOutcome({
			eventsText: streamJson(
				{
					type: "assistant",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "Draft." }],
						usage: { input_tokens: 10, output_tokens: 5 },
					},
				},
				{
					type: "result",
					subtype: "success",
					is_error: false,
					result: "Final answer.",
					usage: { input_tokens: 100, output_tokens: 20 },
				},
			),
			exitCode: 0,
		});
		expect(withResult.finalText).toBe("Final answer.");
		expect(withResult.usage?.input).toBe(100);

		// Spec 075 D10: when killed before a terminal event, keep substantive earlier analysis before a short kill-point line.
		const substantive = `Root cause confirmed in src/auth.ts: ${"x".repeat(120)}`;
		const interruptedSubstantive = claudeCodeHarness.parseOutcome({
			eventsText: streamJson(
				{ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: substantive }] } },
				{
					type: "assistant",
					message: { role: "assistant", content: [{ type: "text", text: "Running final test..." }] },
				},
			),
			exitCode: undefined,
		});
		expect(interruptedSubstantive.finalText).toBe(`${substantive}\n\nRunning final test...`);
	});
});

describe("claude-code harness: toProgressLabel (P1a)", () => {
	it("labels the first tool_use block with its tool name and the subject it acts on", () => {
		const line = JSON.stringify({
			type: "assistant",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "Let me check." },
					{ type: "tool_use", id: "call_1", name: "Bash", input: { command: "npm test" } },
				],
			},
		});
		expect(claudeCodeHarness.toProgressLabel?.(line)).toBe("Bash npm test");
	});

	it("summarizes a todo list as done/total and falls back to the bare name without a known subject", () => {
		const toolUse = (name: string, input: unknown) =>
			JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name, input }] } });
		const todos = [{ status: "completed" }, { status: "in_progress" }, { status: "pending" }];
		expect(claudeCodeHarness.toProgressLabel?.(toolUse("TodoWrite", { todos }))).toBe("待办 1/3");
		expect(claudeCodeHarness.toProgressLabel?.(toolUse("Edit", { file_path: "/repo/a.ts", old_string: "x" }))).toBe(
			"Edit /repo/a.ts",
		);
		// Only the first line of a multi-line command, and the whole label stays bounded.
		const longCommand = `${"x".repeat(200)}\nsecond line`;
		const label = claudeCodeHarness.toProgressLabel?.(toolUse("Bash", { command: longCommand }));
		expect(label?.length).toBe(80);
		expect(label).not.toContain("second line");
		expect(claudeCodeHarness.toProgressLabel?.(toolUse("ExitPlanMode", {}))).toBe("ExitPlanMode");
	});

	it("returns undefined for a text-only assistant message, garbage, and non-assistant events", () => {
		const textOnly = JSON.stringify({
			type: "assistant",
			message: { role: "assistant", content: [{ type: "text", text: "Thinking..." }] },
		});
		expect(claudeCodeHarness.toProgressLabel?.(textOnly)).toBeUndefined();
		expect(claudeCodeHarness.toProgressLabel?.("not json")).toBeUndefined();
		expect(claudeCodeHarness.toProgressLabel?.(JSON.stringify({ type: "result" }))).toBeUndefined();
	});
});
