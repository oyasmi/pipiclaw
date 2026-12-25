import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { RecoverableToolError } from "../src/shared/recoverable-error.js";
import { dispatchSubAgentRun } from "../src/subagents/dispatch.js";
import {
	prepareForkedWorkerPlan,
	stripSdkSystemShell,
	trimToCompletedTurnBoundary,
} from "../src/subagents/internal/fork.js";
import { SubAgentRunManager } from "../src/subagents/runs.js";
import type {
	ExternalSubAgentConfig,
	ParentForkSnapshot,
	ResolvedInternalSubAgentConfig,
	SubAgentRunContext,
	SubAgentToolOptions,
} from "../src/subagents/types.js";
import { acquireWorkspaceLease, releaseWorkspaceLease } from "../src/subagents/workspace-lease.js";
import { useTempDirs } from "./helpers/fixtures.js";
import { RecordingExecutor } from "./helpers/recording-executor.js";
import { RecordingFileStore } from "./helpers/recording-file-store.js";

const mockModelA = {
	id: "qwen4-35b-a3b",
	name: "qwen4",
	api: "openai-completions",
	provider: "strata",
	baseUrl: "http://127.0.0.1:8080/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 8192,
} as unknown as Model<Api>;

const mockModelB = {
	...mockModelA,
	id: "claude-sonnet-4",
	provider: "anthropic",
} as unknown as Model<Api>;

function fakeTool(
	name: string,
	impl = vi.fn(async () => ({ content: [{ type: "text" as const, text: `ran:${name}` }], details: {} })),
): AgentTool<any> {
	return {
		name,
		label: name,
		description: `Tool ${name}`,
		parameters: Type.Object({}),
		execute: impl,
	};
}

function userMsg(text: string, timestamp = 1): AgentMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp } as AgentMessage;
}

function assistantMsg(text: string, stopReason = "stop", timestamp = 2): AgentMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		stopReason,
		timestamp,
	} as unknown as AgentMessage;
}

