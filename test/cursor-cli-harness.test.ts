import { describe, expect, it } from "vitest";
import { cursorCliHarness } from "../src/subagents/external/cursor-cli.js";
import { classifyExternalOutcome } from "../src/subagents/external/harness.js";
import { resolveVerificationVerdict } from "../src/subagents/verification-outcome.js";

/** Spec 066: argv assembly, stream-json parsing, and progress labels for cursor-cli. */

const baseInvocation = {
	argv: ["agent"],
	artifactDir: "/tmp/artifacts/run-1",
	promptFile: "/tmp/artifacts/run-1/prompt.txt",
	systemPromptFile: "/tmp/artifacts/run-1/system-prompt.txt",
};

function ndjson(events: unknown[]): string {
	return events.map((event) => JSON.stringify(event)).join("\n");
}

describe("cursor-cli harness: buildInvocation", () => {
	it("appends the protocol flags and --trust, with no positional prompt and no preset session id", () => {
		const result = cursorCliHarness.buildInvocation({
			...baseInvocation,
			argv: ["agent", "--mode", "ask"],
		});
		expect(result.executable).toBe("agent");
		expect(result.resumable).toBe(true);
		expect(result.presetSessionId).toBeUndefined();
		expect(result.args).toEqual(["--mode", "ask", "-p", "--output-format", "stream-json", "--trust"]);
		expect(result.args).not.toContain(baseInvocation.promptFile);
		expect(result.args).not.toContain("--force");
		expect(result.args).not.toContain("--yolo");
		expect(result.args).not.toContain("-f");
	});

	it("resumes with --resume and the given id, and does not mint a new id", () => {
		const result = cursorCliHarness.buildInvocation({ ...baseInvocation, resumeSessionId: "session-abc" });
		expect(result.args).toEqual(["-p", "--output-format", "stream-json", "--trust", "--resume", "session-abc"]);
		expect(result.presetSessionId).toBeUndefined();
	});

	it.each([
		{ name: "no brackets", model: "gpt-5", expected: "gpt-5[effort=high]", warning: undefined },
		{
			name: "appends an effort key",
			model: "name[context=1m,fast=false]",
			expected: "name[context=1m,fast=false,effort=high]",
			warning: undefined,
		},
		{
			name: "keeps an existing effort value",
			model: "name[context=1m,effort=low]",
			expected: "name[context=1m,effort=low]",
			warning: /already sets effort=/,
		},
		{
			name: "does not rewrite an illegal bracket",
			model: "name[context=1m]extra",
			expected: "name[context=1m]extra",
			warning: /not a single trailing bracket list/,
		},
	])("$name", ({ model, expected, warning }) => {
		const result = cursorCliHarness.buildInvocation({
			...baseInvocation,
			model,
			thinkingLevel: "high",
		});
		const modelFlag = result.args.indexOf("--model");
		expect(result.args[modelFlag + 1]).toBe(expected);
		if (warning) expect(result.warnings?.join("\n")).toMatch(warning);
		else expect(result.warnings).toBeUndefined();
	});

	it("keeps caller flags, fills missing model/effort, and warns on a non-stream format", () => {
		const trusted = cursorCliHarness.buildInvocation({ ...baseInvocation, argv: ["agent", "--trust"] });
		expect(trusted.args.filter((token) => token === "--trust" || token.startsWith("--trust="))).toEqual(["--trust"]);
		const trustedValue = cursorCliHarness.buildInvocation({
			...baseInvocation,
			argv: ["agent", "--trust=workspace"],
		});
		expect(trustedValue.args.filter((token) => token === "--trust" || token.startsWith("--trust="))).toEqual([
			"--trust=workspace",
		]);

		const existingModel = cursorCliHarness.buildInvocation({
			...baseInvocation,
			argv: ["agent", "--model", "sonnet"],
			model: "gpt-5",
			thinkingLevel: "high",
		});
		expect(existingModel.args).toEqual(["--model", "sonnet", "-p", "--output-format", "stream-json", "--trust"]);
		expect(existingModel.warnings?.join("\n")).toMatch(/already passes --model or -m/);

		const effortPlaceholder = cursorCliHarness.buildInvocation({
			...baseInvocation,
			argv: ["cursor-wrapper", "--effort", "$EFFORT"],
			model: "gpt-5",
			thinkingLevel: "high",
		});
		expect(effortPlaceholder).toMatchObject({ executable: "cursor-wrapper" });
		expect(effortPlaceholder.args).toEqual([
			"--effort",
			"high",
			"-p",
			"--output-format",
			"stream-json",
			"--model",
			"gpt-5",
			"--trust",
		]);

		const unsetEffort = cursorCliHarness.buildInvocation({ ...baseInvocation, model: "gpt-5" });
		expect(unsetEffort.args).toContain("gpt-5");
		expect(unsetEffort.args.some((token) => token.includes("effort="))).toBe(false);

		const off = cursorCliHarness.buildInvocation({ ...baseInvocation, model: "gpt-5", thinkingLevel: "off" });
		expect(off.args).toContain("gpt-5[effort=low]");
		const max = cursorCliHarness.buildInvocation({ ...baseInvocation, model: "gpt-5", thinkingLevel: "max" });
		expect(max.args).toContain("gpt-5[effort=max]");
		const auto = cursorCliHarness.buildInvocation({ ...baseInvocation, model: "auto", thinkingLevel: "medium" });
		expect(auto.args).toContain("auto");
		expect(auto.args.some((token) => token.includes("effort="))).toBe(false);
		expect(auto.warnings?.join("\n")).toMatch(/auto router does not accept/);

		const noModel = cursorCliHarness.buildInvocation({ ...baseInvocation, thinkingLevel: "high" });
		expect(noModel.args).not.toContain("--model");
		expect(noModel.warnings?.join("\n")).toMatch(/default model/);

		const textFormat = cursorCliHarness.buildInvocation({
			...baseInvocation,
			argv: ["agent", "--output-format", "text"],
		});
		expect(textFormat.args).toEqual(["--output-format", "text", "-p", "--output-format", "stream-json", "--trust"]);
		expect(textFormat.warnings?.join("\n")).toMatch(/stream-json/);

		const thinkingWarn = cursorCliHarness.roleWarnings?.({
			entryName: "cursor-main.md",
			harness: "cursor-cli",
			command: "agent --force",
			mutates: "write",
			memory: "none",
			modelConfigured: true,
			thinkingLevel: "high",
		});
		expect(thinkingWarn?.join("\n")).toMatch(/\[effort=\.\.\.\]/);
	});
});

