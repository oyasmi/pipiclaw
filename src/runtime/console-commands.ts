/**
 * Busy-safe immediate slash-command execution and cold-session context-token recovery for Web Console.
 *
 * Extracted from `console-port.ts` so each runtime module stays compact and well below the file-size cap.
 */
import { open, stat } from "node:fs/promises";
import { join } from "node:path";
import type { AgentRunner } from "../agent/types.js";
import type { BootstrapPaths } from "../app/home.js";
import { peekActiveSessionFile } from "../channel/active-session-store.js";
import { CHANNELS_INDEX_FILENAME } from "../channel/channel-index.js";
import {
	type BuiltInCommand,
	parseBuiltInCommand,
	type RuntimeCommandName,
	renderBuiltInHelp,
} from "../commands/catalog.js";
import { runReportCommand } from "../commands/router.js";
import { type DeskCommandPort, formatNoDeskReply } from "../desk/commands.js";
import { DEFAULT_DESK, getDeskDir } from "../desk/paths.js";
import type { DeskConversation } from "../desk/types.js";
import type { JobRuntime } from "../jobs/runtime.js";
import type { McpManagerPort } from "../mcp/types.js";
import { isPlainObject } from "../shared/type-guards.js";
import type { SubAgentRuntime } from "../subagents/run-registry.js";
import type { TaskControl } from "../tasks/control.js";
import type { ConsoleContextReport } from "../webapi/console/port.js";
import type { ConsoleImmediateCommandResult } from "../webapi/console/workbench-types.js";
import { forbidden } from "../webapi/errors.js";
import type { DeskRuntime } from "./desk-runtime.js";
import type { TransportRegistry } from "./transports.js";

const SESSION_TAIL_READ_BYTES = 64 * 1024;

type ImmediateCommandName = "help" | RuntimeCommandName;

function isImmediateConsoleCommand(
	command: BuiltInCommand,
): command is BuiltInCommand & { name: ImmediateCommandName } {
	if (command.name === "steer" || command.name === "followup" || command.name === "stop") {
		return false;
	}
	if (command.name === "desk") {
		const args = command.args.trim().toLowerCase();
		return args === "" || args === "list" || args === "cwd";
	}
	return true;
}

const FALLBACK_TASK_CONTROL: TaskControl = {
	isRunning: () => false,
	created: () => undefined,
	snapshot: async () => [],
	message: async () => ({ kind: "not_found" }),
	pause: async () => ({ kind: "not_found" }),
	resume: async () => ({ kind: "not_found" }),
	adopt: async () => ({ kind: "not_found" }),
	cancel: async () => ({ kind: "not_found" }),
};

export interface ImmediateCommandDeps {
	paths: BootstrapPaths;
	deskRuntime: DeskRuntime;
	channelRunners: Map<string, AgentRunner>;
	getRunner: (channelId: string) => AgentRunner | undefined;
	getConversationContext: (channelId: string, allowedDesks?: readonly string[]) => Promise<ConsoleContextReport>;
	jobs: JobRuntime;
	runs: SubAgentRuntime;
	mcpManager?: McpManagerPort;
	transports: TransportRegistry;
	taskControl?: TaskControl;
	cliVersion: string;
	startedAt: number;
}

