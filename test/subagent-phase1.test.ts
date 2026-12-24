import type { AgentEvent, AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { getBuiltinModel as getModel } from "@earendil-works/pi-ai/providers/all";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "fs";
import { join } from "path";
import { describe, expect, it, vi } from "vitest";
import type { Executor } from "../src/executor.js";
import { createFileStore } from "../src/file-store.js";
import { appendJournalEntries } from "../src/memory/journal.js";
import { applyMemoryOps } from "../src/memory/store.js";
import { localDayKey } from "../src/shared/local-time.js";
import { discoverSubAgents, getSubAgentsDir } from "../src/subagents/discovery.js";
import { resolveInlineAgent } from "../src/subagents/resolve.js";
import { buildSubAgentTask } from "../src/subagents/task-envelope.js";
import type { InternalSubAgentConfig, SubAgentConfig } from "../src/subagents/types.js";
import { readTaskLog, resetTaskLogAppenders } from "../src/tasks/loop-log.js";
import { createSubAgentInlineTool, createSubAgentTool } from "../src/tools/subagent.js";
import { configureSubAgentRuntime, getSubAgentRunManager, testManagers } from "./helpers/background-runtime.js";
import { useTempDirs } from "./helpers/fixtures.js";
import { testModelRequests } from "./helpers/model-requests.js";

const model = getModel("openai", "gpt-4o-mini")!;
const altModel = getModel("openai", "gpt-4o")!;

const fakeExecutor: Executor = {
	async exec() {
		return { stdout: "", stderr: "", code: 0 };
	},
};

const usage = {
	input: 10,
	output: 6,
	cacheRead: 2,
	cacheWrite: 1,
	totalTokens: 19,
	cost: { input: 0.1, output: 0.2, cacheRead: 0.01, cacheWrite: 0.02, total: 0.33 },
};

class FakeWorker {
	public readonly state: { messages: AgentMessage[]; tools: AgentTool<any>[] } = { messages: [], tools: [] };
	private readonly listeners = new Set<(event: AgentEvent) => void>();
	/** Test hook: lets a test simulate a worker that only settles once aborted. */
	public onAbort?: () => void;

	constructor(private readonly onPrompt: (input: string, worker: FakeWorker) => Promise<void> | void) {}

	subscribe(listener: (event: AgentEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	abort(): void {
		this.onAbort?.();
	}

	async prompt(input: string): Promise<void> {
		await this.onPrompt(input, this);
	}

	async waitForIdle(): Promise<void> {}

	emit(event: AgentEvent): void {
		for (const listener of this.listeners) {
			listener(event);
		}
	}
}

function createAssistantMessage(
	text: string,
	options: { stopReason?: AssistantMessage["stopReason"]; errorMessage?: string } = {},
): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage,
		stopReason: options.stopReason ?? "stop",
		errorMessage: options.errorMessage,
		timestamp: Date.now(),
	};
}

const createTempWorkspace = useTempDirs("pipiclaw-subagent-");

/** A predefined agent carrying the stock defaults; override only what a test is about. */
function makeSubAgentConfig(overrides: Partial<InternalSubAgentConfig> = {}): SubAgentConfig {
	return {
		name: "reviewer",
		description: "review code",
		systemPrompt: "Review the supplied task.",
		tools: ["read", "bash"],
		model,
		modelRef: "openai/gpt-4o-mini",
		maxTurns: 24,
		maxToolCalls: 48,
		maxWallTimeSec: 300,
		bashTimeoutSec: 120,
		contextMode: "isolated",
		memory: "none",
		paths: [],
		source: "predefined",
		runtime: "internal",
		...overrides,
	};
}

function makeDiscovery(workspaceDir: string, agents: SubAgentConfig[]) {
	return () => ({ directory: join(workspaceDir, "sub-agents"), warnings: [], agents });
}

describe("sub-agent discovery", () => {
	// Keep this as a loadability and routing check for the shipped examples. Their prompt text,
	// thinking level, and numeric budgets are deployment knobs and must not become test contracts.
	// Discovery is flat: copy the capability entries as a deployer would install them.
	function loadExamples() {
		const workspaceDir = createTempWorkspace();
		const subAgentsDir = getSubAgentsDir(workspaceDir);
		mkdirSync(subAgentsDir, { recursive: true });

		const examplesDir = join(process.cwd(), "examples", "sub-agents");
		const files = readdirSync(examplesDir).filter(
			(name) => name.endsWith(".md") && name.toLowerCase() !== "readme.md",
		);
		expect(files.length).toBeGreaterThan(0);
		for (const name of files) {
			writeFileSync(join(subAgentsDir, name), readFileSync(join(examplesDir, name), "utf-8"), "utf-8");
		}

		const discovery = discoverSubAgents(workspaceDir, [model], { includeBuiltins: false });
		expect(discovery.warnings).toEqual([]);
		expect(discovery.agents).toHaveLength(files.length);
		// An uninstalled entry stays listed, marked unavailable with an install hint, never dropped.
		for (const agent of discovery.agents.filter((candidate) => candidate.runtime === "external")) {
			if (agent.unavailable !== undefined) {
				expect(agent.unavailable).toMatch(/was not found on PATH/);
			}
		}
		return discovery;
	}

	it("loads every shipped capability entry with routing and permission metadata", () => {
		const discovery = loadExamples();

		const bodies = { read: new Set<string>(), write: new Set<string>() };
		const readRoles: string[] = [];
		for (const agent of discovery.agents) {
			expect(agent.systemPrompt).toBeTruthy();
			if (agent.runtime === "external") {
				expect(agent.workload).toBe("heavy");
				expect(["claude-code", "codex-cli", "cursor-cli", "antigravity-cli", "pi-cli"]).toContain(agent.harness);
				// Multi-provider pi-cli templates intentionally inherit pi's own configured default model.
				if (agent.harness !== "pi-cli") expect(agent.externalModelRef).toBeTruthy();
				// Cursor chooses reasoning through its model id.
				if (agent.harness === "cursor-cli") expect(agent.thinkingLevel).toBeUndefined();
				else expect(agent.thinkingLevel).toBeTruthy();
				if (agent.mutates === "read") {
					if (agent.harness === "pi-cli") {
						expect(agent.command).toContain("--tools read,grep,find,ls --no-mcp --no-extensions");
					} else {
						expect(agent.command).toContain("--sandbox read-only");
					}
				} else if (agent.harness === "codex-cli") {
					expect(agent.command).toContain("--dangerously-bypass-approvals-and-sandbox");
				}
			} else {
				expect(agent).toMatchObject({ name: "pi-scout", workload: "light", mutates: "read" });
				// A read declaration alone does not constrain the worker's file or shell tools.
				expect(agent.tools.filter((tool) => ["write", "edit", "bash"].includes(tool))).toEqual([]);
				expect([...agent.tools].sort()).toEqual(["glob", "grep", "read"]);
			}
			if (agent.mutates === "read") {
				readRoles.push(agent.name);
				bodies.read.add(agent.systemPrompt);
			} else {
				expect(agent.mutates).toBe("write");
				bodies.write.add(agent.systemPrompt);
			}
		}
		expect(readRoles.sort()).toEqual(["codex-review", "pi-review", "pi-scout"]);
		for (const body of bodies.read) {
			expect(bodies.write.has(body)).toBe(false);
		}
	});

	it("ignores predefined prompts that exceed the length limit", () => {
		const workspaceDir = createTempWorkspace();
		const subAgentsDir = getSubAgentsDir(workspaceDir);
		mkdirSync(subAgentsDir, { recursive: true });

		writeFileSync(
			join(subAgentsDir, "reviewer.md"),
			`---
name: reviewer
description: review code
---

${"x".repeat(16001)}`,
			"utf-8",
		);

		const discovery = discoverSubAgents(workspaceDir, [model], { includeBuiltins: false });
		expect(discovery.agents.filter((agent) => agent.source === "predefined")).toHaveLength(0);
		expect(discovery.warnings[0]).toContain("exceeds 16000 characters");
		expect(resolveInlineAgent([model], model, { systemPrompt: "x".repeat(16001) }).error).toContain(
			"Inline sub-agent systemPrompt exceeds 16000 characters",
		);
	});

	it("ships read-only built-in scout and web-scout roles that respect webEnabled, override, and enabled: false", () => {
		const workspaceDir = createTempWorkspace();
		const subAgentsDir = getSubAgentsDir(workspaceDir);

		// Default: both built-in read-only shell-free roles are available even in an empty workspace.
		const defaults = discoverSubAgents(workspaceDir, [model]);
		expect(defaults.warnings).toEqual([]);
		expect(defaults.agents.map((a) => a.name)).toEqual(["scout", "web-scout"]);
		for (const role of defaults.agents) {
			expect(role.builtin).toBe(true);
			expect(role.runtime).toBe("internal");
			expect(role.mutates).toBe("read");
			expect(role.tools).not.toContain("bash");
			expect(role.tools).not.toContain("write");
			expect(role.tools).not.toContain("edit");
		}
		expect(defaults.agents.find((a) => a.name === "web-scout")?.tools).toEqual(
			expect.arrayContaining(["web_search", "web_fetch"]),
		);

		// webEnabled: false hides web-scout while keeping scout.
		const noWeb = discoverSubAgents(workspaceDir, [model], { webEnabled: false });
		expect(noWeb.agents.map((a) => a.name)).toEqual(["scout"]);

		// Workspace file with the same name overrides built-in; `enabled: false` disables built-in silently.
		mkdirSync(subAgentsDir, { recursive: true });
		writeFileSync(
			join(subAgentsDir, "scout.md"),
			`---
name: scout
description: custom workspace scout
tools: read,grep
---

Custom scout body.
`,
			"utf-8",
		);
		writeFileSync(
			join(subAgentsDir, "web-scout.md"),
			`---
name: web-scout
enabled: false
---
`,
			"utf-8",
		);

		const overridden = discoverSubAgents(workspaceDir, [model]);
		expect(overridden.warnings).toEqual([]);
		expect(overridden.agents.map((a) => a.name)).toEqual(["scout"]);
		expect(overridden.agents[0]?.builtin).toBeUndefined();
		expect(overridden.agents[0]?.description).toBe("custom workspace scout");
	});

	it("maps each context choice onto the frontmatter contextMode/memory pair (inline)", () => {
		const cases = [
			{ context: "none", contextMode: "isolated", memory: "none" },
			{ context: "index", contextMode: "contextual", memory: "index" },
		] as const;
		for (const { context, contextMode, memory } of cases) {
			const resolved = resolveInlineAgent([model], model, { systemPrompt: "Work", context });
			expect(resolved.config).toMatchObject({ contextMode, memory });
		}

		expect(resolveInlineAgent([model], model, { systemPrompt: "Work", context: "everything" }).error).toContain(
			'Unknown context "everything"',
		);
	});

	it("inline: resolves the model in priority order: invocation > settings default > parent", () => {
		const availableModels = [model, altModel];

		// No invocation model, no settings default: falls back to the parent's model.
		const parentFallback = resolveInlineAgent(availableModels, model, { systemPrompt: "Do the work" });
		expect(parentFallback.config?.model).toBe(model);

		// settings.subagentModel wins over the parent when nothing more specific is set.
		const settingsDefault = resolveInlineAgent(
			availableModels,
			model,
			{ systemPrompt: "Do the work" },
			"openai/gpt-4o",
		);
		expect(settingsDefault.config?.model).toBe(altModel);

		// The invocation's own `model` param wins over everything else.
		const invocationWins = resolveInlineAgent(
			availableModels,
			model,
			{ systemPrompt: "Do the work", model: "openai/gpt-4o" },
			"openai/gpt-4o",
		);
		expect(invocationWins.config?.model).toBe(altModel);

		// A settings default that doesn't resolve is a clear error, not a silent fallback.
		const badDefault = resolveInlineAgent(
			availableModels,
			model,
			{ systemPrompt: "Do the work" },
			"openai/does-not-exist",
		);
		expect(badDefault.error).toContain("was not found among available models");
	});

	// Spec 066 D6: cursor-cli print mode and --worktree are configuration mistakes, not load failures.
	// A path that merely contains the same letters must not count as the flag.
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
	] as const)(
		"cursor-cli $file warns on misconfiguration and still loads",
		({ file, command, mutates, force, worktree }) => {
			const workspaceDir = createTempWorkspace();
			const subAgentsDir = getSubAgentsDir(workspaceDir);
			mkdirSync(subAgentsDir, { recursive: true });
			const name = file.replace(/\.md$/, "");
			writeFileSync(
				join(subAgentsDir, file),
				`---
name: ${name}
description: cursor role
runtime: external
harness: cursor-cli
command: ${command}
mutates: ${mutates}
---

Body.
`,
				"utf-8",
			);

			const discovery = discoverSubAgents(workspaceDir, []);
			expect(discovery.agents.find((agent) => agent.name === name)).toMatchObject({
				harness: "cursor-cli",
				mutates,
				command,
			});
			const own = discovery.warnings.filter((warning) => warning.includes(file));
			if (force === "print") expect(own.join("\n")).toContain("print mode does not write");
			if (force === "modify") expect(own.join("\n")).toContain("can modify files");
			if (force === "none") {
				expect(own.join("\n")).not.toContain("print mode does not write");
				expect(own.join("\n")).not.toContain("can modify files");
			}
			if (worktree) expect(own.join("\n")).toContain("worktrees");
			else expect(own.join("\n")).not.toContain("worktrees");
		},
	);

	// Spec 068 D7: antigravity-cli command warnings cover print/interactive/pinned-session flags,
	// effective --mode precedence, write+plan, write without explicit permission source, read+write permission,
	// and read+plan/sandbox boundary reminders without blocking role loading.
	it("antigravity-cli warns on D7 command misconfigurations and still loads", () => {
		const workspaceDir = createTempWorkspace();
		const subAgentsDir = getSubAgentsDir(workspaceDir);
		mkdirSync(subAgentsDir, { recursive: true });

		const cases = [
			{
				file: "agy-flags.md",
				command: "agy --print=task -i --conversation=conv-1 --dangerously-skip-permissions",
				mutates: "write",
				mustInclude: [
					"-p, --print, and --prompt",
					"-i and --prompt-interactive",
					"-c, --continue, and --conversation",
				],
				mustExclude: ["no explicit permission source"],
			},
			{
				file: "agy-write-plan.md",
				command: "agy --mode accept-edits --mode=plan",
				mutates: "write",
				mustInclude: ["--mode plan adds planning instructions", "no explicit permission source"],
				mustExclude: [],
			},
			{
				file: "agy-write-explicit.md",
				command: "agy --mode plan --mode accept-edits",
				mutates: "write",
				mustInclude: [],
				mustExclude: ["--mode plan adds planning instructions", "no explicit permission source"],
			},
			{
				file: "agy-write-agent.md",
				command: "agy --agent=coder /tmp/not--print",
				mutates: "write",
				mustInclude: [],
				mustExclude: ["no explicit permission source", "-p, --print, and --prompt"],
			},
			{
				file: "agy-read-writable.md",
				command: "agy --mode=accept-edits --sandbox",
				mutates: "read",
				mustInclude: ["can modify files and the workspace write lock will not stop it"],
				mustExclude: ["do not guarantee read-only execution"],
			},
			{
				file: "agy-read-boundary.md",
				command: "agy --mode plan --sandbox",
				mutates: "read",
				mustInclude: ["do not guarantee read-only execution"],
				mustExclude: ["can modify files and the workspace write lock will not stop it"],
			},
		] as const;

		for (const item of cases) {
			const name = item.file.replace(/\.md$/, "");
			writeFileSync(
				join(subAgentsDir, item.file),
				`---\nname: ${name}\ndescription: agy role\nruntime: external\nharness: antigravity-cli\ncommand: ${item.command}\nmutates: ${item.mutates}\n---\n\nBody.\n`,
				"utf-8",
			);
		}

		const discovery = discoverSubAgents(workspaceDir, []);
		for (const item of cases) {
			const name = item.file.replace(/\.md$/, "");
			expect(discovery.agents.find((agent) => agent.name === name)).toMatchObject({
				harness: "antigravity-cli",
				mutates: item.mutates,
				command: item.command,
			});
			const own = discovery.warnings.filter((warning) => warning.includes(item.file)).join("\n");
			for (const needle of item.mustInclude) expect(own).toContain(needle);
			for (const needle of item.mustExclude) expect(own).not.toContain(needle);
		}
	});
});

