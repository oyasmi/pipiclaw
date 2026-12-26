import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getBuiltinModel as getModel } from "@earendil-works/pi-ai/providers/all";
import { describe, expect, it, vi } from "vitest";
import type { Executor } from "../src/executor.js";
import { createFileStore } from "../src/file-store.js";
import { applyMemoryOps } from "../src/memory/store.js";
import type { LaunchExternalRunInput } from "../src/subagents/external/run.js";
import type { SubAgentConfig } from "../src/subagents/types.js";
import { createSubAgentTool } from "../src/tools/subagent.js";
import { configureSubAgentRuntime, testManagers } from "./helpers/background-runtime.js";
import { useTempDirs } from "./helpers/fixtures.js";
import { testModelRequests } from "./helpers/model-requests.js";

const { launchExternalRunMock } = vi.hoisted(() => ({
	launchExternalRunMock: vi.fn(async (..._args: unknown[]) => ({ ok: true }) as const),
}));
vi.mock("../src/subagents/external/run.js", () => ({ launchExternalRun: launchExternalRunMock }));

const createTempWorkspace = useTempDirs("pipiclaw-subagent-external-envelope-");
const model = getModel("openai", "gpt-4o-mini")!;
const fakeExecutor: Executor = {
	spawnManaged: async () => {
		throw new Error("not implemented");
	},
	async exec() {
		return { stdout: "", stderr: "", code: 0 };
	},
};

const baseRole = {
	description: "d",
	systemPrompt: "You do the thing.",
	tools: [] as SubAgentConfig["tools"],
	maxTurns: 24,
	maxToolCalls: 48,
	maxWallTimeSec: 1800,
	bashTimeoutSec: 120,
	source: "predefined",
	runtime: "external",
	harness: "codex-cli",
	command: "codex exec",
	mutates: "read",
} as const;

