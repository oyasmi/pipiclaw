import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { describe, expect, it } from "vitest";
import { antigravityCliHarness } from "../src/subagents/external/antigravity-cli.js";
import { claudeCodeHarness } from "../src/subagents/external/claude-code.js";
import { codexCliHarness } from "../src/subagents/external/codex-cli.js";
import { cursorCliHarness } from "../src/subagents/external/cursor-cli.js";
import { execHarness } from "../src/subagents/external/exec.js";
import {
	classifyExternalOutcome,
	detectExistingFlags,
	type ExternalHarness,
	expandPlaceholders,
} from "../src/subagents/external/harness.js";
import { piCliHarness } from "../src/subagents/external/pi-cli.js";
import { getExternalHarness } from "../src/subagents/external/registry.js";
import { SENSITIVE_ENV_VAR_NAMES } from "../src/subagents/external/run.js";
import { finalizeExternalRun } from "../src/subagents/external/settlement.js";
import { EXTERNAL_HARNESS_IDS } from "../src/subagents/run-record.js";

/**
 * Contract rules every *structured* harness (stream protocol with a terminal event) must honor.
 * `exec` is exempt by design: its stdout text and exit code are the whole protocol, so it can
 * never produce "unparsable" and always reports a protocol status (see exec-harness.test.ts).
 */
const STRUCTURED_HARNESSES: Array<{ harness: ExternalHarness; garbage: string }> = [
	{ harness: claudeCodeHarness, garbage: 'not json\n{"broken"' },
	{ harness: codexCliHarness, garbage: "not json at all\n{{{broken" },
	{ harness: cursorCliHarness, garbage: "not json\n[1, 2, 3]" },
	{ harness: antigravityCliHarness, garbage: "not json\n[1, 2, 3]" },
	{ harness: piCliHarness, garbage: "not json\n[1, 2, 3]" },
];

describe.each(STRUCTURED_HARNESSES)(
	"$harness.id harness: shared structured-protocol contract",
	({ harness, garbage }) => {
		it("degrades to unparsable instead of throwing on garbage input", () => {
			const outcome = harness.parseOutcome({ eventsText: garbage, exitCode: 1 });
			expect(outcome.protocolStatus).toBe("unparsable");
			expect(outcome.terminalSeen).toBe(false);
		});

		// Exit code alone is not completion evidence for a structured harness: without the protocol's
		// terminal event the run is "absent", and the shared classifier must fail it rather than let
		// a killed-but-exited process count as done.
		it("treats exit 0 without a terminal event as 'absent', which the classifier still fails", () => {
			expect(EXTERNAL_HARNESS_IDS.filter((id) => getExternalHarness(id)?.requiresProtocolTerminal).sort()).toEqual(
				STRUCTURED_HARNESSES.map((entry) => entry.harness.id).sort(),
			);
			const outcome = harness.parseOutcome({ eventsText: "", exitCode: 0 });
			expect(outcome.protocolStatus).toBe("absent");
			expect(outcome.terminalSeen).toBe(false);
			expect(classifyExternalOutcome(harness, outcome).status).toBe("failed");
		});

		// P1a: every structured harness implements progress labeling, and it degrades the same way
		// parseOutcome does — never throws, undefined for garbage.
	},
);