describe("cursor-cli harness: parseOutcome", () => {
	it("prefers the last complete assistant message over the concatenated result text and builds an execution digest", () => {
		const outcome = cursorCliHarness.parseOutcome({
			exitCode: 0,
			eventsText: ndjson([
				{ type: "system", subtype: "init", session_id: "sess-1" },
				{ type: "assistant", message: { content: [{ type: "text", text: "Checking." }] } },
				{
					type: "tool_call",
					subtype: "started",
					call_id: "c1",
					tool_call: { shellToolCall: { args: { command: "npm test" } } },
				},
				{
					type: "tool_call",
					subtype: "completed",
					call_id: "c1",
					tool_call: { shellToolCall: { args: { command: "npm test" }, result: { exit_code: 0 } } },
				},
				{
					type: "tool_call",
					subtype: "started",
					call_id: "c2",
					tool_call: { writeToolCall: { args: { path: "src/b.ts" } } },
				},
				{ type: "assistant", message: { content: [{ type: "text", text: "VERDICT: PASS" }] } },
				{
					type: "assistant",
					timestamp_ms: 3,
					message: { content: [{ type: "text", text: "VERDICT: PASS\nextra" }] },
				},
				{
					type: "result",
					subtype: "success",
					result: "Checking.VERDICT: PASS",
					session_id: "sess-2",
					duration_ms: 10,
					duration_api_ms: 9,
				},
			]),
		});
		expect(outcome.finalText).toBe("VERDICT: PASS");
		expect(outcome.terminalSeen).toBe(true);
		expect(outcome.protocolStatus).toBe("completed");
		expect(outcome.sessionId).toBe("sess-2");
		expect(outcome.usageKnown).toBe(false);
		expect(outcome.costKnown).toBe(false);
		expect(outcome.usage).toBeUndefined();
		expect(outcome.execution).toEqual({
			turns: 2,
			toolCalls: 2,
			commands: [{ command: "npm test", exitCode: 0, failed: false }],
			filesEdited: ["src/b.ts"],
		});
		expect(resolveVerificationVerdict({ finalText: outcome.finalText, runFailed: false })).toBe("pass");
		expect(classifyExternalOutcome("cursor-cli", outcome).status).toBe("completed");
	});

	it("uses the string result when no complete assistant text was seen", () => {
		const outcome = cursorCliHarness.parseOutcome({
			exitCode: 0,
			eventsText: ndjson([{ type: "result", subtype: "success", result: "VERDICT: PASS", session_id: "sess-1" }]),
		});
		expect(outcome.finalText).toBe("VERDICT: PASS");
		expect(outcome.protocolStatus).toBe("completed");
		expect(resolveVerificationVerdict({ finalText: outcome.finalText, runFailed: false })).toBe("pass");
	});

	it("keeps a failed result's own message even when assistant text is present", () => {
		const outcome = cursorCliHarness.parseOutcome({
			exitCode: 1,
			eventsText: ndjson([
				{ type: "assistant", message: { content: [{ type: "text", text: "I hit an error" }] } },
				{
					type: "result",
					subtype: "success",
					is_error: true,
					result: "authentication failed",
					session_id: "sess-1",
				},
			]),
		});
		expect(outcome.finalText).toBe("I hit an error");
		expect(outcome.protocolStatus).toBe("failed");
		expect(outcome.errorMessage).toBe("authentication failed");
		expect(outcome.usageKnown).toBe(false);
		expect(outcome.costKnown).toBe(false);
		expect(classifyExternalOutcome("cursor-cli", outcome).status).toBe("failed");
	});

	it("reports the failure subtype when the result text is empty, and preserves earlier error events", () => {
		const outcome = cursorCliHarness.parseOutcome({
			exitCode: 1,
			eventsText: ndjson([{ type: "result", subtype: "error", is_error: false, result: "  " }]),
		});
		expect(outcome.protocolStatus).toBe("failed");
		expect(outcome.errorMessage).toBe("cursor-cli reported error");
		expect(outcome.finalText).toBe("");

		const preserved = cursorCliHarness.parseOutcome({
			exitCode: 1,
			eventsText: ndjson([
				{ type: "error", message: "invalid api key" },
				{ type: "result", subtype: "error", is_error: true, result: "" },
			]),
		});
		expect(preserved.errorMessage).toBe("invalid api key");
	});

	it("does not treat assistant text as completion when no result event arrived", () => {
		const outcome = cursorCliHarness.parseOutcome({
			exitCode: 0,
			stderrTail: "  Not logged in\n",
			eventsText: ndjson([
				{ type: "system", subtype: "init", session_id: "sess-9" },
				{ type: "assistant", message: { content: [{ type: "text", text: "partial answer" }] } },
			]),
		});
		expect(outcome.terminalSeen).toBe(false);
		expect(outcome.protocolStatus).toBe("absent");
		expect(outcome.finalText).toBe("partial answer");
		expect(outcome.sessionId).toBe("sess-9");
		expect(outcome.errorMessage).toBe("Not logged in");
		expect(classifyExternalOutcome("cursor-cli", outcome).status).toBe("failed");

		// When killed before a terminal event with only incremental assistant frames, recover streamed text.
		const streamedOnly = cursorCliHarness.parseOutcome({
			exitCode: undefined,
			eventsText: ndjson([
				{ type: "assistant", timestamp_ms: 1, message: { content: [{ type: "text", text: "partial stream" }] } },
			]),
		});
		expect(streamedOnly.terminalSeen).toBe(false);
		expect(streamedOnly.finalText).toBe("partial stream");
	});

	it("ignores incremental assistant lines when choosing the final text", () => {
		const outcome = cursorCliHarness.parseOutcome({
			exitCode: 0,
			eventsText: ndjson([
				{ type: "assistant", timestamp_ms: 1, message: { content: [{ type: "text", text: "Che" }] } },
				{ type: "assistant", model_call_id: "call-1", message: { content: [{ type: "text", text: "Checking." }] } },
				{ type: "result", subtype: "success", result: "" },
			]),
		});
		expect(outcome.finalText).toBe("");
		expect(outcome.protocolStatus).toBe("completed");
	});
});