describe("sub-agent runtime context", () => {
	it("points a delegation at the desk directory, never at a path built from the channel id", () => {
		// Both lines are consumed by a host process we do not control: the external agent reads
		// the prompt and opens these paths itself. A raw id here sends it to a directory that
		// has never existed.
		const channelId = "dingtalk:group:cidYDhGqxhJOzS7VDv/eDInUw==";
		const deskDir = "/workspace/root/desk-news";
		const task = buildSubAgentTask(
			"Check the work.",
			{ name: "verifier" },
			{ workspaceDir: "/workspace/root", desk: "news", deskDir, channelId },
			[],
			{
				runId: "run_abc123",
				purpose: "verify",
				taskId: "t-1",
				workingDirectory: "/checkout",
				artifactDir: "/checkout/.artifacts/run_abc123",
			},
		);

		// Spec 058, D16: the task lives in the desk; no path is ever derived from the channel id.
		expect(task).toContain(`Desk directory: ${deskDir}`);
		expect(task).toContain(`${deskDir}/tasks/t-1.md`);
		expect(task).not.toContain(`${channelId}/tasks`);
	});

	it("scopes a verify bound to a Work Item to that item, not the whole DoD", () => {
		// Holding a W2 check to every DoD item fails it for the items still in progress.
		const envelope = (item?: string) =>
			buildSubAgentTask(
				"Check it.",
				{ name: "checker" },
				{ workspaceDir: "/ws", desk: "news", deskDir: "/ws/dingtalk:dm:1", channelId: "dingtalk:dm:1" },
				[],
				{
					runId: "run_v",
					purpose: "verify",
					taskId: "t-1",
					item,
					workingDirectory: "/checkout",
					artifactDir: "/checkout/.artifacts/run_v",
				},
			);
		expect(envelope("W2")).toContain("Work Item W2 in /ws/dingtalk:dm:1/tasks/t-1.md");
		expect(envelope("W2")).not.toContain("every DoD item");
		expect(envelope()).toContain("verify every DoD item");
	});
});

