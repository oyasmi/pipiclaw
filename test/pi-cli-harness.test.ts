import { describe, expect, it } from "vitest";
import { classifyExternalOutcome } from "../src/subagents/external/harness.js";
import { piCliHarness } from "../src/subagents/external/pi-cli.js";
import { buildExternalSettleInput } from "../src/subagents/external/settlement.js";
import { resolveVerificationVerdict } from "../src/subagents/verification-outcome.js";

const baseInvocation = {
	argv: ["pi"],
	artifactDir: "/tmp/artifacts/run-1",
	promptFile: "/tmp/artifacts/run-1/prompt.txt",
	systemPromptFile: "/tmp/artifacts/run-1/system-prompt.txt",
};

function ndjson(events: unknown[]): string {
	return events.map((event) => JSON.stringify(event)).join("\n");
}

function makeUsage(overrides?: {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	totalTokens?: number;
	costTotal?: number;
	omitCost?: boolean;
}) {
	const input = overrides?.input ?? 100;
	const output = overrides?.output ?? 20;
	const cacheRead = overrides?.cacheRead ?? 0;
	const cacheWrite = overrides?.cacheWrite ?? 0;
	const totalTokens = overrides?.totalTokens ?? input + output + cacheRead + cacheWrite;
	const costTotal = overrides?.costTotal ?? 0.002;
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens,
		...(overrides?.omitCost
			? {}
			: {
					cost: {
						input: costTotal * 0.5,
						output: costTotal * 0.5,
						cacheRead: 0,
						cacheWrite: 0,
						total: costTotal,
					},
				}),
	};
}

describe("pi-cli harness: buildInvocation", () => {
	it("appends --mode json and --append-system-prompt without -p or presetSessionId, and omits system prompt flag when empty", () => {
		const result = piCliHarness.buildInvocation(baseInvocation);
		expect(result.executable).toBe("pi");
		expect(result.resumable).toBe(true);
		expect(result.presetSessionId).toBeUndefined();
		expect(result.defaultEnv).toEqual({ PI_SKIP_VERSION_CHECK: "1" });
		expect(result.args).toEqual(["--mode", "json", "--append-system-prompt", baseInvocation.systemPromptFile]);
		expect(result.args).not.toContain("-p");
		expect(result.args).not.toContain("--print");
		expect(result.warnings).toBeUndefined();

		const bodyless = piCliHarness.buildInvocation({ ...baseInvocation, systemPromptFile: undefined });
		expect(bodyless.args).toEqual(["--mode", "json"]);
		expect(bodyless.args).not.toContain("--append-system-prompt");

		expect(() => piCliHarness.buildInvocation({ ...baseInvocation, argv: [] })).toThrow(/no argv tokens/);
	});

	it("maps model and all seven thinking levels 1:1, resumes with --session while keeping --append-system-prompt, and inserts before --", () => {
		for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const) {
			const res = piCliHarness.buildInvocation({
				...baseInvocation,
				model: "anthropic/claude-opus-4-6",
				thinkingLevel: level,
			});
			expect(res.args).toEqual([
				"--mode",
				"json",
				"--model",
				"anthropic/claude-opus-4-6",
				"--thinking",
				level,
				"--append-system-prompt",
				baseInvocation.systemPromptFile,
			]);
		}

		const resumed = piCliHarness.buildInvocation({
			...baseInvocation,
			resumeSessionId: "019a1234-5678-7000-8000-000000000001",
		});
		expect(resumed.args).toEqual([
			"--mode",
			"json",
			"--append-system-prompt",
			baseInvocation.systemPromptFile,
			"--session",
			"019a1234-5678-7000-8000-000000000001",
		]);

		const withDoubleDash = piCliHarness.buildInvocation({
			...baseInvocation,
			argv: ["pi", "--no-mcp", "--", "@README.md"],
			model: "sonnet",
			systemPromptFile: undefined,
		});
		expect(withDoubleDash.args).toEqual(["--no-mcp", "--mode", "json", "--model", "sonnet", "--", "@README.md"]);
	});

	it("respects existing two-token flags and placeholders, and warns on conflicting or unsupported flag syntax", () => {
		const existing = piCliHarness.buildInvocation({
			...baseInvocation,
			argv: ["pi", "--model", "openai/gpt-5", "--thinking", "high"],
			model: "ignored-model",
			thinkingLevel: "low",
			systemPromptFile: undefined,
		});
		expect(existing.args).toEqual(["--model", "openai/gpt-5", "--thinking", "high", "--mode", "json"]);
		expect(existing.warnings).toBeUndefined();

		const wrapper = piCliHarness.buildInvocation({
			...baseInvocation,
			argv: [
				"pi-wrapper",
				"--model",
				"$MODEL",
				"--thinking",
				"$EFFORT",
				"--append-system-prompt",
				"$SYSTEM_PROMPT_FILE",
			],
			model: "sonnet",
			thinkingLevel: "medium",
		});
		expect(wrapper.args).toEqual([
			"--model",
			"sonnet",
			"--thinking",
			"medium",
			"--append-system-prompt",
			baseInvocation.systemPromptFile,
			"--mode",
			"json",
		]);
		expect(wrapper.warnings).toBeUndefined();

		const conflicted = piCliHarness.buildInvocation({
			...baseInvocation,
			argv: [
				"pi",
				"--mode",
				"text",
				"--continue",
				"--no-session",
				"-p",
				"inline-msg",
				"-m",
				"sonnet",
				"--model=opus",
			],
			model: "sonnet",
			systemPromptFile: undefined,
		});
		expect(conflicted.resumable).toBe(false);
		expect(conflicted.args).toContain("--mode");
		expect(conflicted.args.slice(-4)).toEqual(["--mode", "json", "--model", "sonnet"]);
		const joined = conflicted.warnings?.join("\n") ?? "";
		expect(joined).toMatch(/--mode json/);
		expect(joined).toMatch(/session flag/);
		expect(joined).toMatch(/--no-session/);
		expect(joined).toMatch(/-p\/--print/);
		expect(joined).toMatch(/-m, --model=opus/);
	});
});