export async function executeConsoleImmediateCommand(
	deps: ImmediateCommandDeps,
	channelId: string,
	text: string,
	allowedDesks?: readonly string[],
): Promise<ConsoleImmediateCommandResult> {
	const command = parseBuiltInCommand(text);
	if (!command || !isImmediateConsoleCommand(command)) {
		return { handled: false };
	}

	if (command.name === "help") {
		return { handled: true, command: "help", reply: renderBuiltInHelp(command.args) };
	}

	if (command.name === "context") {
		const live = deps.channelRunners.get(channelId);
		if (live) {
			const reply = await live.renderContextReport(command.args);
			return { handled: true, command: "context", reply };
		}
		const report = await deps.getConversationContext(channelId, allowedDesks);
		return { handled: true, command: "context", reply: report.markdown };
	}

	const labelOf = (targetId: string): string => deps.transports.describeChannel(targetId);
	const deskPort: DeskCommandPort = {
		list: async () => {
			const items = await deps.deskRuntime.listDeskItems(channelId, labelOf);
			return allowedDesks ? items.filter((item) => allowedDesks.includes(item.name)) : items;
		},
		channelIndexPath: join(deps.paths.workspaceDir, CHANNELS_INDEX_FILENAME),
		create: (name, cwd) => deps.deskRuntime.create(name, cwd),
		cwd: () => deps.deskRuntime.cwd(channelId, {}),
	};

	const resolution = deps.deskRuntime.resolve(channelId);
	if (resolution.kind === "bound" && allowedDesks && !allowedDesks.includes(resolution.conversation.desk)) {
		throw forbidden("desk_not_allowed", `This key may not access desk "${resolution.conversation.desk}".`);
	}

	if (command.name === "desk") {
		if (resolution.kind !== "bound") {
			const reply = await runReportCommand(
				{ kind: "no-desk", deskPort, refusal: formatNoDeskReply(resolution) },
				"desk",
				command.args,
			);
			return { handled: true, command: "desk", reply };
		}
	}

	if (resolution.kind === "unavailable") {
		const reply = await runReportCommand(
			{ kind: "no-desk", deskPort, refusal: formatNoDeskReply(resolution) },
			command.name,
			command.args,
		);
		return { handled: true, command: command.name, reply };
	}

	// Unbound fresh Web Console threads inspect their default desk passively without mutating bindings.
	const conversation: DeskConversation =
		resolution.kind === "bound"
			? resolution.conversation
			: (() => {
					const desk = allowedDesks?.[0] ?? DEFAULT_DESK;
					const deskDir = getDeskDir(deps.paths.workspaceDir, desk);
					return {
						desk,
						deskDir,
						cwd: deps.deskRuntime.deskCwd(desk) ?? deskDir,
						channelId,
						conversation: "webapi",
						conversationDir: deskDir,
					};
				})();

	const { desk } = conversation;
	const reply = await runReportCommand(
		{
			kind: "bound",
			conversation,
			deskPort,
			paths: deps.paths,
			describeChannel: (target) => ({
				label: labelOf(target),
				boundHere: deps.deskRuntime.isBoundTo(target, desk),
				reachable: deps.transports.isReachable(target),
			}),
			version: deps.cliVersion,
			startedAt: deps.startedAt,
			peekRunner: () => deps.channelRunners.get(channelId),
			getRunner: () => {
				const runner = deps.getRunner(channelId);
				if (!runner) throw new Error(`Channel ${channelId} lost its desk binding`);
				return runner;
			},
			runManager: deps.runs.get(desk),
			jobManager: deps.jobs.get(desk),
			activeTriggers: deps.deskRuntime.listChannelTriggerNames(desk, channelId),
			taskControl: deps.taskControl ?? FALLBACK_TASK_CONTROL,
			mcpManager: deps.mcpManager,
			senderName: "console",
		},
		command.name,
		command.args,
	);
	return { handled: true, command: command.name, reply };
}

/**
 * Passively estimate `contextTokens` from the tail of the active session JSONL file when no
 * in-memory `AgentRunner` is loaded yet (e.g. right after daemon restart).
 */
export async function readTailContextTokens(conversationDir: string): Promise<number | undefined> {
	const fileName = peekActiveSessionFile(conversationDir);
	const sessionPath = join(conversationDir, fileName);
	let size: number;
	try {
		const info = await stat(sessionPath);
		if (!info.isFile() || info.size === 0) return undefined;
		size = info.size;
	} catch {
		return undefined;
	}

	const start = Math.max(0, size - SESSION_TAIL_READ_BYTES);
	const length = size - start;
	let raw: string;
	try {
		const handle = await open(sessionPath, "r");
		try {
			const buf = Buffer.allocUnsafe(length);
			const { bytesRead } = await handle.read(buf, 0, length, start);
			raw = buf.subarray(0, bytesRead).toString("utf8");
		} finally {
			await handle.close();
		}
	} catch {
		return undefined;
	}

	// If we started mid-file, drop the first partial line before scanning from the end.
	const slice = start > 0 ? raw.slice(Math.max(0, raw.indexOf("\n") + 1)) : raw;
	const lines = slice.split("\n");
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i]?.trim();
		if (!line) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			continue;
		}
		if (!isPlainObject(parsed) || parsed.type !== "message" || !isPlainObject(parsed.message)) continue;
		if (parsed.message.role !== "assistant" || !isPlainObject(parsed.message.usage)) continue;
		const usage = parsed.message.usage;
		if (typeof usage.totalTokens === "number" && Number.isFinite(usage.totalTokens) && usage.totalTokens > 0) {
			return usage.totalTokens;
		}
		const sum =
			(typeof usage.input === "number" ? usage.input : 0) +
			(typeof usage.output === "number" ? usage.output : 0) +
			(typeof usage.cacheRead === "number" ? usage.cacheRead : 0) +
			(typeof usage.cacheWrite === "number" ? usage.cacheWrite : 0);
		if (Number.isFinite(sum) && sum > 0) return sum;
	}
	return undefined;
}