describe("sub-agent tool", () => {
	it("records a verifier's declared verdict on the run and on the task's log, with no attestation", async () => {
		const workspaceDir = createTempWorkspace();
		const deskDir = join(workspaceDir, "dingtalk:dm:123");
		mkdirSync(join(deskDir, "tasks"), { recursive: true });
		writeFileSync(
			join(deskDir, "tasks", "ship.md"),
			"---\nstate: open\n---\n# Ship\n\n## DoD\n- [ ] checks pass\n\n## Work Items\n- [ ] W1 check it\n",
		);
		let delegatedTask = "";
		const managers = testManagers("dingtalk:dm:123", deskDir);
		const tool = createSubAgentInlineTool({
			...managers,
			boundTaskId: "ship",
			executor: fakeExecutor,
			fileStore: createFileStore(),
			getCurrentModel: () => model,
			getAvailableModels: () => [model],
			modelRequests: testModelRequests(),
			workspaceDir,
			deskDir,
			runtimeContext: { workspaceDir, desk: "news", deskDir, channelId: "dingtalk:dm:123" },
			createWorker: () =>
				new FakeWorker((input, worker) => {
					delegatedTask = input;
					const message = createAssistantMessage("All DoD checks passed.\nVERDICT: PASS");
					worker.state.messages = [message];
					worker.emit({ type: "message_end", message });
				}),
		});

		const result = await tool.execute("verify-call-1", {
			// The attested subject must be this fixture, not the developer checkout changing beside it.
			workingDirectory: workspaceDir,
			systemPrompt: "Verify evidence independently.",
			tools: ["read", "bash"],
			task: "Run the acceptance plan.",
			purpose: "verify",
			item: "W1",
		});
		// spec 041: the run's own id, minted by the manager — never the dispatching tool call's id.
		expect(result.details.runId).toMatch(/^run_[a-z0-9]{6}$/);
		expect(result.details).toMatchObject({
			purpose: "verify",
			taskId: "ship",
			dispatched: true,
		});
		await vi.waitFor(() => expect(managers.runManager.get(result.details.runId!)?.taskAccounted).toBe(true));
		expect(managers.runManager.get(result.details.runId!)?.verificationVerdict).toBe("pass");

		expect(delegatedTask).toContain(join(deskDir, "tasks", "ship.md"));
		expect(delegatedTask).toContain("VERDICT: PASS or VERDICT: FAIL");
		// Spec 052, D4/D6: the checker's verdict lands on the task's board source, bound to the item.
		const records = await readTaskLog(deskDir, "ship", { kinds: ["dispatch", "settle"] });
		expect(records.map((record) => record.kind)).toEqual(["dispatch", "settle"]);
		expect(records[0]).toMatchObject({ ref: result.details.runId, item: "W1", purpose: "verify" });
		expect(records[1]).toMatchObject({ ref: result.details.runId, item: "W1", status: "completed", verdict: "pass" });
		expect(existsSync(join(deskDir, ".verifications"))).toBe(false);
		await resetTaskLogAppenders();
	});

	it("binds a delegation made inside a task session to that task, and rejects an unknown item or an item outside a task", async () => {
		const workspaceDir = createTempWorkspace();
		const deskDir = join(workspaceDir, "dingtalk:dm:123");
		mkdirSync(join(deskDir, "tasks"), { recursive: true });
		writeFileSync(
			join(deskDir, "tasks", "lead.md"),
			"---\nstate: open\n---\n# Lead\n\n## DoD\n- [ ] ok\n\n## Work Items\n- [ ] W1 build\n",
		);
		const tool = createSubAgentInlineTool({
			...testManagers("dingtalk:dm:123"),
			executor: fakeExecutor,
			fileStore: createFileStore(),
			getCurrentModel: () => model,
			getAvailableModels: () => [model],
			modelRequests: testModelRequests(),
			workspaceDir,
			deskDir,
			runtimeContext: { workspaceDir, desk: "news", deskDir, channelId: "dingtalk:dm:123" },
			boundTaskId: "lead",
			createWorker: () =>
				new FakeWorker((_input, worker) => {
					const message = createAssistantMessage("built");
					worker.state.messages = [message];
					worker.emit({ type: "message_end", message });
				}),
		});
		const base = { workingDirectory: workspaceDir, systemPrompt: "Build.", task: "Build it." };

		// The session's own task is bound automatically; the model has no parameter to say otherwise.
		const bound = await tool.execute("c1", { ...base, item: "W1" });
		expect(bound.details).toMatchObject({ taskId: "lead" });
		await expect(tool.execute("c3", { ...base, item: "W9" })).rejects.toThrow(/no Work Item "W9".*W1/);
		await resetTaskLogAppenders();
	});

	it("preserves partial output and injects minimal runtime context", async () => {
		const workspaceDir = createTempWorkspace();
		const deskDir = join(workspaceDir, "dingtalk:dm:123");
		mkdirSync(deskDir, { recursive: true });
		let delegatedTask = "";
		const workerFailure = "simulated worker failure";

		const tool = createSubAgentTool({
			...testManagers("dingtalk:dm:123"),
			executor: fakeExecutor,
			fileStore: createFileStore(),
			getCurrentModel: () => model,
			getAvailableModels: () => [model],
			modelRequests: testModelRequests(),
			workspaceDir,
			deskDir,
			getSubAgentDiscovery: makeDiscovery(workspaceDir, [makeSubAgentConfig()]),
			runtimeContext: {
				workspaceDir: "/workspace/root",
				desk: "news",
				deskDir: "/workspace/root/desk-news",
				channelId: "dingtalk:dm:123",
			},
			createWorker: () =>
				new FakeWorker(async (input, worker) => {
					delegatedTask = input;
					const assistantMessage = createAssistantMessage("Found two correctness issues.", {
						stopReason: "error",
						errorMessage: workerFailure,
					});
					worker.state.messages = [assistantMessage];
					worker.emit({ type: "message_end", message: assistantMessage });
				}),
		});

		const result = await tool.execute("call-1", {
			agent: "reviewer",
			task: "Inspect the current workspace and summarize the main risks.",
		});

		expect(result.content[0]?.type).toBe("text");
		expect(result.content[0] && "text" in result.content[0] ? result.content[0].text : "").toContain(
			`[Sub-agent reviewer stopped: ${workerFailure}]`,
		);
		expect(result.details.failed).toBe(true);
		expect(result.details.failureReason).toBe(workerFailure);
		expect(result.details.usage.total).toBe(19);
		expect(delegatedTask).toContain("Workspace root: /workspace/root");
		expect(delegatedTask).toContain("Channel id: dingtalk:dm:123");
		// Without `worktree: true`, the sub-agent shares the parent's checkout and the runtime
		// context does not advertise a filesystem isolation mode.
		expect(delegatedTask).not.toContain("Filesystem isolation");
		expect(delegatedTask).toContain("Inspect the current workspace and summarize the main risks.");
	});

	it("injects the workspace background, desk memory index, and journal for contextual sub-agents (spec 050, D12)", async () => {
		const workspaceDir = createTempWorkspace();
		const deskDir = join(workspaceDir, "dingtalk:dm:123");
		mkdirSync(deskDir, { recursive: true });
		writeFileSync(
			join(workspaceDir, "MEMORY.md"),
			"# Workspace\n\n## Team\n\nThe fallback branch in src/core.ts must stay explicit.\n",
			"utf-8",
		);
		await applyMemoryOps(deskDir, [
			{
				op: "add",
				name: "core-fallback-explicit",
				type: "project",
				description: "Keep the fallback branch in src/core.ts explicit.",
				source: "agent",
			},
		]);
		await appendJournalEntries(deskDir, localDayKey(), [
			"09:00 earlier review found missing regression coverage around src/core.ts fallback behavior",
		]);

		let delegatedTask = "";
		const tool = createSubAgentTool({
			...testManagers("dingtalk:dm:123"),
			executor: fakeExecutor,
			fileStore: createFileStore(),
			getCurrentModel: () => model,
			getAvailableModels: () => [model],
			modelRequests: testModelRequests(),
			workspaceDir,
			deskDir,
			getSubAgentDiscovery: makeDiscovery(workspaceDir, [
				makeSubAgentConfig({
					contextMode: "contextual",
					memory: "index",
					paths: ["src/core.ts", "test/core.test.ts"],
				}),
			]),
			runtimeContext: {
				workspaceDir: "/workspace/root",
				desk: "news",
				deskDir: "/workspace/root/desk-news",
				channelId: "dingtalk:dm:123",
			},
			createWorker: () =>
				new FakeWorker(async (input, worker) => {
					delegatedTask = input;
					const assistantMessage = createAssistantMessage("Looks good.");
					worker.state.messages = [assistantMessage];
					worker.emit({ type: "message_end", message: assistantMessage });
				}),
		});

		await tool.execute("call-2", {
			agent: "reviewer",
			task: "Review src/core.ts for regressions and missing tests.",
		});

		expect(delegatedTask).toContain("Preferred focus paths:");
		expect(delegatedTask).toContain("- src/core.ts");
		expect(delegatedTask).toContain("<memory_bootstrap>");
		expect(delegatedTask).toContain("The fallback branch in src/core.ts must stay explicit.");
		expect(delegatedTask).toContain("Keep the fallback branch in src/core.ts explicit.");
		expect(delegatedTask).toContain("earlier review found missing regression coverage");
	});

	it("uses settings.subagentModel when neither the invocation nor a predefined agent names a model (D5)", async () => {
		const workspaceDir = createTempWorkspace();
		const deskDir = join(workspaceDir, "dingtalk:dm:123");
		mkdirSync(deskDir, { recursive: true });
		let usedModel: Model<Api> | undefined;
		const tool = createSubAgentInlineTool({
			...testManagers("dingtalk:dm:123"),
			executor: fakeExecutor,
			fileStore: createFileStore(),
			getCurrentModel: () => model,
			getAvailableModels: () => [model, altModel],
			modelRequests: testModelRequests(),
			workspaceDir,
			deskDir,
			runtimeContext: { workspaceDir, desk: "news", deskDir, channelId: "dingtalk:dm:123" },
			getSubAgentModelReference: () => "openai/gpt-4o",
			createWorker: (config) => {
				usedModel = config.subAgent.model;
				return new FakeWorker((_input, worker) => {
					const message = createAssistantMessage("Done.");
					worker.state.messages = [message];
					worker.emit({ type: "message_end", message });
				});
			},
		});

		await tool.execute("call-3", {
			systemPrompt: "Explore the codebase.",
			task: "Find the entrypoint.",
		});

		expect(usedModel).toBe(altModel);
	});
});