describe("pi-cli harness: roleWarnings", () => {
	const check = (command: string, mutates: "read" | "write") =>
		piCliHarness.roleWarnings?.({
			entryName: "pi-role.md",
			harness: "pi-cli",
			command,
			mutates,
			memory: "none",
			modelConfigured: true,
		}) ?? [];

	it("accepts clean write and strictly restricted read commands without warnings", () => {
		expect(check("pi", "write")).toEqual([]);
		expect(check("pi --tools read,grep,find,ls --no-mcp --no-extensions", "read")).toEqual([]);
		expect(check("pi --exclude-tools bash,powershell,edit,write --no-mcp --no-extensions", "read")).toEqual([]);
		expect(check("pi --tools -bash,-edit,-write --no-mcp --no-extensions", "read")).toEqual([]);
	});

	it("warns when a read role leaves write tools, MCP, or extensions enabled, or a write role disables write tools", () => {
		expect(check("pi", "read").join("\n")).toMatch(/default without confirmation prompts/);
		expect(check("pi --tools read,bash --no-mcp --no-extensions", "read").join("\n")).toMatch(
			/default without confirmation prompts/,
		);
		expect(check("pi --tools read,grep,find,ls", "read").join("\n")).toMatch(/--no-mcp and --no-extensions/);
		expect(check("pi --no-tools", "write").join("\n")).toMatch(/disables built-in write tools/);
		expect(check("pi --tools read,grep,find,ls", "write").join("\n")).toMatch(/disables built-in write tools/);
		expect(check("pi --exclude-tools bash,powershell,edit,write", "write").join("\n")).toMatch(
			/disables built-in write tools/,
		);
	});

	it("warns on mode conflicts, session flags, --no-session, inline -p, and unsupported flag syntax", () => {
		const warnings = check(
			"pi --mode rpc --session abc --no-session -p extra --effort high --thinking=medium",
			"write",
		).join("\n");
		expect(warnings).toMatch(/--mode must be json/);
		expect(warnings).toMatch(/--session/);
		expect(warnings).toMatch(/--no-session/);
		expect(warnings).toMatch(/-p\/--print/);
		expect(warnings).toMatch(/--effort, --thinking=medium/);
	});
});

