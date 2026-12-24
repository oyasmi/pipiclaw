import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { RecoverableToolError } from "../src/shared/recoverable-error.js";
import { dispatchSubAgentRun } from "../src/subagents/dispatch.js";
import { prepareForkedWorkerPlan, trimToCompletedTurnBoundary } from "../src/subagents/internal/fork.js";
import { SubAgentRunManager } from "../src/subagents/runs.js";
import type {
	ExternalSubAgentConfig,
	ParentForkSnapshot,
	ResolvedInternalSubAgentConfig,
	SubAgentRunContext,
	SubAgentToolOptions,
} from "../src/subagents/types.js";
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

describe("internal sub-agent fork (P2-D2)", () => {
	const tempDir = useTempDirs("pipiclaw-subagent-fork-");

	it("trims trailing in-flight toolCall and partial toolResult messages to the last safe completed turn boundary", () => {
		const messages: AgentMessage[] = [
			{ role: "user", content: [{ type: "text", text: "turn 1" }], timestamp: 1 } as AgentMessage,
			{
				role: "assistant",
				content: [{ type: "text", text: "answer 1" }],
				stopReason: "stop",
				timestamp: 2,
			} as unknown as AgentMessage,
			{ role: "user", content: [{ type: "text", text: "turn 2" }], timestamp: 3 } as AgentMessage,
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "tc_1", name: "read", arguments: {} }],
				stopReason: "toolUse",
				timestamp: 4,
			} as unknown as AgentMessage,
			{
				role: "toolResult",
				toolCallId: "tc_1",
				toolName: "read",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 5,
			} as unknown as AgentMessage,
			// In-flight delegation call without a toolResult yet: must be stripped!
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "tc_2", name: "subagent", arguments: {} },
					{ type: "toolCall", id: "tc_3", name: "bash", arguments: {} },
				],
				stopReason: "toolUse",
				timestamp: 6,
			} as unknown as AgentMessage,
			// Partial result (only tc_3 returned, tc_2 still open): must also be stripped!
			{
				role: "toolResult",
				toolCallId: "tc_3",
				toolName: "bash",
				content: [{ type: "text", text: "partial" }],
				isError: false,
				timestamp: 7,
			} as unknown as AgentMessage,
		];

		const trimmed = trimToCompletedTurnBoundary(messages);
		expect(trimmed).toHaveLength(5);
		expect((trimmed[4] as { role: string; toolCallId?: string }).toolCallId).toBe("tc_1");
		// Isolated clone: mutating trimmed never mutates parent messages.
		(trimmed[0] as { timestamp: number }).timestamp = 999;
		expect((messages[0] as { timestamp: number }).timestamp).toBe(1);

		// First turn with only in-flight toolCall yields empty prefix -> graceful degrade.
		const firstTurnOnly = trimToCompletedTurnBoundary([messages[0], messages[5]]);
		expect(firstTurnOnly).toEqual([]);
	});

	it("uses KV-cache fast path on same-model write-capable work roles with byte-identical prompt/tool declarations and deterministic guards", async () => {
		const parentReadExec = vi.fn(async () => ({
			content: [{ type: "text" as const, text: "parent-read" }],
			details: {},
		}));
		const scopedReadExec = vi.fn(async () => ({
			content: [{ type: "text" as const, text: "scoped-read" }],
			details: {},
		}));
		const scopedWriteExec = vi.fn(async () => ({
			content: [{ type: "text" as const, text: "scoped-write" }],
			details: {},
		}));
		const parentTools = [
			fakeTool("read", parentReadExec),
			fakeTool("write"),
			fakeTool("memory_save"),
			fakeTool("subagent"),
		];
		const scopedRoleTools = [fakeTool("read", scopedReadExec), fakeTool("write", scopedWriteExec)];

		const snapshot: ParentForkSnapshot = {
			systemPrompt: "PARENT_SYSTEM_PROMPT_EXACT_BYTES",
			tools: parentTools,
			messages: [
				{ role: "user", content: [{ type: "text", text: "context" }], timestamp: 1 } as AgentMessage,
				{
					role: "assistant",
					content: [{ type: "text", text: "understood" }],
					stopReason: "stop",
					timestamp: 2,
				} as unknown as AgentMessage,
			],
			model: mockModelA,
			thinkingLevel: "medium",
		};
		const config: ResolvedInternalSubAgentConfig = {
			name: "coder",
			description: "writes code",
			runtime: "internal",
			systemPrompt: "Focus on clean code.",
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

		const plan = prepareForkedWorkerPlan({
			snapshot,
			config,
			runContext,
			scopedRoleTools,
			taskPrompt: "Implement feature X",
		});

		expect(plan.mode).toBe("kv_fast");
		if (plan.mode !== "kv_fast") throw new Error("expected kv_fast");
		expect(plan.systemPrompt).toBe(snapshot.systemPrompt);
		expect(plan.tools.map((t) => t.name)).toEqual(["read", "write", "memory_save", "subagent"]);
		expect(plan.promptText).toContain("Focus on clean code.");
		expect(plan.promptText).toContain("Implement feature X");

		// Allowed tool delegates to sub-agent's scoped implementation, never parent's.
		const readTool = plan.tools.find((t) => t.name === "read")!;
		await readTool.execute("c1", {}, undefined, undefined);
		expect(scopedReadExec).toHaveBeenCalledTimes(1);
		expect(parentReadExec).not.toHaveBeenCalled();

		// Disallowed parent tools throw deterministic RecoverableToolError.
		const memTool = plan.tools.find((t) => t.name === "memory_save")!;
		await expect(memTool.execute("c2", {}, undefined, undefined)).rejects.toBeInstanceOf(RecoverableToolError);
		const subTool = plan.tools.find((t) => t.name === "subagent")!;
		await expect(subTool.execute("c3", {}, undefined, undefined)).rejects.toBeInstanceOf(RecoverableToolError);
	});

	it("falls back to scoped tools when model differs, purpose is verify, or role narrows read-only", () => {
		const snapshot: ParentForkSnapshot = {
			systemPrompt: "PARENT_PROMPT",
			tools: [fakeTool("read"), fakeTool("write"), fakeTool("subagent")],
			messages: [
				{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 } as AgentMessage,
				{
					role: "assistant",
					content: [{ type: "text", text: "ok" }],
					stopReason: "stop",
					timestamp: 2,
				} as unknown as AgentMessage,
			],
			model: mockModelA,
			thinkingLevel: "medium",
		};
		const baseConfig: ResolvedInternalSubAgentConfig = {
			name: "scout",
			description: "reads code",
			runtime: "internal",
			systemPrompt: "Role prompt",
			tools: ["read"],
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
			mutates: "read",
		};
		const runContext: SubAgentRunContext = {
			runId: "run_fork2",
			purpose: "work",
			workingDirectory: "/tmp",
			artifactDir: "/tmp/b",
		};

		// Read-only narrowing against write-capable parent -> scoped fallback.
		const readOnlyPlan = prepareForkedWorkerPlan({
			snapshot,
			config: baseConfig,
			runContext,
			scopedRoleTools: [fakeTool("read")],
			taskPrompt: "Inspect",
		});
		expect(readOnlyPlan.mode).toBe("scoped");

		// Different model -> scoped fallback.
		const diffModelPlan = prepareForkedWorkerPlan({
			snapshot,
			config: { ...baseConfig, model: mockModelB, tools: ["read", "write"], mutates: "write" },
			runContext,
			scopedRoleTools: [fakeTool("read"), fakeTool("write")],
			taskPrompt: "Inspect",
		});
		expect(diffModelPlan.mode).toBe("scoped");

		// purpose=verify -> scoped fallback.
		const verifyPlan = prepareForkedWorkerPlan({
			snapshot,
			config: { ...baseConfig, tools: ["read", "write"], mutates: "write" },
			runContext: { ...runContext, purpose: "verify" },
			scopedRoleTools: [fakeTool("read")],
			taskPrompt: "Verify",
		});
		expect(verifyPlan.mode).toBe("scoped");
	});

	it("rejects fork=true on external roles with RecoverableToolError", async () => {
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
	});
});