describe("sub-agent artifact contract (D4)", () => {
	function makeTool(
		workspaceDir: string,
		deskDir: string,
		respond: (input: string, worker: FakeWorker) => Promise<void> | void,
	) {
		return createSubAgentInlineTool({
			...testManagers("dingtalk:dm:123"),
			executor: fakeExecutor,
			fileStore: createFileStore(),
			getCurrentModel: () => model,
			getAvailableModels: () => [model],
			modelRequests: testModelRequests(),
			workspaceDir,
			deskDir,
			runtimeContext: { workspaceDir, desk: "news", deskDir, channelId: "dingtalk:dm:123" },
			createWorker: () => new FakeWorker(respond),
		});
	}

	it("creates the artifact directory and tells the sub-agent where it is", async () => {
		const workspaceDir = createTempWorkspace();
		const deskDir = join(workspaceDir, "dingtalk:dm:123");
		mkdirSync(deskDir, { recursive: true });
		let delegatedTask = "";
		const tool = makeTool(workspaceDir, deskDir, (input, worker) => {
			delegatedTask = input;
			const message = createAssistantMessage("Done.");
			worker.state.messages = [message];
			worker.emit({ type: "message_end", message });
		});

		const result = await tool.execute("artifact-call-1", {
			systemPrompt: "Explore the codebase.",
			task: "Find the entrypoint.",
		});

		expect(result.details.artifactDir).toContain(join("subagent-artifacts", result.details.runId));
		expect(existsSync(result.details.artifactDir)).toBe(true);
		expect(delegatedTask).toContain(`Artifact directory: ${result.details.artifactDir}`);
		expect(readFileSync(join(result.details.artifactDir, "output.md"), "utf-8")).toBe("Done.");
		expect(result.details.resultTruncated).toBe(false);
	});

	// Spec 046, D2.2: `returns: "artifact"` and the ARTIFACT: marker protocol are gone — a caller
	// that needs a specific output file states the path in the task text instead. `output.md`
	// (spec 032 D4) still unconditionally captures the full output, covered above and below.

	it("truncates an over-budget reply but keeps the full text on disk", async () => {
		const workspaceDir = createTempWorkspace();
		const deskDir = join(workspaceDir, "dingtalk:dm:123");
		mkdirSync(deskDir, { recursive: true });
		const longText = Array.from({ length: 2000 }, (_, i) => `word${i}`).join(" ");
		const tool = makeTool(workspaceDir, deskDir, (_input, worker) => {
			const message = createAssistantMessage(longText);
			worker.state.messages = [message];
			worker.emit({ type: "message_end", message });
		});

		const result = await tool.execute("artifact-call-4", {
			systemPrompt: "Explore the codebase.",
			task: "Summarize the whole repo.",
		});

		expect(result.details.resultTruncated).toBe(true);
		const text = result.content[0] && "text" in result.content[0] ? result.content[0].text : "";
		expect(text.length).toBeLessThan(longText.length);
		expect(text).toContain(join(result.details.artifactDir, "output.md"));
		expect(readFileSync(join(result.details.artifactDir, "output.md"), "utf-8")).toBe(longText);
	});
});