describe("pi-cli harness: parseOutcome", () => {
	it("parses a multi-turn run with tools, bash exit codes, edits, usage/cost breakdown, and VERDICT", () => {
		const sessionId = "019a1234-5678-7000-8000-000000000001";
		const eventsText = ndjson([
			{ type: "session", version: 3, id: sessionId, timestamp: "2026-12-19T00:00:00.000Z", cwd: "/repo" },
			{ type: "agent_start" },
			{ type: "turn_start" },
			{ type: "message_start", message: { role: "user", content: "Fix bug" } },
			{ type: "message_end", message: { role: "user", content: "Fix bug" } },
			{ type: "message_start", message: { role: "assistant", content: [], stopReason: "pending" } },
			{
				type: "message_end",
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "Checking file" },
						{ type: "toolCall", id: "call_1", name: "edit", arguments: { path: "src/app.ts", edits: [] } },
						{ type: "toolCall", id: "call_2", name: "bash", arguments: { command: "npm test" } },
					],
					stopReason: "toolUse",
					usage: makeUsage({ input: 200, output: 50, cacheRead: 40, cacheWrite: 10, costTotal: 0.004 }),
				},
			},
			{ type: "tool_execution_start", toolCallId: "call_1", toolName: "edit", args: { path: "src/app.ts" } },
			{ type: "tool_execution_end", toolCallId: "call_1", toolName: "edit", result: {}, isError: false },
			{
				type: "tool_execution_start",
				toolCallId: "call_2",
				toolName: "bash",
				args: { command: "npm test\necho done" },
			},
			{
				type: "tool_execution_end",
				toolCallId: "call_2",
				toolName: "bash",
				result: { content: [{ type: "text", text: "ok" }], structuredContent: { exit_code: 0 } },
				isError: false,
			},
			{
				type: "message_end",
				message: {
					role: "toolResult",
					toolCallId: "call_2",
					usage: makeUsage({ input: 10, output: 5, costTotal: 0.001 }),
				},
			},
			{ type: "turn_end", message: { role: "assistant" }, toolResults: [] },
			{
				type: "compaction_end",
				reason: "threshold",
				result: { summary: "compacted", usage: makeUsage({ input: 30, output: 10, costTotal: 0.001 }) },
				aborted: false,
				willRetry: false,
			},
			{
				type: "entry_appended",
				entry: { type: "usage", kind: "cache_warm", usage: makeUsage({ input: 5, output: 0, costTotal: 0.0005 }) },
			},
			{ type: "turn_start" },
			{
				type: "message_end",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "All checks passed.\nVERDICT: PASS" }],
					stopReason: "stop",
					usage: makeUsage({ input: 150, output: 30, costTotal: 0.003 }),
				},
			},
			{ type: "turn_end", message: { role: "assistant" }, toolResults: [] },
			{ type: "agent_end", messages: [], willRetry: false },
			{ type: "agent_settled", aborted: false },
		]);

		const outcome = piCliHarness.parseOutcome({ eventsText, exitCode: 0 });
		expect(outcome.terminalSeen).toBe(true);
		expect(outcome.protocolStatus).toBe("completed");
		expect(classifyExternalOutcome(piCliHarness, outcome)).toEqual({ status: "completed" });
		expect(outcome.sessionId).toBe(sessionId);
		expect(outcome.finalText).toBe("All checks passed.\nVERDICT: PASS");
		expect(resolveVerificationVerdict({ finalText: outcome.finalText, runFailed: false })).toBe("pass");
		expect(outcome.usageKnown).toBe(true);
		expect(outcome.costKnown).toBe(true);
		expect(outcome.usage?.input).toBe(395);
		expect(outcome.usage?.output).toBe(95);
		expect(outcome.usage?.cacheRead).toBe(40);
		expect(outcome.usage?.cacheWrite).toBe(10);
		expect(outcome.usage?.total).toBe(540);
		expect(outcome.usage?.cost?.total).toBeCloseTo(0.0095, 6);
		expect(outcome.execution).toEqual({
			turns: 2,
			toolCalls: 2,
			commands: [{ command: "npm test", exitCode: 0, failed: false }],
			filesEdited: ["src/app.ts"],
		});
	});

	it("marks costKnown false when tokens are consumed with zero reported cost (unpriced/local/subscription models)", () => {
		const eventsText = ndjson([
			{ type: "session", version: 3, id: "sess-free", timestamp: "2026-12-19T00:00:00.000Z", cwd: "/repo" },
			{
				type: "message_end",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "Done." }],
					stopReason: "stop",
					usage: makeUsage({ input: 120, output: 30, costTotal: 0 }),
				},
			},
			{ type: "agent_settled", aborted: false },
		]);

		const outcome = piCliHarness.parseOutcome({ eventsText, exitCode: 0 });
		expect(outcome.protocolStatus).toBe("completed");
		expect(outcome.usageKnown).toBe(true);
		expect(outcome.costKnown).toBe(false);
		expect(outcome.usage?.total).toBe(150);
	});

	it("recovers cleanly after auto_retry and clears earlier transient error diagnostics", () => {
		const eventsText = ndjson([
			{ type: "session", version: 3, id: "sess-retry", timestamp: "2026-12-19T00:00:00.000Z", cwd: "/repo" },
			{
				type: "message_end",
				message: {
					role: "assistant",
					content: [],
					stopReason: "error",
					errorMessage: "529 overloaded",
					usage: makeUsage({ input: 0, output: 0, costTotal: 0 }),
				},
			},
			{ type: "agent_end", messages: [], willRetry: true },
			{ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "529 overloaded" },
			{
				type: "message_end",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "Recovered cleanly." }],
					stopReason: "stop",
					usage: makeUsage({ input: 50, output: 10, costTotal: 0.001 }),
				},
			},
			{ type: "auto_retry_end", success: true, attempt: 1 },
			{ type: "agent_end", messages: [], willRetry: false },
			{ type: "agent_settled", aborted: false },
		]);

		const outcome = piCliHarness.parseOutcome({ eventsText, exitCode: 0 });
		expect(outcome.terminalSeen).toBe(true);
		expect(outcome.protocolStatus).toBe("completed");
		expect(outcome.errorMessage).toBeUndefined();
		expect(outcome.finalText).toBe("Recovered cleanly.");
	});

	it("fails JSON-mode runs whose final stopReason is error, aborted, or length even when exitCode is 0", () => {
		const errored = piCliHarness.parseOutcome({
			eventsText: ndjson([
				{ type: "session", version: 3, id: "sess-err", timestamp: "2026-12-19T00:00:00.000Z", cwd: "/repo" },
				{ type: "message_end", message: { role: "user", content: "hi" } },
				{
					type: "message_end",
					message: {
						role: "assistant",
						content: [],
						stopReason: "error",
						errorMessage: "HTTP 503 service unavailable",
						usage: makeUsage({ input: 0, output: 0, costTotal: 0 }),
					},
				},
				{ type: "agent_settled", aborted: false },
			]),
			exitCode: 0,
		});
		expect(errored.terminalSeen).toBe(true);
		expect(errored.protocolStatus).toBe("failed");
		expect(errored.observedExecutionActivity).toBe(false);
		expect(buildExternalSettleInput({ harnessId: "pi-cli", outcome: errored, durationMs: 10 })).toMatchObject({
			status: "failed",
			failureKind: "transient_upstream",
			failurePreExecution: true,
		});

		const truncated = piCliHarness.parseOutcome({
			eventsText: ndjson([
				{ type: "session", version: 3, id: "sess-len", timestamp: "2026-12-19T00:00:00.000Z", cwd: "/repo" },
				{
					type: "message_end",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "Partial answer cut off" }],
						stopReason: "length",
						usage: makeUsage({ input: 100, output: 4096, costTotal: 0.05 }),
					},
				},
				{ type: "agent_settled", aborted: false },
			]),
			exitCode: 0,
		});
		expect(truncated.protocolStatus).toBe("failed");
		expect(truncated.finalText).toBe("Partial answer cut off");
		expect(truncated.errorMessage).toMatch(/output token limit/);

		const aborted = piCliHarness.parseOutcome({
			eventsText: ndjson([
				{ type: "session", version: 3, id: "sess-abort", timestamp: "2026-12-19T00:00:00.000Z", cwd: "/repo" },
				{
					type: "message_end",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "Turn 1 progress note with enough substance to keep." }],
						stopReason: "toolUse",
						usage: makeUsage({ input: 80, output: 20, costTotal: 0.001 }),
					},
				},
				{
					type: "message_end",
					message: {
						role: "assistant",
						content: [],
						stopReason: "aborted",
						usage: makeUsage({ input: 0, output: 0, costTotal: 0 }),
					},
				},
				{ type: "agent_settled", aborted: true },
			]),
			exitCode: 0,
		});
		expect(aborted.protocolStatus).toBe("failed");
		expect(aborted.finalText).toContain("Turn 1 progress note");
	});

	it("withholds unpersisted fresh sessionId on pre-conversation startup/auth failure while keeping pre-execution proof", () => {
		const outcome = piCliHarness.parseOutcome({
			eventsText: ndjson([
				{ type: "session", version: 3, id: "sess-unflushed", timestamp: "2026-12-19T00:00:00.000Z", cwd: "/repo" },
			]),
			exitCode: 1,
			stderrTail: "No API key found for anthropic.\n\nUse /login to log into a provider via OAuth or API key.",
		});
		expect(outcome.terminalSeen).toBe(false);
		expect(outcome.protocolStatus).toBe("absent");
		expect(outcome.sessionId).toBeUndefined();
		expect(outcome.observedExecutionActivity).toBe(false);
		expect(buildExternalSettleInput({ harnessId: "pi-cli", outcome, durationMs: 5 })).toMatchObject({
			status: "failed",
			failureKind: "auth_required",
			failurePreExecution: true,
		});
	});

	it("salvages streamed message_update text, usage, bash failure exit code, and persisted sessionId on mid-run timeout/kill", () => {
		const eventsText = ndjson([
			{ type: "session", version: 3, id: "sess-mid", timestamp: "2026-12-19T00:00:00.000Z", cwd: "/repo" },
			{ type: "message_end", message: { role: "user", content: "Run tests" } },
			{ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "npm test" } },
			{
				type: "tool_execution_end",
				toolCallId: "c1",
				toolName: "bash",
				result: { structuredContent: { exit_code: 2 } },
				isError: true,
			},
			{ type: "message_start", message: { role: "assistant", content: [], stopReason: "pending" } },
			{
				type: "message_update",
				usage: makeUsage({ input: 300, output: 40, costTotal: 0.005 }),
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Investigating failure in " },
			},
			{
				type: "message_update",
				usage: makeUsage({ input: 300, output: 55, costTotal: 0.006 }),
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "src/foo.ts..." },
			},
		]);

		const outcome = piCliHarness.parseOutcome({ eventsText, exitCode: undefined });
		expect(outcome.terminalSeen).toBe(false);
		expect(outcome.protocolStatus).toBe("absent");
		expect(outcome.sessionId).toBe("sess-mid");
		expect(outcome.finalText).toBe("Investigating failure in src/foo.ts...");
		expect(outcome.usageKnown).toBe(true);
		expect(outcome.costKnown).toBe(true);
		expect(outcome.usage?.total).toBe(355);
		expect(outcome.execution?.commands).toEqual([{ command: "npm test", exitCode: 2, failed: true }]);
	});

	it("enforces expectedResumeSessionId verification on follow_up runs", () => {
		const ok = piCliHarness.parseOutcome({
			eventsText: ndjson([
				{ type: "session", version: 3, id: "sess-expected", timestamp: "2026-12-19T00:00:00.000Z", cwd: "/repo" },
				{
					type: "message_end",
					message: { role: "assistant", content: [{ type: "text", text: "Continued." }], stopReason: "stop" },
				},
				{ type: "agent_settled", aborted: false },
			]),
			exitCode: 0,
			expectedResumeSessionId: "sess-expected",
		});
		expect(ok.protocolStatus).toBe("completed");
		expect(ok.sessionId).toBe("sess-expected");
		expect(ok.resumeMismatch).toBe(false);

		const mismatched = piCliHarness.parseOutcome({
			eventsText: ndjson([
				{ type: "session", version: 3, id: "sess-other", timestamp: "2026-12-19T00:00:00.000Z", cwd: "/repo" },
				{
					type: "message_end",
					message: { role: "assistant", content: [{ type: "text", text: "Wrong session." }], stopReason: "stop" },
				},
				{ type: "agent_settled", aborted: false },
			]),
			exitCode: 0,
			expectedResumeSessionId: "sess-expected",
		});
		expect(mismatched.protocolStatus).toBe("failed");
		expect(mismatched.resumeMismatch).toBe(true);
		expect(mismatched.sessionId).toBeUndefined();
		expect(mismatched.errorMessage).toContain("sess-expected");
		expect(buildExternalSettleInput({ harnessId: "pi-cli", outcome: mismatched, durationMs: 10 }).failureKind).toBe(
			"resume_rejected",
		);

		const unconfirmed = piCliHarness.parseOutcome({
			eventsText: ndjson([
				{
					type: "message_end",
					message: { role: "assistant", content: [{ type: "text", text: "No header." }], stopReason: "stop" },
				},
				{ type: "agent_settled", aborted: false },
			]),
			exitCode: 0,
			expectedResumeSessionId: "sess-expected",
		});
		expect(unconfirmed.protocolStatus).toBe("failed");
		expect(unconfirmed.resumeMismatch).toBe(true);
		expect(unconfirmed.sessionId).toBeUndefined();
	});
});