describe("internal sub-agent fork (role-isolated history inheritance)", () => {
	const tempDir = useTempDirs("pipiclaw-subagent-fork-");

	it("strips only the leading SDK system shell and empty tool-delta records while preserving mid-history instructions", () => {
		const messages: AgentMessage[] = [
			{
				role: "system",
				content: "PARENT_SDK_SHELL",
				toolsAdded: [{ name: "subagent" }],
				timestamp: 0,
			} as unknown as AgentMessage,
			userMsg("turn 1", 1),
			assistantMsg("answer 1", "stop", 2),
			{ role: "system", content: "", toolsAdded: [{ name: "web_search" }], timestamp: 3 } as unknown as AgentMessage,
			{ role: "developer", content: "MID_HISTORY_RULE_KEEP", timestamp: 4 } as unknown as AgentMessage,
			userMsg("turn 2", 5),
			assistantMsg("answer 2", "stop", 6),
		];
		const stripped = stripSdkSystemShell(messages);
		expect(stripped.map((m) => (m as { role: string }).role)).toEqual([
			"user",
			"assistant",
			"developer",
			"user",
			"assistant",
		]);
		expect(JSON.stringify(stripped)).not.toContain("PARENT_SDK_SHELL");
		expect(JSON.stringify(stripped)).toContain("MID_HISTORY_RULE_KEEP");
	});

	it("handles intermediate aborted/error turns, unclosed tool calls without forged closure, and trailing in-flight calls", () => {
		const messages: AgentMessage[] = [
			{ role: "system", content: "PARENT_SHELL", timestamp: 0 } as unknown as AgentMessage,
			userMsg("turn 1", 1),
			assistantMsg("answer 1", "stop", 2),
			// Intermediate aborted turn: must be dropped WITHOUT swallowing later completed turns!
			userMsg("turn 2 aborted", 3),
			assistantMsg("partial broken", "aborted", 4),
			// Unclosed toolCall followed immediately by an assistant text reply: must NOT forge closure!
			userMsg("turn 3 broken tool batch", 5),
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "tc_unanswered", name: "bash", arguments: {} }],
				stopReason: "toolUse",
				timestamp: 6,
			} as unknown as AgentMessage,
			assistantMsg("stray after unclosed", "stop", 7),
			// Completed turn with matched toolCall/toolResult after earlier failure: MUST survive!
			userMsg("turn 4 valid", 8),
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "tc_ok", name: "read", arguments: {} }],
				stopReason: "toolUse",
				timestamp: 9,
			} as unknown as AgentMessage,
			{
				role: "toolResult",
				toolCallId: "tc_ok",
				toolName: "read",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 10,
			} as unknown as AgentMessage,
			assistantMsg("answer 4", "stop", 11),
			// Trailing in-flight partial tool batch: must be stripped!
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "tc_2", name: "subagent", arguments: {} },
					{ type: "toolCall", id: "tc_3", name: "bash", arguments: {} },
				],
				stopReason: "toolUse",
				timestamp: 12,
			} as unknown as AgentMessage,
			{
				role: "toolResult",
				toolCallId: "tc_3",
				toolName: "bash",
				content: [{ type: "text", text: "partial" }],
				isError: false,
				timestamp: 13,
			} as unknown as AgentMessage,
		];

		const trimmed = trimToCompletedTurnBoundary(messages);
		const json = JSON.stringify(trimmed);
		expect(json).not.toContain("PARENT_SHELL");
		expect(json).toContain("answer 1");
		expect(json).not.toContain("partial broken");
		expect(json).not.toContain("tc_unanswered");
		expect(json).toContain("tc_ok");
		expect(json).toContain("answer 4");
		expect(json).not.toContain("tc_2");
		expect(json).not.toContain("tc_3");

		// Isolated clone: mutating trimmed never mutates parent messages.
		(trimmed[0] as { timestamp: number }).timestamp = 999;
		expect((messages[1] as { timestamp: number }).timestamp).toBe(1);

		// Empty / only in-flight turn -> empty prefix.
		expect(trimToCompletedTurnBoundary([messages[0], messages[1], messages[12]])).toEqual([]);
	});

	it("preserves role system prompt, scoped tools, and report_parent across work, read-only, verify, and different-model forks", () => {
		const snapshot: ParentForkSnapshot = {
			sessionSystemPrompt: "PARENT_SESSION_SHELL",
			finalSystemPrompt: "PARENT_FINAL_WITH_BOUNDARY",
			tools: [fakeTool("read"), fakeTool("write"), fakeTool("memory_save"), fakeTool("subagent")],
			messages: [
				{ role: "system", content: "PARENT_SESSION_SHELL", timestamp: 0 } as unknown as AgentMessage,
				userMsg("PARENT_FACT_UNIQUE_88", 1),
				assistantMsg("acknowledged", "stop", 2),
			],
			model: mockModelA,
			thinkingLevel: "medium",
		};
		const baseConfig: ResolvedInternalSubAgentConfig = {
			name: "coder",
			description: "writes code",
			runtime: "internal",
			systemPrompt: "ROLE_MARKER_CODER_ONLY",
			tools: ["read", "write"],
			model: mockModelA,
			modelRef: "strata/qwen4-35b-a3b",
			maxTurns: 10,
			maxToolCalls: 20,
			maxWallTimeSec: 60,
			bashTimeoutSec: 30,
			contextMode: "isolated",
			memory: "none",
			paths: [],
			source: "predefined",
			mutates: "write",
		};
		const runContext: SubAgentRunContext = {
			runId: "run_fork1",
			purpose: "work",
			workingDirectory: "/tmp",
			artifactDir: "/tmp/a",
		};

		// Same-model write role still uses role-isolated systemPrompt & scoped tools (including report_parent).
		const workPlan = prepareForkedWorkerPlan({
			snapshot,
			config: baseConfig,
			runContext,
			scopedRoleTools: [fakeTool("read"), fakeTool("write"), fakeTool("report_parent")],
			taskPrompt: "Implement feature X",
		});
		expect(workPlan.mode).toBe("scoped");
		if (workPlan.mode !== "scoped") throw new Error("expected scoped");
		expect(workPlan.systemPrompt).toBe("ROLE_MARKER_CODER_ONLY");
		expect(workPlan.tools.map((t) => t.name)).toEqual(["read", "write", "report_parent"]);
		expect(workPlan.messages[0]?.role).toBe("user");
		expect(JSON.stringify(workPlan.messages)).not.toContain("PARENT_SESSION_SHELL");
		expect(JSON.stringify(workPlan.messages)).toContain("PARENT_FACT_UNIQUE_88");

		// Verify + different model + read-only all keep their exact role prompt & filtered tools.
		const verifyPlan = prepareForkedWorkerPlan({
			snapshot,
			config: { ...baseConfig, name: "verifier", model: mockModelB, systemPrompt: "ROLE_MARKER_VERIFY" },
			runContext: { ...runContext, purpose: "verify" },
			scopedRoleTools: [fakeTool("read"), fakeTool("report_parent")],
			taskPrompt: "Verify changes",
		});
		expect(verifyPlan.mode).toBe("scoped");
		if (verifyPlan.mode !== "scoped") throw new Error("expected scoped");
		expect(verifyPlan.systemPrompt).toBe("ROLE_MARKER_VERIFY");
		expect(verifyPlan.tools.map((t) => t.name)).toEqual(["read", "report_parent"]);

		// No snapshot -> graceful degraded fallback with note.
		const noSnap = prepareForkedWorkerPlan({
			snapshot: undefined,
			config: baseConfig,
			runContext,
			scopedRoleTools: [fakeTool("read")],
			taskPrompt: "Work",
		});
		expect(noSnap.mode).toBe("degraded");
	});

	it("trims oldest complete parent turns to fit the sub-agent model context budget, or degrades if even the latest turn overflows", () => {
		const smallModel = { ...mockModelA, contextWindow: 6_000, maxTokens: 1_000 } as unknown as Model<Api>;
		const makeBigTurn = (label: string, chars: number, ts: number) => [
			userMsg(`${label}:${"x".repeat(chars)}`, ts),
			assistantMsg(`reply:${label}`, "stop", ts + 1),
		];
		const config: ResolvedInternalSubAgentConfig = {
			name: "scout",
			description: "reads",
			runtime: "internal",
			systemPrompt: "SCOUT_ROLE",
			tools: ["read"],
			model: smallModel,
			modelRef: "strata/small",
			maxTurns: 10,
			maxToolCalls: 20,
			maxWallTimeSec: 60,
			bashTimeoutSec: 30,
			contextMode: "isolated",
			memory: "none",
			paths: [],
			source: "predefined",
			mutates: "read",
		};
		const runContext: SubAgentRunContext = {
			runId: "run_budget",
			purpose: "work",
			workingDirectory: "/tmp",
			artifactDir: "/tmp/b",
		};

		// Two ~2000-token turns won't both fit in ~2800-token remaining budget -> keeps newest turn only.
		const snapshot: ParentForkSnapshot = {
			sessionSystemPrompt: "SHELL",
			tools: [fakeTool("read")],
			messages: [...makeBigTurn("OLDER_TURN", 5_500, 1), ...makeBigTurn("RECENT_TURN", 5_500, 3)],
			model: smallModel,
			thinkingLevel: "medium",
		};
		const trimmedPlan = prepareForkedWorkerPlan({
			snapshot,
			config,
			runContext,
			scopedRoleTools: [fakeTool("read")],
			taskPrompt: "Check recent",
		});
		expect(trimmedPlan.mode).toBe("scoped");
		if (trimmedPlan.mode !== "scoped") throw new Error("expected scoped");
		expect(trimmedPlan.trimmedTurns).toBe(1);
		expect(JSON.stringify(trimmedPlan.messages)).not.toContain("OLDER_TURN");
		expect(JSON.stringify(trimmedPlan.messages)).toContain("RECENT_TURN");
		expect(trimmedPlan.promptText).toContain("trimmed 1 earlier parent turn(s)");

		// Single turn larger than the entire remaining budget -> degrades cleanly to empty isolated history.
		const hugeSnapshot: ParentForkSnapshot = {
			...snapshot,
			messages: makeBigTurn("HUGE_TURN", 30_000, 1),
		};
		const degradedPlan = prepareForkedWorkerPlan({
			snapshot: hugeSnapshot,
			config,
			runContext,
			scopedRoleTools: [fakeTool("read")],
			taskPrompt: "Check huge",
		});
		expect(degradedPlan.mode).toBe("degraded");
		expect(degradedPlan.note).toContain("context budget");
	});

	it("rejects fork=true on external write roles before acquiring a lease, creating artifacts, or registering a run", async () => {
		const dir = tempDir();
		const runManager = new SubAgentRunManager({ desk: "test", deskDir: dir }, {});
		const externalConfig: ExternalSubAgentConfig = {
			name: "codex",
			description: "external",
			runtime: "external",
			harness: "codex-cli",
			command: "codex exec",
			mutates: "write",
			systemPrompt: "",
			tools: [],
			maxTurns: 1,
			maxToolCalls: 1,
			maxWallTimeSec: 60,
			bashTimeoutSec: 30,
			contextMode: "isolated",
			memory: "none",
			paths: [],
			source: "predefined",
		};
		const options: SubAgentToolOptions = {
			buildWorkerTools: () => [],
			executor: new RecordingExecutor(),
			fileStore: new RecordingFileStore(),
			workingDirectory: dir,
			getCurrentModel: () => mockModelA,
			getAvailableModels: () => [mockModelA],
			modelRequests: { ensureAuth: async () => undefined, stream: (() => {}) as never },
			workspaceDir: dir,
			deskDir: dir,
			runtimeContext: { workspaceDir: dir, desk: "test", deskDir: dir, channelId: "dingtalk:dm:1" },
			getRunManager: () => runManager,
		};

		await expect(
			dispatchSubAgentRun(
				options,
				mockModelA,
				externalConfig,
				undefined,
				{ task: "do work", fork: true },
				undefined,
			),
		).rejects.toBeInstanceOf(RecoverableToolError);

		// Zero registered runs, zero artifact directories, and the directory is immediately writable.
		expect(runManager.list()).toHaveLength(0);
		const artifactsRoot = join(dir, "subagent-artifacts");
		expect(existsSync(artifactsRoot) ? readdirSync(artifactsRoot) : []).toEqual([]);
		const probeLease = acquireWorkspaceLease({
			runId: "probe-writer",
			channelId: "dingtalk:dm:1",
			workingDirectory: dir,
			mode: "write",
		});
		expect(probeLease.ok).toBe(true);
		releaseWorkspaceLease(probeLease.ok ? probeLease.leaseKey : undefined, "probe-writer");
	});
});