describe("sub-agent convergence turn (D6)", () => {
	// Budgets are no longer settable per invocation, so the tight budget these tests need
	// comes from frontmatter. The value is intentionally tiny to force the resource-limit path;
	// it is not a production default or a shipped-role snapshot.
	const tightBudgetExplorer = makeSubAgentConfig({
		name: "explorer",
		description: "explore the repo",
		systemPrompt: "Explore the codebase.",
		maxToolCalls: 2,
	});

	it("gives a tool-budget abort one tool-free turn to report its conclusions", async () => {
		const workspaceDir = createTempWorkspace();
		const deskDir = join(workspaceDir, "dingtalk:dm:123");
		mkdirSync(deskDir, { recursive: true });
		let callCount = 0;
		const seenInputs: string[] = [];
		const tool = createSubAgentTool({
			...testManagers("dingtalk:dm:123"),
			executor: fakeExecutor,
			fileStore: createFileStore(),
			getCurrentModel: () => model,
			getAvailableModels: () => [model],
			modelRequests: testModelRequests(),
			workspaceDir,
			deskDir,
			getSubAgentDiscovery: makeDiscovery(workspaceDir, [tightBudgetExplorer]),
			runtimeContext: { workspaceDir, desk: "news", deskDir, channelId: "dingtalk:dm:123" },
			createWorker: () =>
				new FakeWorker((input, worker) => {
					callCount++;
					seenInputs.push(input);
					if (callCount === 1) {
						for (let i = 0; i < 3; i++) {
							worker.emit({ type: "tool_execution_start", toolCallId: `t${i}`, toolName: "read", args: {} });
						}
						const message = createAssistantMessage("");
						worker.state.messages = [message];
						worker.emit({ type: "message_end", message });
						return;
					}
					const message = createAssistantMessage(
						"Confirmed: found the entrypoint. Unfinished: did not check error paths. Next: read src/index.ts.",
					);
					worker.state.messages = [...worker.state.messages, message];
					worker.emit({ type: "message_end", message });
				}),
		});

		const result = await tool.execute("converge-call-1", {
			agent: "explorer",
			task: "Map the whole repo.",
		});

		expect(callCount).toBe(2);
		expect(seenInputs[1]).toContain("Do not call any more tools.");
		expect(result.details.failed).toBe(true);
		expect(result.details.failureReason).toContain("Tool call budget exceeded");
		const text = result.content[0] && "text" in result.content[0] ? result.content[0].text : "";
		expect(text).toContain("Confirmed: found the entrypoint.");
	});

	it("reverts to the pre-convergence state when the convergence turn itself times out", async () => {
		const workspaceDir = createTempWorkspace();
		const deskDir = join(workspaceDir, "dingtalk:dm:123");
		mkdirSync(deskDir, { recursive: true });
		let callCount = 0;
		const tool = createSubAgentTool({
			...testManagers("dingtalk:dm:123"),
			executor: fakeExecutor,
			fileStore: createFileStore(),
			getCurrentModel: () => model,
			getAvailableModels: () => [model],
			modelRequests: testModelRequests(),
			workspaceDir,
			deskDir,
			getSubAgentDiscovery: makeDiscovery(workspaceDir, [tightBudgetExplorer]),
			runtimeContext: { workspaceDir, desk: "news", deskDir, channelId: "dingtalk:dm:123" },
			// Real, tiny wall clock: exercises the actual setTimeout/clearTimeout path without
			// the flakiness of mixing fake timers with the real fs I/O prepareRunContext does.
			convergenceWallClockMs: 20,
			createWorker: () =>
				new FakeWorker((_input, worker) => {
					callCount++;
					if (callCount === 1) {
						for (let i = 0; i < 3; i++) {
							worker.emit({ type: "tool_execution_start", toolCallId: `t${i}`, toolName: "read", args: {} });
						}
						const message = createAssistantMessage("Partial progress note.");
						worker.state.messages = [message];
						worker.emit({ type: "message_end", message });
						return;
					}
					// Simulate a convergence turn that only settles once aborted (i.e. it hangs).
					return new Promise<void>((resolvePrompt) => {
						worker.onAbort = () => resolvePrompt();
					});
				}),
		});

		const result = await tool.execute("converge-call-2", {
			agent: "explorer",
			task: "Map the whole repo.",
		});

		expect(callCount).toBe(2);
		const text = result.content[0] && "text" in result.content[0] ? result.content[0].text : "";
		expect(text).toContain("Partial progress note.");
		expect(result.details.failed).toBe(true);
		expect(result.details.failureReason).toContain("Tool call budget exceeded");
	});

	// Regression: the tool used to ignore the turn's AbortSignal for the whole grace window, so /stop
	// waited for its force-end fallback and a result arriving inside the window was settled
	// `announce: false` into a turn that no longer existed — nobody ever saw it. Now /stop detaches
	// the call at once and the run still finishes and wakes the channel with its result.
	it("detaches on /stop mid-run, keeps running (including the convergence turn) and wakes with the result — spec 040 D2", async () => {
		const workspaceDir = createTempWorkspace();
		const deskDir = join(workspaceDir, "dingtalk:dm:123");
		mkdirSync(deskDir, { recursive: true });
		let callCount = 0;
		const controller = new AbortController();
		const wakes: string[] = [];
		configureSubAgentRuntime({
			dispatch: (event) => {
				wakes.push(event.text);
				return true;
			},
		});
		const tool = createSubAgentTool({
			...testManagers("dingtalk:dm:123"),
			executor: fakeExecutor,
			fileStore: createFileStore(),
			getCurrentModel: () => model,
			getAvailableModels: () => [model],
			modelRequests: testModelRequests(),
			workspaceDir,
			deskDir,
			getSubAgentDiscovery: makeDiscovery(workspaceDir, [tightBudgetExplorer]),
			runtimeContext: { workspaceDir, desk: "news", deskDir, channelId: "dingtalk:dm:123" },
			createWorker: () =>
				new FakeWorker((_input, worker) => {
					callCount++;
					if (callCount === 1) {
						for (let i = 0; i < 3; i++) {
							worker.emit({ type: "tool_execution_start", toolCallId: `t${i}`, toolName: "read", args: {} });
						}
						// /stop fires mid-run, in the same tick the tool-call budget trips. Under D2
						// this no longer reaches the delegation — only `subagent_manage op=cancel` can.
						controller.abort();
						const message = createAssistantMessage("");
						worker.state.messages = [message];
						worker.emit({ type: "message_end", message });
						return;
					}
					const message = createAssistantMessage("Confirmed: found the entrypoint despite /stop.");
					worker.state.messages = [...worker.state.messages, message];
					worker.emit({ type: "message_end", message });
				}),
		});

		const result = await tool.execute(
			"converge-call-3",
			{
				agent: "explorer",
				task: "Map the whole repo.",
			},
			controller.signal,
		);

		// The call returned the placeholder instead of holding /stop for the grace window.
		expect(result.details.dispatched).toBe(true);
		const runId = result.details.runId;
		await vi.waitFor(() => expect(wakes).toHaveLength(1));
		// The budget abort still ran its D6 convergence turn — /stop does not reach the run itself.
		expect(callCount).toBe(2);
		const record = getSubAgentRunManager("dingtalk:dm:123").get(runId);
		expect(record?.status).toBe("failed");
		expect(record?.failureReason).toContain("Tool call budget exceeded");
		expect(wakes[0]).toContain("Confirmed: found the entrypoint despite /stop.");
	});

	it("rejects immediately without launching when the signal is already aborted before the call starts", async () => {
		const workspaceDir = createTempWorkspace();
		const deskDir = join(workspaceDir, "dingtalk:dm:123");
		mkdirSync(deskDir, { recursive: true });
		const controller = new AbortController();
		controller.abort();
		let started = false;
		const tool = createSubAgentTool({
			...testManagers("dingtalk:dm:123"),
			executor: fakeExecutor,
			fileStore: createFileStore(),
			getCurrentModel: () => model,
			getAvailableModels: () => [model],
			modelRequests: testModelRequests(),
			workspaceDir,
			deskDir,
			getSubAgentDiscovery: makeDiscovery(workspaceDir, [tightBudgetExplorer]),
			runtimeContext: { workspaceDir, desk: "news", deskDir, channelId: "dingtalk:dm:123" },
			createWorker: () =>
				new FakeWorker((_input, worker) => {
					started = true;
					const message = createAssistantMessage("should not run");
					worker.state.messages = [message];
					worker.emit({ type: "message_end", message });
				}),
		});

		await expect(
			tool.execute("converge-call-4", { agent: "explorer", task: "Map the whole repo." }, controller.signal),
		).rejects.toThrow("Sub-agent aborted");
		expect(started).toBe(false);
	});
});