describe("pi-cli harness: toProgressLabel", () => {
	it("labels tool_execution_start and tool_execution_update events and ignores unrelated or corrupt lines", () => {
		expect(
			piCliHarness.toProgressLabel?.(
				JSON.stringify({
					type: "tool_execution_start",
					toolCallId: "c1",
					toolName: "bash",
					args: { command: "npm run test\necho second line" },
				}),
			),
		).toBe("bash npm run test");

		expect(
			piCliHarness.toProgressLabel?.(
				JSON.stringify({
					type: "tool_execution_update",
					toolCallId: "c1",
					toolName: "bash",
					args: { command: "vitest run" },
					partialResult: { content: [{ type: "text", text: "running..." }] },
				}),
			),
		).toBe("bash vitest run");

		expect(
			piCliHarness.toProgressLabel?.(
				JSON.stringify({
					type: "tool_execution_start",
					toolCallId: "c2",
					toolName: "edit",
					args: { path: "src/a.ts" },
				}),
			),
		).toBe("edit src/a.ts");

		expect(
			piCliHarness.toProgressLabel?.(
				JSON.stringify({
					type: "tool_execution_start",
					toolCallId: "c3",
					toolName: "grep",
					args: { pattern: "TODO" },
				}),
			),
		).toBe("grep TODO");

		expect(
			piCliHarness.toProgressLabel?.(
				JSON.stringify({ type: "tool_execution_start", toolCallId: "c4", toolName: "codemode", args: {} }),
			),
		).toBe("codemode");

		expect(
			piCliHarness.toProgressLabel?.(JSON.stringify({ type: "tool_execution_end", toolName: "bash" })),
		).toBeUndefined();
		expect(piCliHarness.toProgressLabel?.(JSON.stringify({ type: "message_update" }))).toBeUndefined();
		expect(piCliHarness.toProgressLabel?.("not json")).toBeUndefined();
	});
});