describe("streaming external outcome parsing (O(1) chunked reads)", () => {
	it("splits NDJSON strictly on LF across arbitrary chunk boundaries while preserving U+2028/U+2029 inside JSON strings", () => {
		const textWithUnicodeSep = "line1\u2028line2\u2029done";
		const payload = `${[
			JSON.stringify({
				type: "session",
				version: 3,
				id: "sess-stream",
				timestamp: "2026-12-19T00:00:00.000Z",
				cwd: "/repo",
			}),
			JSON.stringify({ type: "message_end", message: { role: "user", content: "hi" } }),
			JSON.stringify({
				type: "message_end",
				message: { role: "assistant", content: [{ type: "text", text: textWithUnicodeSep }], stopReason: "stop" },
			}),
			JSON.stringify({ type: "agent_settled", aborted: false }),
		].join("\n")}\n`;

		const parser = piCliHarness.createOutcomeParser({ exitCode: 0 });
		for (let i = 0; i < payload.length; i += 17) {
			parser.feedChunk(payload.slice(i, i + 17));
		}
		const streamed = parser.finish();
		const whole = piCliHarness.parseOutcome({ eventsText: payload, exitCode: 0 });
		expect(streamed).toEqual(whole);
		expect(streamed.finalText).toBe(textWithUnicodeSep);
	});

	it("stops exec chunk consumption early past the capture cap and reads bounded stderr tails in finalizeExternalRun", async () => {
		const parser = execHarness.createOutcomeParser({ exitCode: 0 });
		expect(parser.feedChunk("a".repeat(10_000))).toBe(true);
		expect(parser.feedChunk("b".repeat(10_000))).toBe(false);
		expect(parser.feedChunk("Z".repeat(10_000))).toBe(false);
		const outcome = parser.finish();
		expect(outcome.finalText).toContain("output truncated at 16000 characters");
		expect(outcome.finalText).not.toContain("ZZZ");

		const dir = mkdtempSync(join(tmpdir(), "pipiclaw-stream-settle-"));
		try {
			writeFileSync(join(dir, "events.jsonl"), "x".repeat(40_000), "utf-8");
			writeFileSync(join(dir, "stderr.log"), `${"noise\n".repeat(5_000)}FINAL_STDERR_MARKER`, "utf-8");
			let settledOutput = "";
			let settledFailure = "";
			await finalizeExternalRun(
				{
					harnessId: "exec",
					purpose: "work",
					workingDirectory: dir,
					artifactDir: dir,
					exitCode: 1,
					durationMs: 10,
				},
				async (settleInput) => {
					settledOutput = settleInput.outputText;
					settledFailure = settleInput.failureReason ?? "";
				},
				{ announce: false },
			);
			expect(settledOutput).toContain("output truncated at 16000 characters");
			expect(settledFailure).toBe("exec exited with code 1");

			// Also verify streaming settlement honors `resumable: false` by withholding sessionId.
			writeFileSync(
				join(dir, "events.jsonl"),
				`${[
					JSON.stringify({
						type: "session",
						version: 3,
						id: "ephemeral-id",
						timestamp: "2026-12-19T00:00:00.000Z",
						cwd: dir,
					}),
					JSON.stringify({ type: "message_end", message: { role: "user", content: "hi" } }),
					JSON.stringify({
						type: "message_end",
						message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" },
					}),
					JSON.stringify({ type: "agent_settled", aborted: false }),
				].join("\n")}\n`,
				"utf-8",
			);
			let settledSessionId: string | undefined = "sentinel";
			await finalizeExternalRun(
				{
					harnessId: "pi-cli",
					purpose: "work",
					workingDirectory: dir,
					artifactDir: dir,
					exitCode: 0,
					durationMs: 10,
					resumable: false,
				},
				async (settleInput) => {
					settledSessionId = settleInput.sessionId;
				},
				{ announce: false },
			);
			expect(settledSessionId).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("verifies resumed session ids uniformly across all five structured harnesses and backfills runtime-observed model", () => {
		const mismatchCases = [
			{
				harness: claudeCodeHarness,
				eventsText: `${JSON.stringify({ type: "system", subtype: "init", session_id: "wrong-claude", model: "claude-sonnet-4-6" })}\n${JSON.stringify({ type: "result", is_error: false, session_id: "wrong-claude", result: "ok" })}`,
				expectedModel: "claude-sonnet-4-6",
			},
			{
				harness: codexCliHarness,
				eventsText: `${JSON.stringify({ type: "thread.started", thread_id: "wrong-thread" })}\n${JSON.stringify({ type: "turn.completed" })}`,
				expectedModel: undefined,
			},
			{
				harness: cursorCliHarness,
				eventsText: `${JSON.stringify({ type: "system", subtype: "init", session_id: "wrong-cursor", model: "grok-4.7-high" })}\n${JSON.stringify({ type: "result", subtype: "success", session_id: "wrong-cursor", result: "ok" })}`,
				expectedModel: "grok-4.7-high",
			},
			{
				harness: antigravityCliHarness,
				eventsText: `${JSON.stringify({ event: "init", conversation_id: "wrong-agy", init: { model: "Gemini 4 Neon" } })}\n${JSON.stringify({ event: "result", conversation_id: "wrong-agy", result: { conversation_id: "wrong-agy", status: "SUCCESS", response: "ok" } })}`,
				expectedModel: "Gemini 4 Neon",
			},
			{
				harness: piCliHarness,
				eventsText: `${JSON.stringify({ type: "session", version: 3, id: "wrong-pi", timestamp: "2026-12-19T00:00:00.000Z", cwd: "/repo" })}\n${JSON.stringify({ type: "message_end", message: { role: "assistant", provider: "zai-coding-cn", model: "glm-5.3-flash", content: [{ type: "text", text: "ok" }], stopReason: "stop" } })}\n${JSON.stringify({ type: "agent_settled", aborted: false })}`,
				expectedModel: "zai-coding-cn/glm-5.3-flash",
			},
		];

		for (const { harness, eventsText, expectedModel } of mismatchCases) {
			expect(harness.verifiesResumeSession, harness.id).toBe(true);
			const fresh = harness.parseOutcome({ eventsText, exitCode: 0 });
			expect(fresh.protocolStatus, harness.id).toBe("completed");
			expect(fresh.model, harness.id).toBe(expectedModel);

			const mismatched = harness.parseOutcome({
				eventsText,
				exitCode: 0,
				expectedResumeSessionId: "expected-session-id",
			});
			expect(mismatched.protocolStatus, harness.id).toBe("failed");
			expect(mismatched.resumeMismatch, harness.id).toBe(true);
			expect(mismatched.sessionId, harness.id).toBeUndefined();
			expect(mismatched.errorMessage, harness.id).toContain("expected-session-id");
		}
	});

	it("keeps SENSITIVE_ENV_VAR_NAMES in sync with every @earendil-works/pi-ai builtin provider API key env var", async () => {
		// Host-infrastructure / non-key selector vars intentionally left inheritable for external tools.
		const EXEMPT_INFRA_ENV_VARS = new Set([
			"AWS_PROFILE",
			"AWS_ACCESS_KEY_ID",
			"AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
			"AWS_CONTAINER_CREDENTIALS_FULL_URI",
			"AWS_WEB_IDENTITY_TOKEN_FILE",
			"GOOGLE_APPLICATION_CREDENTIALS",
			"GOOGLE_CLOUD_PROJECT",
			"GCLOUD_PROJECT",
			"GOOGLE_CLOUD_LOCATION",
			"ANTHROPIC_FEDERATION_RULE_ID",
			"CLOUDFLARE_ACCOUNT_ID",
			"CLOUDFLARE_GATEWAY_ID",
		]);
		const controller = new AbortController();
		const missing: string[] = [];
		for (const provider of builtinProviders()) {
			const resolve = provider.auth?.apiKey?.resolve;
			if (!resolve) continue;
			const probed: string[] = [];
			try {
				await resolve({
					ctx: {
						env: async (name: string) => {
							probed.push(name);
							return undefined;
						},
						fileExists: async () => false,
					},
					signal: controller.signal,
				});
			} catch {
				// Ignore provider-specific checks that require more context; probed env names are already captured.
			}
			for (const name of probed) {
				if (!SENSITIVE_ENV_VAR_NAMES.has(name) && !EXEMPT_INFRA_ENV_VARS.has(name)) {
					missing.push(`${provider.id}:${name}`);
				}
			}
		}
		expect(missing).toEqual([]);
	});
});

describe("exec harness: parseOutcome", () => {
	it("reports completed on exit 0 with terminalSeen always false, and failed on non-zero exit code", () => {
		const ok = execHarness.parseOutcome({ eventsText: "plain stdout output\n", exitCode: 0 });
		expect(ok.finalText).toBe("plain stdout output\n");
		expect(ok.terminalSeen).toBe(false);
		expect(ok.protocolStatus).toBe("completed");
		expect(ok.usageKnown).toBe(false);
		expect(ok.costKnown).toBe(false);
		expect(classifyExternalOutcome("exec", ok).status).toBe("completed");

		const failed = execHarness.parseOutcome({ eventsText: "error output", exitCode: 1 });
		expect(failed.protocolStatus).toBe("failed");
		expect(classifyExternalOutcome("exec", failed).status).toBe("failed");
		expect(failed.errorMessage).toContain("exit");
		expect(classifyExternalOutcome("exec", { ...failed, errorMessage: undefined, exitCode: 1 }).failureReason).toBe(
			"exec exited with code 1",
		);
	});
});

describe("expandPlaceholders (spec 042, D10)", () => {
	it("drops a token combining a flag and an unresolved placeholder in one string", () => {
		const { argv, dropped } = expandPlaceholders(["-c", "model_reasoning_effort=$EFFORT"], {});
		expect(argv).toEqual(["-c"]);
		expect(dropped).toEqual(["model_reasoning_effort=$EFFORT"]);

		const codexStyleArgs = ["-c", "model=gpt-5", "--config=model_reasoning_effort=high"];
		expect(detectExistingFlags(codexStyleArgs)).toEqual({ model: false, effort: false });
		expect(detectExistingFlags(codexStyleArgs, { codexConfigFlag: true })).toEqual({ model: true, effort: true });
		expect(
			detectExistingFlags(["-m", "foo", "--thinking", "high"], { shortModelFlag: false, thinkingAlias: false }),
		).toEqual({ model: false, effort: false });
		expect(
			detectExistingFlags(["--model", "foo", "--effort=high"], { shortModelFlag: false, thinkingAlias: false }),
		).toEqual({ model: true, effort: true });

		const claudePlan = claudeCodeHarness.buildInvocation({
			argv: ["claude", "-c", "model=ignored"],
			artifactDir: "/work/artifacts",
			promptFile: "/work/artifacts/prompt.txt",
			model: "claude-sonnet-4-6",
			thinkingLevel: "high",
		});
		expect(claudePlan.args).toContain("--model");
		expect(claudePlan.args).toContain("claude-sonnet-4-6");
		expect(claudePlan.args).toContain("--effort");
	});

	it("substitutes provided placeholders and drops only the token referencing a missing one", () => {
		const { argv, used, dropped } = expandPlaceholders(["--model", "$MODEL", "--effort", "$EFFORT"], {
			$EFFORT: "high",
		});
		expect(argv).toEqual(["--model", "--effort", "high"]);
		expect(used.has("$EFFORT")).toBe(true);
		expect(used.has("$MODEL")).toBe(false);
		expect(dropped).toEqual(["$MODEL"]);
	});
});