/**
 * Spec 036 D3 retired task-owned worktrees on the premise that a caller needing a separate
 * checkout would pass it in "as an ordinary working directory" — but the parameter to do so was
 * never added, so every run was pinned to the daemon's own cwd.
 */
describe("sub-agent working directory", () => {
	function makeTool(workspaceDir: string, deskDir: string, executor: Executor) {
		return createSubAgentInlineTool({
			...testManagers("dingtalk:dm:123"),
			executor,
			fileStore: createFileStore(),
			getCurrentModel: () => model,
			getAvailableModels: () => [model],
			modelRequests: testModelRequests(),
			workspaceDir,
			deskDir,
			runtimeContext: { workspaceDir, desk: "news", deskDir, channelId: "dingtalk:dm:123" },
			createWorker: () =>
				new FakeWorker((_input, worker) => {
					const message = createAssistantMessage("Done.");
					worker.state.messages = [message];
					worker.emit({ type: "message_end", message });
				}),
		});
	}

	it("runs commands in the requested checkout and tells the sub-agent about it", async () => {
		const workspaceDir = createTempWorkspace();
		const deskDir = join(workspaceDir, "dingtalk:dm:123");
		const checkout = join(workspaceDir, "other-checkout");
		mkdirSync(deskDir, { recursive: true });
		mkdirSync(checkout, { recursive: true });
		const seen: Array<{ command: string; cwd?: string }> = [];
		const recording: Executor = {
			async exec(command, options) {
				seen.push({ command, cwd: options?.cwd });
				return { stdout: "", stderr: "", code: 0 };
			},
		};
		let delegatedTask = "";
		const tool = createSubAgentInlineTool({
			...testManagers("dingtalk:dm:123"),
			executor: recording,
			fileStore: createFileStore(),
			getCurrentModel: () => model,
			getAvailableModels: () => [model],
			modelRequests: testModelRequests(),
			workspaceDir,
			deskDir,
			runtimeContext: { workspaceDir, desk: "news", deskDir, channelId: "dingtalk:dm:123" },
			createWorker: (config) => {
				const worker = new FakeWorker(async (input, self) => {
					delegatedTask = input;
					const bash = config.tools.find((tool) => tool.name === "bash");
					await bash?.execute("t1", { command: "git status" });
					const message = createAssistantMessage("Done.");
					self.state.messages = [message];
					self.emit({ type: "message_end", message });
				});
				return worker;
			},
		});

		await tool.execute("wd-call-1", {
			systemPrompt: "Explore.",
			task: "Look around.",
			tools: ["read", "bash"],
			workingDirectory: checkout,
		});

		// The real child cwd, not a `cd <dir> &&` prefix the guard never saw.
		expect(seen).toContainEqual({ command: "git status", cwd: checkout });
		expect(delegatedTask).toContain(`Working directory: ${checkout}`);
	});

	it("uses the canonical checkout after admitting a symlinked working directory", async () => {
		const root = createTempWorkspace();
		const workspaceDir = join(root, "agent-workspace");
		const deskDir = join(workspaceDir, "dingtalk:dm:123");
		const baseDir = join(root, "checkout");
		const nested = join(baseDir, "nested");
		const outside = join(root, "outside");
		const alias = join(baseDir, "alias");
		mkdirSync(deskDir, { recursive: true });
		mkdirSync(nested, { recursive: true });
		mkdirSync(outside, { recursive: true });
		symlinkSync(nested, alias, "dir");
		const canonicalNested = realpathSync(nested);
		const seen: Array<{ command: string; cwd?: string }> = [];
		const recording: Executor = {
			async exec(command, options) {
				seen.push({ command, cwd: options?.cwd });
				return { stdout: "", stderr: "", code: 0 };
			},
		};
		let delegatedTask = "";
		const tool = createSubAgentInlineTool({
			...testManagers("dingtalk:dm:123"),
			executor: recording,
			fileStore: createFileStore(),
			getCurrentModel: () => model,
			getAvailableModels: () => [model],
			modelRequests: testModelRequests(),
			workspaceDir,
			workingDirectory: baseDir,
			deskDir,
			runtimeContext: { workspaceDir, desk: "news", deskDir, channelId: "dingtalk:dm:123" },
			createWorker: (config) => {
				// Simulate a symlink swap after admission. The worker must still receive the canonical
				// directory captured before this callback, not the now-escaping alias.
				unlinkSync(alias);
				symlinkSync(outside, alias, "dir");
				return new FakeWorker(async (input, self) => {
					delegatedTask = input;
					const bash = config.tools.find((tool) => tool.name === "bash");
					await bash?.execute("t1", { command: "git status" });
					const message = createAssistantMessage("Done.");
					self.state.messages = [message];
					self.emit({ type: "message_end", message });
				});
			},
		});

		await tool.execute("wd-call-canonical", {
			systemPrompt: "Explore.",
			task: "Look around.",
			tools: ["read", "bash"],
			workingDirectory: alias,
		});

		expect(seen).toContainEqual({ command: "git status", cwd: canonicalNested });
		expect(delegatedTask).toContain(`Working directory: ${canonicalNested}`);
	});

	it("rejects a working directory that does not exist", async () => {
		const workspaceDir = createTempWorkspace();
		const deskDir = join(workspaceDir, "dingtalk:dm:123");
		mkdirSync(deskDir, { recursive: true });
		const tool = makeTool(workspaceDir, deskDir, fakeExecutor);

		await expect(
			tool.execute("wd-call-2", {
				systemPrompt: "Explore.",
				task: "Look around.",
				workingDirectory: join(workspaceDir, "nope"),
			}),
		).rejects.toThrow(/is not an existing directory/);
	});
});