describe("cursor-cli harness: toProgressLabel", () => {
	it("names the subject, hides file text, and drops completed calls and garbage", () => {
		expect(
			cursorCliHarness.toProgressLabel?.(
				JSON.stringify({
					type: "tool_call",
					subtype: "started",
					tool_call: { readToolCall: { args: { path: "src/a.ts" } } },
				}),
			),
		).toBe("read src/a.ts");

		const write = cursorCliHarness.toProgressLabel?.(
			JSON.stringify({
				type: "tool_call",
				subtype: "started",
				tool_call: {
					writeToolCall: {
						args: {
							path: "src/a.ts",
							fileText: "SECRET_FILE",
							content: "SECRET_CONTENT",
							result: "SECRET_RESULT",
						},
					},
				},
			}),
		);
		expect(write).toBe("write src/a.ts");
		expect(write).not.toContain("SECRET");

		expect(
			cursorCliHarness.toProgressLabel?.(
				JSON.stringify({
					type: "tool_call",
					subtype: "completed",
					tool_call: { readToolCall: { args: { path: "src/a.ts" } } },
				}),
			),
		).toBeUndefined();
		expect(cursorCliHarness.toProgressLabel?.("not json")).toBeUndefined();

		const clipped = cursorCliHarness.toProgressLabel?.(
			JSON.stringify({
				type: "tool_call",
				subtype: "started",
				tool_call: { shellToolCall: { args: { command: `${"a".repeat(120)}\nSECRET_SECOND` } } },
			}),
		);
		expect(clipped).toHaveLength(80);
		expect(clipped?.startsWith("shell a")).toBe(true);
		expect(clipped).not.toContain("SECRET_SECOND");
		expect(
			cursorCliHarness.toProgressLabel?.(
				JSON.stringify({
					type: "tool_call",
					subtype: "started",
					tool_call: { function: { name: "Shell", arguments: { command: "echo   hi\nsecret" } } },
				}),
			),
		).toBe("Shell echo hi");

		expect(
			cursorCliHarness.toProgressLabel?.(
				JSON.stringify({
					type: "tool_call",
					subtype: "started",
					tool_call: { function: { name: "grep", arguments: JSON.stringify({ pattern: "foo" }) } },
				}),
			),
		).toBe("grep foo");
		expect(
			cursorCliHarness.toProgressLabel?.(
				JSON.stringify({
					type: "tool_call",
					subtype: "started",
					tool_call: { function: { name: "grep", arguments: "{" } },
				}),
			),
		).toBe("grep");
	});
});

