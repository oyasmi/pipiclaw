import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_SECURITY_CONFIG } from "../../../src/security/config.js";
import { launchExternalRun } from "../../../src/subagents/external/run.js";
import type { RunHarness } from "../../../src/subagents/run-record.js";
import { configureSubAgentRuntime, getSubAgentRunManager, testManagers } from "../../helpers/background-runtime.js";
import { useTempDirs } from "../../helpers/fixtures.js";

/**
 * a real, non-mocked smoke test against the actual `claude`/`codex` CLIs on this
 * machine — every other harness test drives `parseOutcome` with hand-written fixtures, which only
 * proves the code agrees with itself, not with the real CLI's current output schema. This is the
 * one place that gap is closed, and it is opt-in on purpose: it needs the target CLI installed and
 * already authenticated, which no CI box can assume. Never part of `npm run test`, `npm run
 * check`, or deterministic `npm run test:e2e` — only `npm run test:e2e:external` with
 * `PIPICLAW_E2E_HARNESS` set runs it.
 *
 * Not a gate: a failure here means "the adapter has likely drifted from the CLI's current
 * protocol", worth investigating, not necessarily a regression in this commit.
 */

const REQUESTED_HARNESSES = (process.env.PIPICLAW_E2E_HARNESS ?? "")
	.split(",")
	.map((value) => value.trim())
	.filter(
		(value): value is RunHarness =>
			value === "claude-code" ||
			value === "codex-cli" ||
			value === "cursor-cli" ||
			value === "antigravity-cli" ||
			value === "pi-cli",
	);

const createTempWorkspace = useTempDirs("pipiclaw-subagent-e2e-smoke-");

function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
	return new Promise((resolve, reject) => {
		const start = Date.now();
		const tick = () => {
			if (predicate()) return resolve();
			if (Date.now() - start > timeoutMs) return reject(new Error("waitFor timed out"));
			setTimeout(tick, 250);
		};
		tick();
	});
}

const HARNESS_COMMAND: Record<RunHarness, string> = {
	"claude-code": "claude -p --dangerously-skip-permissions",
	"codex-cli": "codex exec --sandbox read-only --skip-git-repo-check",
	"cursor-cli": "agent --mode ask",
	"antigravity-cli": "agy --mode accept-edits --sandbox",
	"pi-cli": "pi --no-mcp --no-extensions",
	exec: "true", // never requested via PIPICLAW_E2E_HARNESS; exec has no protocol to drift.
};

const describeSmoke = REQUESTED_HARNESSES.length > 0 ? describe : describe.skip;

