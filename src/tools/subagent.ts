/**
 * The `subagent` and `subagent_inline` tools: parameter schemas, validation that
 * the model can recover from, and the two tool factories. Resolution of the role or inline spec
 * happens here; dispatch and execution live in `subagents/dispatch.ts`.
 */
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { RecoverableToolError } from "../shared/recoverable-error.js";
import { dispatchSubAgentRun } from "../subagents/dispatch.js";
import {
	formatSubAgentList,
	resolveConfiguredRole,
	resolveInlineAgent,
	validateSubAgentTask,
} from "../subagents/resolve.js";
import type { SubAgentToolFields, SubAgentToolOptions } from "../subagents/types.js";

/** Shared by both invocation surfaces. */
const workingDirectoryField = Type.Optional(
	Type.String({
		description: "Absolute cwd (default parent; not write isolation).",
	}),
);
const worktreeField = Type.Optional(
	Type.Boolean({
		description: "Isolated Git worktree for write/work.",
	}),
);
const purposeField = Type.Optional(
	Type.Union([Type.Literal("work"), Type.Literal("verify")], {
		description: "verify: read-only check + VERDICT; default work.",
	}),
);
const itemField = Type.Optional(
	Type.String({
		description: "Task step: bind work item (e.g. W2).",
	}),
);
const forkField = Type.Optional(
	Type.Boolean({
		description: "Internal: inherit completed parent turns.",
	}),
);

/**
 * Role-based delegation: the common path. No override fields beyond routing
 * ones — tools, model, effort, context, thinkingLevel and mutates all live in the role file, so
 * a call naming an external role cannot pass any of them (there is nowhere for it to put them).
 */
const subagentSchema = Type.Object({
	agent: Type.String({ description: "Configured role name." }),
	task: Type.String({
		description: "Self-contained brief: context, goal, files, constraints, checks.",
	}),
	workingDirectory: workingDirectoryField,
	worktree: worktreeField,
	purpose: purposeField,
	fork: forkField,
	item: itemField,
});

/**
 * Inline delegation: a one-off internal sub-agent for when no configured role fits.
 * Carries every field a role file would otherwise supply.
 */
const subagentInlineSchema = Type.Object({
	task: Type.String({
		description: "Self-contained brief: goal, files, constraints, checks.",
	}),
	systemPrompt: Type.String({ description: "Standing instructions for this sub-agent." }),
	tools: Type.Optional(Type.Array(Type.String(), { description: "Tool whitelist." })),
	model: Type.Optional(Type.String({ description: "Model ref; default parent." })),
	effort: Type.Optional(
		Type.Union([Type.Literal("quick"), Type.Literal("standard"), Type.Literal("deep")], {
			description: "Budget preset; default standard.",
		}),
	),
	context: Type.Optional(
		Type.Union([Type.Literal("none"), Type.Literal("index")], {
			description: "none (default) or index (workspace/memory/journal).",
		}),
	),
	thinkingLevel: Type.Optional(
		Type.Union(
			[
				Type.Literal("off"),
				Type.Literal("minimal"),
				Type.Literal("low"),
				Type.Literal("medium"),
				Type.Literal("high"),
				Type.Literal("xhigh"),
				Type.Literal("max"),
			],
			{
				description: "Reasoning effort.",
			},
		),
	),
	mutates: Type.Optional(
		Type.Union([Type.Literal("read"), Type.Literal("write")], {
			description: "write if any writes possible (incl. bash); sets lease.",
		}),
	),
	workingDirectory: workingDirectoryField,
	worktree: worktreeField,
	purpose: purposeField,
	fork: forkField,
	item: itemField,
});

const subagentChatSchema = Type.Omit(subagentSchema, ["item"]);
const subagentInlineChatSchema = Type.Omit(subagentInlineSchema, ["item"]);

/** The shape consumers read post-wrap, once `withToolDetails` has stamped `kind`. */
export type SubAgentToolDetails = SubAgentToolFields & { kind: "subagent" | "subagent_inline" };

export function createSubAgentTool(
	options: SubAgentToolOptions,
): AgentTool<typeof subagentSchema | typeof subagentChatSchema, SubAgentToolFields> {
	return {
		name: "subagent",
		label: "subagent",
		description:
			"Dispatch a configured role for a clear task. Read agent-delegation.md for worktrees, parallel writes, verify, or images.",
		parameters: options.boundTaskId ? subagentSchema : subagentChatSchema,
		execute: async (_toolCallId, params, signal, onUpdate) => {
			if (signal?.aborted) {
				throw new Error("Sub-agent aborted");
			}
			const availableModels = options.getAvailableModels();
			const discovery = options.getSubAgentDiscovery?.() ?? {
				directory: `${options.workspaceDir}/sub-agents`,
				agents: [],
				warnings: [],
			};
			const currentModel = options.getCurrentModel();
			const taskLengthError = validateSubAgentTask(params.task);
			if (taskLengthError) {
				throw new RecoverableToolError(taskLengthError);
			}
			const invocation = resolveConfiguredRole(
				availableModels,
				currentModel,
				discovery.agents,
				{ agent: params.agent, purpose: params.purpose },
				options.getSubAgentModelReference?.() ?? undefined,
			);
			if (!invocation.config) {
				throw new RecoverableToolError(
					`${invocation.error}\n\nAvailable configured sub-agents:\n${formatSubAgentList(discovery.agents)}`,
				);
			}
			return dispatchSubAgentRun(options, currentModel, invocation.config, undefined, params, signal, onUpdate);
		},
	};
}

export function createSubAgentInlineTool(
	options: SubAgentToolOptions,
): AgentTool<typeof subagentInlineSchema | typeof subagentInlineChatSchema, SubAgentToolFields> {
	return {
		name: "subagent_inline",
		label: "subagent_inline",
		description: "Fallback when no role fits; else use subagent. Read delegation-inline.md first.",
		parameters: options.boundTaskId ? subagentInlineSchema : subagentInlineChatSchema,
		execute: async (_toolCallId, params, signal, onUpdate) => {
			if (signal?.aborted) {
				throw new Error("Sub-agent aborted");
			}
			const availableModels = options.getAvailableModels();
			const currentModel = options.getCurrentModel();
			const taskLengthError = validateSubAgentTask(params.task);
			if (taskLengthError) {
				throw new RecoverableToolError(taskLengthError);
			}
			const invocation = resolveInlineAgent(
				availableModels,
				currentModel,
				{
					systemPrompt: params.systemPrompt,
					tools: params.tools,
					model: params.model,
					effort: params.effort,
					context: params.context,
					thinkingLevel: params.thinkingLevel,
					mutates: params.mutates,
					purpose: params.purpose,
				},
				options.getSubAgentModelReference?.() ?? undefined,
			);
			if (!invocation.config) {
				throw new RecoverableToolError(invocation.error ?? "Unable to resolve inline sub-agent.");
			}
			return dispatchSubAgentRun(
				options,
				currentModel,
				invocation.config,
				invocation.warning,
				params,
				signal,
				onUpdate,
			);
		},
	};
}