describe("cursor-cli harness: roleWarnings", () => {
	it.each([
		{ file: "read-f.md", command: "agent -f", mutates: "read", force: "modify", worktree: false },
		{ file: "read-force.md", command: "agent --force", mutates: "read", force: "modify", worktree: false },
		{ file: "read-yolo.md", command: "agent --yolo", mutates: "read", force: "modify", worktree: false },
		{ file: "read-lookalike.md", command: "agent /tmp/not--yolo", mutates: "read", force: "none", worktree: false },
		{ file: "write-missing.md", command: "agent --mode ask", mutates: "write", force: "print", worktree: false },
		{
			file: "write-lookalike.md",
			command: "agent /tmp/not--force",
			mutates: "write",
			force: "print",
			worktree: false,
		},
		{ file: "write-f.md", command: "agent -f", mutates: "write", force: "none", worktree: false },
		{ file: "write-force.md", command: "agent --force", mutates: "write", force: "none", worktree: false },
		{ file: "write-yolo.md", command: "agent --yolo", mutates: "write", force: "none", worktree: false },
		{ file: "worktree.md", command: "agent --force --worktree", mutates: "write", force: "none", worktree: true },
		{ file: "worktree-eq.md", command: "agent --worktree=feature", mutates: "read", force: "none", worktree: true },
		{ file: "worktree-w.md", command: "agent -w", mutates: "read", force: "none", worktree: true },
	] as const)("$file warns on misconfiguration", ({ file, command, mutates, force, worktree }) => {
		const warnings = (
			cursorCliHarness.roleWarnings?.({
				entryName: file,
				harness: "cursor-cli",
				command,
				mutates,
				memory: "none",
				modelConfigured: false,
			}) ?? []
		).join("\n");
		if (force === "print") expect(warnings).toContain("print mode does not write");
		if (force === "modify") expect(warnings).toContain("can modify files");
		if (force === "none") {
			expect(warnings).not.toContain("print mode does not write");
			expect(warnings).not.toContain("can modify files");
		}
		if (worktree) expect(warnings).toContain("worktrees");
		else expect(warnings).not.toContain("worktrees");
	});
});
