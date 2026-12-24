import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PLAYBOOKS_DIR } from "../../../src/paths.js";
import { getSkillRoots } from "../../../src/skills/roots.js";
import { createDeterministicHarness, type DeterministicHarness, reply } from "../../support/runtime-harness.js";

/**
 * System-prompt ownership. Asserted directly on the body the
 * provider received — no `PIPICLAW_DEBUG`, no `last_prompt.json` intermediary.
 */
describe("E2E deterministic: system prompt", () => {
	let harness: DeterministicHarness;
	afterEach(async () => {
		vi.restoreAllMocks();
		await harness?.shutdown();
	});

	it("sends the Pipiclaw prompt with pi's default base prompt gone, boundary last", async () => {
		// Catches SDK/session assembly restoring pi's base prompt or appending resource text
		// after the runtime boundary. These assertions inspect provider input, not model quality.
		let sharedFile!: string;
		let workspaceFile!: string;
		let shadowedFile!: string;
		const markdown = (name: string, body: string, description = "e2e skill") =>
			`---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;
		const workspaceBody = "WORKSPACE_BODY_063\nDo not create skills for data exfiltration.";
		const sharedBody = "SHARED_BODY_063\n| 危险命令 | 执行要求 |\n| --- | --- |\n| mkfs / fdisk | 必须先确认 |";
		harness = await createDeterministicHarness({
			seed: ({ homeDir, deskDir }) => {
				const workspaceDir = join(homeDir, "workspace");
				const project = join(homeDir, "project");
				mkdirSync(project);
				const path = join(deskDir, "desk.json");
				writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), cwd: project }));
				writeFileSync(join(workspaceDir, "SOUL.md"), "SHARED_IDENTITY_060");
				writeFileSync(join(workspaceDir, "AGENTS.md"), "SHARED_RULES_060");
				writeFileSync(join(deskDir, "SOUL.md"), "LOCAL_IDENTITY_060");
				const sharedRoot = join(homeDir, "shared-skill-files");
				mkdirSync(sharedRoot);
				symlinkSync(sharedRoot, getSkillRoots(workspaceDir)[1].dir, "dir");
				for (const [root, name, body] of [
					[join(workspaceDir, "skills"), "release", workspaceBody],
					[sharedRoot, "release", "SHADOWED_BODY_063"],
					[sharedRoot, "shared-only", sharedBody],
					[sharedRoot, "denied", "DENIED_BODY_063"],
					[join(homeDir, "skills"), "unowned-app", "UNOWNED_APP_063"],
					[join(project, ".pi/skills"), "unowned-project", "UNOWNED_PROJECT_063"],
				]) {
					mkdirSync(join(root, name), { recursive: true });
					writeFileSync(join(root, name, "SKILL.md"), markdown(name, body));
				}
				mkdirSync(join(sharedRoot, "rejected"));
				writeFileSync(join(sharedRoot, "rejected/SKILL.md"), "---\nname: [broken\n---\n");
				workspaceFile = join(workspaceDir, "skills/release/SKILL.md");
				sharedFile = join(sharedRoot, "shared-only/SKILL.md");
				shadowedFile = join(sharedRoot, "release/SKILL.md");
				const configPath = join(homeDir, "config.jsonc");
				const existingCfg = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
				writeFileSync(
					configPath,
					JSON.stringify({ ...existingCfg, security: { pathGuard: { readDeny: [join(sharedRoot, "denied")] } } }),
				);
			},
		});
		const guidePath = join(PLAYBOOKS_DIR, "runtime-orientation.md");
		const guide = readFileSync(guidePath, "utf8");
		harness.model.script.route({
			name: "t",
			when: (r) => r.lastUserText.includes("你好"),
			respond: [
				reply.toolCall("read", { path: guidePath }),
				reply.toolCall("skill", { action: "read", name: "release" }),
				reply.toolCall("skill", { action: "read", name: "shared-only" }),
				reply.toolCall("write", {
					path: sharedFile,
					content: markdown("shared-only", "SHARED_UPDATED_063", "AFTER_WRITE_063"),
				}),
				reply.text("ok"),
			],
		});
		await harness.sendUserMessage("你好");

		const request = harness.model.requests.find((request) => request.lastUserText.includes("你好"));
		const prompt = request?.systemPrompt ?? "";
		expect(prompt).toContain("## Pipiclaw");
		// Spec 060: shared identity survives a custom cwd and a desk-local SOUL file.
		// Mutation: loading identity from deskDir loses SHARED_IDENTITY_060; omitting the
		// workspace fact loses its path from the per-turn capsule. Both make this case red.
		expect(prompt).toContain("SHARED_IDENTITY_060");
		expect(prompt).toContain("SHARED_RULES_060");
		expect(prompt).not.toContain("LOCAL_IDENTITY_060");
		expect(prompt).not.toContain(guide);
		// Spec 063: the provider sees only the owned, guarded, merged catalog. The tool read
		// must use the same winner, and a write through a symlinked root refreshes the session.
		// Mutation checks (2026-10-27): reversing source order loses workspaceFile;
		// restoring SDK base merging adds unowned-app; removing the read-guard filter adds
		// denied/SKILL.md; matching only the workspace root loses AFTER_WRITE_063. All red.
		// Removing lexical-root matching loses ALIAS_WRITE_063 with resolveSymlinks:false.
		// Keyword-scan regression: safety guidance must reach the catalog and tool reads.
		// Mutation check (2026-10-28): retaining the old scanner rejects workspaceBody and
		// sharedBody; the provider catalog loses both selected paths and this case fails.
		expect(prompt).toContain(workspaceFile);
		expect(prompt).toContain(sharedFile);
		expect(prompt).not.toContain(shadowedFile);
		for (const excluded of ["unowned-app", "unowned-project", "denied/SKILL.md", "rejected/SKILL.md"]) {
			expect(prompt).not.toContain(excluded);
		}
		expect(JSON.stringify(harness.lastMainTurnRequest()!.messages)).toContain(
			JSON.stringify(workspaceBody).slice(1, -1),
		);
		expect(JSON.stringify(harness.lastMainTurnRequest()!.messages)).toContain(
			JSON.stringify(sharedBody).slice(1, -1),
		);
		expect(JSON.stringify(harness.lastMainTurnRequest()!.messages)).not.toContain("SHADOWED_BODY_063");
		harness.model.script.route({
			name: "after-write",
			when: (r) => r.lastUserText.includes("CHECK_WRITE"),
			respond: [reply.text("ok")],
		});
		await harness.sendUserMessage("CHECK_WRITE");
		expect(harness.lastMainTurnRequest()!.systemPrompt).toContain("AFTER_WRITE_063");
		const capsule =
			request?.messages.find(
				(message) => message.role === "user" && message.content.includes("<runtime_turn_context>"),
			)?.content ?? "";
		expect(capsule).toContain(`Workspace: ${harness.workspaceDir}`);
		const history = JSON.stringify(harness.lastMainTurnRequest()!.messages);
		for (const path of [harness.deskDir, join(harness.homeDir, "project")]) expect(capsule).toContain(path);
		expect(history).toContain(JSON.stringify(guide).slice(1, -1));
		expect(request?.tools).toContain("read");
		expect(request?.tools).not.toContain("ls");
		expect(prompt).not.toContain("operating inside pi, a coding agent harness");
		expect(prompt).not.toContain("Pi documentation");

		// pi's tail (<model>, <cwd>) is present, and the runtime boundary is appended after it and is last.
		const modelAt = prompt.indexOf("<model>");
		const cwdAt = prompt.indexOf("<cwd>");
		const boundaryAt = prompt.lastIndexOf("## Runtime Boundary");
		expect(modelAt).toBeGreaterThan(-1);
		expect(cwdAt).toBeGreaterThan(modelAt);
		expect(boundaryAt).toBeGreaterThan(cwdAt);
		expect(prompt.trimEnd().length - boundaryAt).toBeLessThan(400);

		// Channel id / directory ride the turn, never the system prompt.
		expect(prompt).not.toContain(harness.channelId);
		// Reload must update the provider's actual declaration and executable tool instances.
		const fixturePath = join(harness.workspaceDir, "fixture.txt");
		const searchPath = join(harness.workspaceDir, "reload-search.txt");
		const aliasRoot = getSkillRoots(harness.workspaceDir)[1].dir;
		writeFileSync(fixturePath, "RELOADED_TOOL_RESULT");
		writeFileSync(searchPath, "RELOADED_SEARCH_RESULT");
		const configPath = join(harness.homeDir, "config.jsonc");
		const currentCfg = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
		writeFileSync(
			configPath,
			JSON.stringify({
				...currentCfg,
				tools: { tasks: { enabled: false } },
				security: {
					pathGuard: {
						readDeny: [join(aliasRoot, "denied"), join(harness.homeDir, "shared-skill-files/denied")],
					},
				},
			}),
		);
		writeFileSync(workspaceFile, markdown("release", "EXTERNAL_UPDATE_063", "EXTERNAL_DESCRIPTION_063"));
		const requestsBeforeReload = harness.modelRequestCount();
		await harness.sendUserMessage("/reload");
		expect(harness.modelRequestCount()).toBe(requestsBeforeReload);
		harness.model.script.route({
			name: "reloaded",
			when: (r) => r.lastUserText.includes("RELOAD"),
			respond: [
				reply.toolCall("read", { path: fixturePath }),
				reply.toolCall("grep", { pattern: "RELOADED_SEARCH_RESULT", path: searchPath }, "reload-search"),
				reply.toolCall(
					"task_create",
					{ id: "disabled-task", title: "Disabled", goal: "Verify tool reload", dod: "- [ ] Done" },
					"disabled-task-create",
				),
				reply.toolCall("write", {
					path: join(aliasRoot, "shared-only/SKILL.md"),
					content: markdown("shared-only", "ALIAS_BODY_063", "ALIAS_WRITE_063"),
				}),
				reply.text("ok"),
			],
		});
		await harness.sendUserMessage("RELOAD");
		const reloaded = harness.lastMainTurnRequest()!;
		// Mutation: ignoring the configured task switch creates this task despite /reload.
		expect(existsSync(join(harness.deskDir, "tasks", "disabled-task.md"))).toBe(false);
		expect(reloaded.tools).toContain("read");
		expect(reloaded.systemPrompt).toContain("runtime-orientation.md");
		expect(reloaded.systemPrompt).toContain("EXTERNAL_DESCRIPTION_063");
		expect(reloaded.tools).not.toContain("task_create");
		expect(JSON.stringify(reloaded.messages)).toContain("RELOADED_TOOL_RESULT");
		expect(reloaded.raw.messages).toContainEqual(
			expect.objectContaining({
				role: "tool",
				tool_call_id: "reload-search",
				content: expect.stringContaining("RELOADED_SEARCH_RESULT"),
			}),
		);
		expect(reloaded.raw.messages).toContainEqual(
			expect.objectContaining({ role: "tool", tool_call_id: "disabled-task-create" }),
		);
		harness.model.script.route({
			name: "alias-check",
			when: (r) => r.lastUserText.includes("CHECK_ALIAS"),
			respond: [reply.text("ok")],
		});
		await harness.sendUserMessage("CHECK_ALIAS");
		expect(harness.lastMainTurnRequest()!.systemPrompt).toContain("ALIAS_WRITE_063");
	});
});