describeSmoke("external harness smoke (spec 042, D12, opt-in via PIPICLAW_E2E_HARNESS)", () => {
	it.each(REQUESTED_HARNESSES.map((harness) => [harness] as const))(
		"%s: a minimal real dispatch completes with non-empty output",
		async (harness) => {
			const workspaceDir = createTempWorkspace();
			const channelId = `dingtalk:dm:e2e_smoke_${harness}`;
			const artifactDir = join(workspaceDir, channelId, "subagent-artifacts", `run-smoke-${harness}`);
			mkdirSync(artifactDir, { recursive: true });
			configureSubAgentRuntime({});

			if (harness === "pi-cli") {
				const inputPath = join(workspaceDir, "smoke-input.txt");
				const outputPath = join(workspaceDir, "smoke-output.txt");
				writeFileSync(inputPath, "SMOKE_TOKEN_PI\n", "utf-8");

				const piModel = process.env.PIPICLAW_E2E_PI_MODEL?.trim() || undefined;
				const run1Id = `run-smoke-${harness}`;
				const result1 = await launchExternalRun({
					...testManagers(channelId),
					runId: run1Id,
					channelId,
					label: "e2e smoke pi turn 1",
					agent: "smoke",
					source: "inline",
					harness,
					command: HARNESS_COMMAND[harness],
					externalModelRef: piModel,
					maxWallTimeSec: 90,
					systemPrompt: "You are a smoke-test agent.",
					task: `Read "${inputPath}" using read and write its exact contents to "${outputPath}" using write, then confirm completion.`,
					workingDirectory: workspaceDir,
					artifactDir,
					purpose: "work",
					mutates: "write",
					workspaceDir,
					securityConfig: DEFAULT_SECURITY_CONFIG,
				});
				expect(result1.ok).toBe(true);

				const manager = getSubAgentRunManager(channelId);
				await waitFor(() => manager.get(run1Id)?.status !== "running", 85_000);

				const record1 = manager.get(run1Id);
				expect(record1?.status, record1?.failureReason ?? "no failure reason recorded").toBe("completed");
				expect(existsSync(outputPath)).toBe(true);
				expect(readFileSync(outputPath, "utf-8").trim()).toBe("SMOKE_TOKEN_PI");
				expect(readFileSync(join(artifactDir, "output.md"), "utf-8").trim().length).toBeGreaterThan(0);
				const events1 = readFileSync(join(artifactDir, "events.jsonl"), "utf-8");
				expect(events1).toContain('"type":"tool_execution_start"');
				expect(events1).toContain('"type":"agent_settled"');
				expect(record1?.sessionId).toBeTruthy();
				expect(record1?.usageKnown).toBe(true);
				expect(record1?.usage.total ?? 0).toBeGreaterThan(0);

				const run2Id = `run-smoke-${harness}-followup`;
				const artifactDir2 = join(workspaceDir, channelId, "subagent-artifacts", run2Id);
				mkdirSync(artifactDir2, { recursive: true });
				const result2 = await launchExternalRun({
					...testManagers(channelId),
					runId: run2Id,
					channelId,
					label: "e2e smoke pi follow-up",
					agent: "smoke",
					source: "inline",
					harness,
					command: HARNESS_COMMAND[harness],
					externalModelRef: piModel,
					maxWallTimeSec: 90,
					systemPrompt: "You are a smoke-test agent.",
					task: "Without reading any files again, state the exact token you just wrote into smoke-output.txt.",
					workingDirectory: workspaceDir,
					artifactDir: artifactDir2,
					purpose: "work",
					mutates: "write",
					resumeSessionId: record1?.sessionId,
					workspaceDir,
					securityConfig: DEFAULT_SECURITY_CONFIG,
				});
				expect(result2.ok).toBe(true);

				await waitFor(() => manager.get(run2Id)?.status !== "running", 85_000);
				const record2 = manager.get(run2Id);
				expect(record2?.status, record2?.failureReason ?? "no failure reason recorded").toBe("completed");
				expect(record2?.sessionId).toBe(record1?.sessionId);
				expect(readFileSync(join(artifactDir2, "output.md"), "utf-8")).toContain("SMOKE_TOKEN_PI");
				expect(record2?.usageKnown).toBe(true);
				expect(record2?.usage.total ?? 0).toBeGreaterThan(0);
				return;
			}

			if (harness === "antigravity-cli") {
				// Spec 068 §6.6: isolated writable temp workspace exercising "read input -> write output -> follow-up".
				const inputPath = join(workspaceDir, "smoke-input.txt");
				const outputPath = join(workspaceDir, "smoke-output.txt");
				writeFileSync(inputPath, "SMOKE_TOKEN_068\n", "utf-8");

				const run1Id = `run-smoke-${harness}`;
				const result1 = await launchExternalRun({
					...testManagers(channelId),
					runId: run1Id,
					channelId,
					label: "e2e smoke turn 1",
					agent: "smoke",
					source: "inline",
					harness,
					command: HARNESS_COMMAND[harness],
					maxWallTimeSec: 90,
					systemPrompt: "You are a smoke-test agent.",
					task: `Read "${inputPath}" using read_file and write its exact contents to "${outputPath}" using write_file, then confirm completion.`,
					workingDirectory: workspaceDir,
					artifactDir,
					purpose: "work",
					mutates: "write",
					workspaceDir,
					securityConfig: DEFAULT_SECURITY_CONFIG,
				});
				expect(result1.ok).toBe(true);

				const manager = getSubAgentRunManager(channelId);
				await waitFor(() => manager.get(run1Id)?.status !== "running", 85_000);

				const record1 = manager.get(run1Id);
				expect(record1?.status, record1?.failureReason ?? "no failure reason recorded").toBe("completed");
				expect(existsSync(outputPath)).toBe(true);
				expect(readFileSync(outputPath, "utf-8").trim()).toBe("SMOKE_TOKEN_068");
				expect(readFileSync(join(artifactDir, "output.md"), "utf-8").trim().length).toBeGreaterThan(0);
				const events1 = readFileSync(join(artifactDir, "events.jsonl"), "utf-8");
				expect(events1).toContain('"step_type":"tool"');
				expect(record1?.sessionId).toBeTruthy();
				expect(record1?.usageKnown).toBe(true);
				expect(record1?.costKnown).toBe(false);
				expect(record1?.usage.input ?? 0).toBeGreaterThan(0);
				expect(record1?.usage.output ?? 0).toBeGreaterThan(0);
				expect(record1?.usage.total).toBe((record1?.usage.input ?? 0) + (record1?.usage.output ?? 0));

				const run2Id = `run-smoke-${harness}-followup`;
				const artifactDir2 = join(workspaceDir, channelId, "subagent-artifacts", run2Id);
				mkdirSync(artifactDir2, { recursive: true });
				const result2 = await launchExternalRun({
					...testManagers(channelId),
					runId: run2Id,
					channelId,
					label: "e2e smoke follow-up",
					agent: "smoke",
					source: "inline",
					harness,
					command: HARNESS_COMMAND[harness],
					maxWallTimeSec: 90,
					systemPrompt: "You are a smoke-test agent.",
					task: "Without reading any files again, state the exact token you just wrote into smoke-output.txt.",
					workingDirectory: workspaceDir,
					artifactDir: artifactDir2,
					purpose: "work",
					mutates: "write",
					resumeSessionId: record1?.sessionId,
					workspaceDir,
					securityConfig: DEFAULT_SECURITY_CONFIG,
				});
				expect(result2.ok).toBe(true);

				await waitFor(() => manager.get(run2Id)?.status !== "running", 85_000);
				const record2 = manager.get(run2Id);
				expect(record2?.status, record2?.failureReason ?? "no failure reason recorded").toBe("completed");
				expect(record2?.sessionId).toBe(record1?.sessionId);
				expect(readFileSync(join(artifactDir2, "output.md"), "utf-8").trim().length).toBeGreaterThan(0);
				expect(record2?.usageKnown).toBe(true);
				expect(record2?.costKnown).toBe(false);
				expect(record2?.usage.input ?? 0).toBeGreaterThan(0);
				expect(record2?.usage.output ?? 0).toBeGreaterThan(0);
				expect(record2?.usage.total).toBe((record2?.usage.input ?? 0) + (record2?.usage.output ?? 0));
				return;
			}

			const result = await launchExternalRun({
				...testManagers(channelId),
				runId: `run-smoke-${harness}`,
				channelId,
				label: "e2e smoke",
				agent: "smoke",
				source: "inline",
				harness,
				command: HARNESS_COMMAND[harness],
				maxWallTimeSec: 60,
				systemPrompt: "You are a smoke-test agent.",
				task: 'Reply with exactly the word "OK" and nothing else.',
				workingDirectory: workspaceDir,
				artifactDir,
				purpose: "work",
				workspaceDir,
				securityConfig: DEFAULT_SECURITY_CONFIG,
			});
			expect(result.ok).toBe(true);

			const manager = getSubAgentRunManager(channelId);
			await waitFor(() => manager.get(`run-smoke-${harness}`)?.status !== "running", 55_000);

			const record = manager.get(`run-smoke-${harness}`);
			// A failure here is a real, actionable signal (CLI missing, not logged in, or the
			// adapter's protocol assumptions drifted) — not asserted away, on purpose.
			expect(record?.status, record?.failureReason ?? "no failure reason recorded").toBe("completed");
			if (harness === "cursor-cli") {
				// The CLI result event has no token or cost fields. A zero total must not be treated as known usage.
				expect(record?.usageKnown).toBe(false);
				expect(record?.sessionId).toBeTruthy();
			} else {
				expect(record?.usage.total ?? 0, "expected some usage to be reported").toBeGreaterThan(0);
			}
		},
		180_000,
	);
});