describe("external delegation prompt", () => {
	it("keeps the handoff first and sends only the opted-in focus paths", async () => {
		configureSubAgentRuntime({});
		launchExternalRunMock.mockClear();
		const workspaceDir = createTempWorkspace();
		const checkout = createTempWorkspace();
		const channelId = "dingtalk:dm:ext_envelope";
		const deskDir = join(workspaceDir, "desk-news");
		mkdirSync(deskDir, { recursive: true });

		const researcherRole: SubAgentConfig = {
			...baseRole,
			name: "researcher",
			contextMode: "contextual",
			memory: "none",
			paths: ["src/foo.ts"],
		};

		const tool = createSubAgentTool({
			...testManagers(channelId),
			executor: fakeExecutor,
			fileStore: createFileStore(),
			getCurrentModel: () => model,
			getAvailableModels: () => [model],
			modelRequests: testModelRequests(),
			workspaceDir,
			deskDir,
			getSubAgentDiscovery: () => ({
				directory: `${workspaceDir}/sub-agents`,
				agents: [researcherRole],
				warnings: [],
			}),
			runtimeContext: { workspaceDir, desk: "news", deskDir, channelId },
		});

		const task = "Investigate the bug.\n\nCompare the result with `fixtures/expected.json` and report the mismatch.";
		const result = await tool.execute("call-1", {
			agent: "researcher",
			task,
			workingDirectory: checkout,
		});

		expect(launchExternalRunMock).toHaveBeenCalledTimes(1);
		const input = launchExternalRunMock.mock.calls[0]?.[0] as LaunchExternalRunInput;
		expect(input.task.startsWith(`${task}\n\n`)).toBe(true);
		expect(input.task).toContain("src/foo.ts");
		for (const metadata of [
			workspaceDir,
			deskDir,
			channelId,
			input.agent,
			input.artifactDir,
			input.workingDirectory,
		]) {
			expect(input.task).not.toContain(metadata);
		}
		expect(input.workingDirectory).toBe(checkout);
		expect(result.details).toMatchObject({ dispatched: true, artifactDir: input.artifactDir });
		// Spec 042, D7: the initial dispatch records the role's fingerprint at launch so a later
		// follow_up can detect a hot-edited role before resuming under it.
		expect(input.roleFingerprint).toBeDefined();
	});

	async function seedMemory(deskDir: string): Promise<void> {
		await applyMemoryOps(deskDir, [
			{
				op: "add",
				name: "refactoring-memory-pipeline",
				type: "project",
				description: "Refactoring the memory pipeline.",
				source: "agent",
			},
		]);
	}

	// Spec 042, D4: external memory defaults to "none" — a role that only wants `paths` injected
	// (contextMode: contextual, memory left unset) must not silently start sending the channel
	// memory index to a third-party process.
	it("does not inject memory context when an external role's memory defaults to none", async () => {
		configureSubAgentRuntime({});
		launchExternalRunMock.mockClear();
		const workspaceDir = createTempWorkspace();
		const deskDir = join(workspaceDir, "dingtalk:dm:ext_no_memory");
		mkdirSync(deskDir, { recursive: true });
		await seedMemory(deskDir);

		const role: SubAgentConfig = {
			...baseRole,
			name: "scout",
			contextMode: "contextual",
			memory: "none", // discovery's own default for external — asserted directly here too
			paths: [],
		};

		const tool = createSubAgentTool({
			...testManagers("dingtalk:dm:ext_no_memory"),
			executor: fakeExecutor,
			fileStore: createFileStore(),
			getCurrentModel: () => model,
			getAvailableModels: () => [model],
			modelRequests: testModelRequests(),
			workspaceDir,
			deskDir,
			getSubAgentDiscovery: () => ({ directory: `${workspaceDir}/sub-agents`, agents: [role], warnings: [] }),
			runtimeContext: { workspaceDir, desk: "news", deskDir, channelId: "dingtalk:dm:ext_no_memory" },
		});

		await tool.execute("call-no-memory", { agent: "scout", task: "Look around." });

		const input = launchExternalRunMock.mock.calls[0]?.[0] as { task: string };
		expect(input.task).toBe("Look around.");
	});

	it("injects the memory index when an external role explicitly declares memory: index", async () => {
		configureSubAgentRuntime({});
		launchExternalRunMock.mockClear();
		const workspaceDir = createTempWorkspace();
		const deskDir = join(workspaceDir, "desk-news");
		const channelId = "dingtalk:dm:ext_with_memory";
		mkdirSync(deskDir, { recursive: true });
		await seedMemory(deskDir);

		const role: SubAgentConfig = {
			...baseRole,
			name: "scout",
			contextMode: "contextual",
			memory: "index", // an explicit, informed declaration — not the default
			paths: [],
		};

		const tool = createSubAgentTool({
			...testManagers(channelId),
			executor: fakeExecutor,
			fileStore: createFileStore(),
			getCurrentModel: () => model,
			getAvailableModels: () => [model],
			modelRequests: testModelRequests(),
			workspaceDir,
			deskDir,
			getSubAgentDiscovery: () => ({ directory: `${workspaceDir}/sub-agents`, agents: [role], warnings: [] }),
			runtimeContext: { workspaceDir, desk: "news", deskDir, channelId },
		});

		await tool.execute("call-with-memory", { agent: "scout", task: "Look around." });

		const input = launchExternalRunMock.mock.calls[0]?.[0] as { task: string };
		expect(input.task).toContain("Refactoring the memory pipeline.");
		expect(input.task).toContain("<memory_bootstrap>");
		expect(input.task).toContain(join(deskDir, "memory"));
		expect(input.task).not.toContain(channelId);
	});

	it("gives a writer the isolated subdirectory when the request references its original checkout", async () => {
		configureSubAgentRuntime({});
		launchExternalRunMock.mockClear();
		const workspaceDir = createTempWorkspace();
		const deskDir = join(workspaceDir, "desk-news");
		mkdirSync(deskDir, { recursive: true });
		const checkout = createTempWorkspace();
		const project = join(checkout, "packages", "client");
		mkdirSync(project, { recursive: true });
		writeFileSync(join(project, "client.ts"), "export const port = 80;\n");
		execFileSync("git", ["init", "-q", checkout]);
		execFileSync("git", ["-C", checkout, "add", "."]);
		execFileSync("git", [
			"-C",
			checkout,
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.com",
			"commit",
			"-qm",
			"base",
		]);

		const role: SubAgentConfig = {
			...baseRole,
			name: "builder",
			mutates: "write",
			contextMode: "isolated",
			memory: "none",
			paths: [],
		};

		const tool = createSubAgentTool({
			...testManagers("dingtalk:dm:ext_worktree"),
			executor: fakeExecutor,
			fileStore: createFileStore(),
			getCurrentModel: () => model,
			getAvailableModels: () => [model],
			modelRequests: testModelRequests(),
			workspaceDir,
			deskDir,
			getSubAgentDiscovery: () => ({ directory: `${workspaceDir}/sub-agents`, agents: [role], warnings: [] }),
			runtimeContext: { workspaceDir, desk: "news", deskDir, channelId: "dingtalk:dm:ext_worktree" },
		});

		await tool.execute("call-worktree", {
			agent: "builder",
			task: `Update the port in ${join(project, "client.ts")} to 8080.`,
			workingDirectory: project,
			worktree: true,
		});

		const input = launchExternalRunMock.mock.calls[0]?.[0] as LaunchExternalRunInput;
		expect(input.workingDirectory).not.toBe(project);
		expect(input.workingDirectory.endsWith("/packages/client")).toBe(true);
		expect(input.task).toContain(input.workingDirectory);
		// Spec 075 D8: worktree note includes branch, base commit, and default no-commit convention.
		expect(input.task).toMatch(/branch `pipiclaw\//);
		expect(input.task).toMatch(/base `[0-9a-f]{12}`/);
		expect(input.task).toContain("leave edits uncommitted");
		expect(input.task).not.toContain(input.artifactDir);
	});

	it("sends the scoped acceptance criteria and verdict requirement to an external verifier", async () => {
		configureSubAgentRuntime({});
		launchExternalRunMock.mockClear();
		const workspaceDir = createTempWorkspace();
		const deskDir = join(workspaceDir, "dingtalk:dm:ext_envelope_verify");
		mkdirSync(join(deskDir, "tasks"), { recursive: true });
		const taskPath = join(deskDir, "tasks", "ship.md");
		writeFileSync(
			taskPath,
			"---\nstate: open\n---\n# Ship\n\n## DoD\n- [ ] checks pass\n\n## Work Items\n- [ ] W1 check it → dod:1\n",
		);

		const checkerRole: SubAgentConfig = {
			...baseRole,
			name: "checker",
			contextMode: "isolated",
			memory: "none",
			paths: [],
		};

		const tool = createSubAgentTool({
			...testManagers("dingtalk:dm:ext_envelope_verify"),
			boundTaskId: "ship",
			executor: fakeExecutor,
			fileStore: createFileStore(),
			getCurrentModel: () => model,
			getAvailableModels: () => [model],
			modelRequests: testModelRequests(),
			workspaceDir,
			deskDir,
			getSubAgentDiscovery: () => ({ directory: `${workspaceDir}/sub-agents`, agents: [checkerRole], warnings: [] }),
			runtimeContext: { workspaceDir, desk: "news", deskDir, channelId: "dingtalk:dm:ext_envelope_verify" },
		});

		await tool.execute("call-2", {
			agent: "checker",
			task: "Run the acceptance plan.",
			purpose: "verify",
			item: "W1",
		});

		expect(launchExternalRunMock).toHaveBeenCalledTimes(1);
		const input = launchExternalRunMock.mock.calls[0]?.[0] as { task: string };
		expect(input.task).toContain(taskPath);
		expect(input.task).toContain("W1");
		expect(input.task).toContain("→ dod:N");
		expect(input.task).toContain("VERDICT: PASS or VERDICT: FAIL");

		// Spec 075 D8: Chinese brief receives Chinese runtime verification notes rather than English boilerplate.
		launchExternalRunMock.mockClear();
		await tool.execute("call-3", {
			agent: "checker",
			task: "请独立核查这次改动是否满足验收要求。",
			purpose: "verify",
			item: "W1",
		});
		const zhInput = launchExternalRunMock.mock.calls[0]?.[0] as { task: string };
		expect(zhInput.task).toContain("独立核查");
		expect(zhInput.task).toContain(taskPath);
		expect(zhInput.task).not.toContain("Please independently review");
	});
});
