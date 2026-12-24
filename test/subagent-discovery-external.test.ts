import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { getBuiltinModel as getModel } from "@earendil-works/pi-ai/providers/all";
import { describe, expect, it } from "vitest";
import { handleSubagentsCommand } from "../src/subagents/commands.js";
import { discoverSubAgents, getSubAgentsDir } from "../src/subagents/discovery.js";
import { SubAgentRunManager } from "../src/subagents/runs.js";
import { useTempDirs } from "./helpers/fixtures.js";

/** Spec 040, D5: `runtime`, `harness`, `command`, `mutates`, `workload` discovery and the field
 *  legality matrix — a field only valid for one runtime is rejected outright under the other. */

const model = getModel("openai", "gpt-4o-mini")!;
const createTempWorkspace = useTempDirs("pipiclaw-subagent-discovery-ext-");

function writeRole(workspaceDir: string, filename: string, content: string): void {
	const dir = getSubAgentsDir(workspaceDir);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, filename), content, "utf-8");
}

function discover(workspaceDir: string, availableModels: Model<Api>[] = [model]) {
	return discoverSubAgents(workspaceDir, availableModels, { includeBuiltins: false });
}

describe("sub-agent discovery: runtime: external (spec 040, D5)", () => {
	it("parses a well-formed external role, leaving its model unresolved", () => {
		const workspaceDir = createTempWorkspace();
		writeRole(
			workspaceDir,
			"builder.md",
			`---
name: builder
description: heavy external builder
runtime: external
harness: claude-code
command: totally-nonexistent-binary-xyz123 --dangerously-skip-permissions
model: sonnet
mutates: write
---

Build things.
`,
		);

		// Empty availableModels: if discovery tried to resolve "sonnet" against models.json the
		// role would be dropped with a "not found among available models" warning.
		const result = discover(workspaceDir, []);
		const builder = result.agents.find((agent) => agent.name === "builder");
		expect(builder).toBeDefined();
		expect(builder?.runtime).toBe("external");
		expect(builder?.harness).toBe("claude-code");
		expect(builder?.command).toBe("totally-nonexistent-binary-xyz123 --dangerously-skip-permissions");
		expect(builder?.mutates).toBe("write");
		expect(builder?.externalModelRef).toBe("sonnet");
		expect(builder?.model).toBeUndefined();
		expect(builder?.modelRef).toBeUndefined();
		// Missing binary: listed, not dropped, and marked unavailable with an installable hint.
		expect(builder?.unavailable).toContain('executable "totally-nonexistent-binary-xyz123" was not found on PATH');
	});

	it("rejects an external role missing harness, command, or mutates instead of defaulting", () => {
		const workspaceDir = createTempWorkspace();
		writeRole(
			workspaceDir,
			"no-harness.md",
			`---
name: no-harness
description: missing harness
runtime: external
command: something
mutates: read
---

Body.
`,
		);
		writeRole(
			workspaceDir,
			"no-command.md",
			`---
name: no-command
description: missing command
runtime: external
harness: exec
mutates: read
---

Body.
`,
		);
		writeRole(
			workspaceDir,
			"no-mutates.md",
			`---
name: no-mutates
description: missing mutates
runtime: external
harness: exec
command: echo hi
---

Body.
`,
		);

		const result = discover(workspaceDir);
		expect(result.agents).toHaveLength(0);
		expect(result.warnings).toEqual(
			expect.arrayContaining([
				expect.stringContaining('requires "harness"'),
				expect.stringContaining('non-empty "command"'),
				expect.stringContaining('requires "mutates"'),
			]),
		);
	});

	it("rejects shell mode for structured harnesses because it would bypass protocol argv assembly", () => {
		const workspaceDir = createTempWorkspace();
		writeRole(
			workspaceDir,
			"shell-claude.md",
			`---
name: shell-claude
description: invalid structured shell role
runtime: external
harness: claude-code
command: claude
shell: true
mutates: read
---

Body.
`,
		);
		writeRole(
			workspaceDir,
			"shell-exec.md",
			`---
name: shell-exec
description: valid generic shell role
runtime: external
harness: exec
command: printf done
shell: true
mutates: read
---

Body.
`,
		);

		const result = discover(workspaceDir);
		expect(result.agents.map((agent) => agent.name)).toEqual(["shell-exec"]);
		expect(result.warnings).toContain(
			'shell-claude.md: "shell: true" is only supported with harness: exec; structured harnesses must assemble their own argv',
		);
	});

	it("rejects cwd in frontmatter for both runtimes — working directory is a per-call decision", () => {
		const workspaceDir = createTempWorkspace();
		writeRole(
			workspaceDir,
			"has-cwd.md",
			`---
name: has-cwd
description: declares a default cwd
cwd: /some/repo
---

Body.
`,
		);

		const result = discover(workspaceDir);
		expect(result.agents).toHaveLength(0);
		expect(result.warnings).toEqual(expect.arrayContaining([expect.stringContaining('"cwd" is not a role field')]));
	});

	it("infers mutates from tools for an internal role that does not declare it", () => {
		const workspaceDir = createTempWorkspace();
		writeRole(
			workspaceDir,
			"writer.md",
			`---
name: writer
description: internal role with edit
tools: read,edit
---

Body.
`,
		);
		writeRole(
			workspaceDir,
			"reader.md",
			`---
name: reader
description: internal role, read-only tools
tools: read,grep
---

Body.
`,
		);

		const result = discover(workspaceDir);
		expect(result.agents.find((agent) => agent.name === "writer")?.mutates).toBe("write");
		expect(result.agents.find((agent) => agent.name === "reader")?.mutates).toBe("read");
	});

	// Spec 042, D6: `bash` can write regardless of what `tools` otherwise implies, so a role with
	// `bash` and no explicit `mutates` is a real gap in the write-lease's coverage (`inferMutatesFromTools`
	// only looks at write/edit). This is a warning, not a rejection — the role still loads and its
	// behavior (inferred `mutates: read`, no lease taken) is unchanged; it just becomes visible.
	it("defaults omitted tools to read-only read/grep/glob without warning, and warns when explicit bash omits mutates", () => {
		const workspaceDir = createTempWorkspace();
		writeRole(
			workspaceDir,
			"default-tools.md",
			`---
name: default-tools
description: omits tools and mutates
---

Body.
`,
		);
		writeRole(
			workspaceDir,
			"bash-no-mutates.md",
			`---
name: bash-no-mutates
description: explicit bash, no mutates declared
tools: read,bash
---

Body.
`,
		);
		writeRole(
			workspaceDir,
			"bash-with-mutates.md",
			`---
name: bash-with-mutates
description: explicit bash, mutates declared explicitly
tools: read,bash
mutates: write
---

Body.
`,
		);
		writeRole(
			workspaceDir,
			"no-bash.md",
			`---
name: no-bash
description: read-only tools, no bash
tools: read,grep
---

Body.
`,
		);

		const result = discover(workspaceDir);
		expect(result.agents.find((a) => a.name === "default-tools")).toMatchObject({
			tools: ["read", "grep", "glob"],
			mutates: "read",
		});
		expect(result.agents.find((a) => a.name === "bash-no-mutates")?.mutates).toBe("read"); // unchanged
		expect(result.warnings).toEqual(
			expect.arrayContaining([
				expect.stringContaining('bash-no-mutates.md: tools include bash but "mutates" is not declared'),
			]),
		);
		expect(result.warnings.some((w) => w.startsWith("default-tools.md"))).toBe(false);
		expect(result.warnings.some((w) => w.startsWith("bash-with-mutates.md"))).toBe(false);
		expect(result.warnings.some((w) => w.startsWith("no-bash.md"))).toBe(false);
	});

	// Spec 042, D10: a role's model can only ever come from its own frontmatter, so a command that
	// references $MODEL without a "model:" would silently drop that argv token on every dispatch.
	// The role still loads (this is a warning, not a rejection) — the model just runs without it.
	it("warns, without rejecting the role, when command references $MODEL but no model is configured", () => {
		const workspaceDir = createTempWorkspace();
		writeRole(
			workspaceDir,
			"unconfigured-model.md",
			`---
name: unconfigured-model
description: references $MODEL without a model
runtime: external
harness: claude-code
command: claude --model $MODEL
mutates: read
---

Body.
`,
		);

		const result = discover(workspaceDir, []);
		const agent = result.agents.find((candidate) => candidate.name === "unconfigured-model");
		expect(agent).toBeDefined(); // listed, not dropped
		expect(agent?.externalModelRef).toBeUndefined();
		expect(result.warnings).toEqual(
			expect.arrayContaining([expect.stringContaining('references $MODEL but no "model" is configured')]),
		);

		// And a configured model silences the warning entirely (fresh workspace: only this role).
		const configuredDir = createTempWorkspace();
		writeRole(
			configuredDir,
			"configured-model.md",
			`---
name: configured-model
description: references $MODEL with a model set
runtime: external
harness: claude-code
command: claude --model $MODEL
model: sonnet
mutates: read
---

Body.
`,
		);
		const quiet = discover(configuredDir, []);
		expect(quiet.warnings).toEqual([]);
	});

	// Spec 042, D4: external memory default is always "none", never following contextMode the way
	// internal does — a role that only wants `paths` injected should not also silently start
	// sending session/memory content to a third-party process.
	it("defaults external memory to none even with contextMode: contextual, unlike internal", () => {
		const workspaceDir = createTempWorkspace();
		writeRole(
			workspaceDir,
			"external-contextual.md",
			`---
name: external-contextual
description: external role, contextual but no memory declared
runtime: external
harness: exec
command: echo hi
mutates: read
contextMode: contextual
---

Body.
`,
		);
		writeRole(
			workspaceDir,
			"internal-contextual.md",
			`---
name: internal-contextual
description: internal role, contextual
tools: read
contextMode: contextual
---

Body.
`,
		);

		const result = discover(workspaceDir);
		expect(result.agents.find((a) => a.name === "external-contextual")?.memory).toBe("none");
		expect(result.agents.find((a) => a.name === "internal-contextual")?.memory).toBe("index");
		expect(result.warnings).toEqual([]);

		// An explicit opt-in is honored but warned about, since it sends channel state to a third party.
		writeRole(
			workspaceDir,
			"memory-declared.md",
			`---
name: memory-declared
description: external role explicitly opting into memory
runtime: external
harness: exec
command: echo hi
mutates: read
memory: index
---

Body.
`,
		);
		const optedIn = discover(workspaceDir);
		const declared = optedIn.agents.find((a) => a.name === "memory-declared");
		expect(declared?.memory).toBe("index");
		expect(optedIn.warnings).toEqual(
			expect.arrayContaining([expect.stringContaining("sends the desk memory index")]),
		);
	});

	it("ignores a README in the role directory instead of warning about its missing frontmatter", () => {
		const workspaceDir = createTempWorkspace();
		writeRole(workspaceDir, "README.md", "# Roles in this directory\n\nCopy what you need.\n");
		writeRole(
			workspaceDir,
			"reader.md",
			`---
name: reader
description: internal role
tools: read
---

Body.
`,
		);

		const result = discover(workspaceDir);
		expect(result.agents.map((agent) => agent.name)).toEqual(["reader"]);
		expect(result.warnings).toEqual([]);
	});

	/** A capability entry ("this agent, this model, this reasoning level") deliberately carries no
	 *  standing instruction: the only party that knows what a delegation is for is the main agent
	 *  writing `task`. Internal roles still need a body — they have no other prompt source. */
	it("accepts an external role with no body, but still rejects an internal one", () => {
		const workspaceDir = createTempWorkspace();
		writeRole(
			workspaceDir,
			"claude-main.md",
			`---
name: claude-main
description: main-tier executor
runtime: external
harness: claude-code
command: totally-nonexistent-binary-xyz123 --dangerously-skip-permissions
model: sonnet
thinkingLevel: medium
mutates: write
---
`,
		);
		writeRole(
			workspaceDir,
			"bodyless-internal.md",
			`---
name: bodyless-internal
description: internal role with no body
tools: read
---
`,
		);

		const result = discover(workspaceDir, []);
		const capability = result.agents.find((agent) => agent.name === "claude-main");
		expect(capability).toBeDefined();
		expect(capability?.systemPrompt).toBe("");
		expect(result.agents.map((agent) => agent.name)).not.toContain("bodyless-internal");
		expect(result.warnings).toContain("bodyless-internal.md: empty system prompt body");
	});

	it("discovers pi-cli roles and bundled pi example templates cleanly while surfacing unsafe read warnings", () => {
		const workspaceDir = createTempWorkspace();
		const piMainTemplate = readFileSync(join(process.cwd(), "examples/sub-agents/pi-main.md"), "utf-8");
		const piReviewTemplate = readFileSync(join(process.cwd(), "examples/sub-agents/pi-review.md"), "utf-8");
		writeRole(workspaceDir, "pi-main.md", piMainTemplate);
		writeRole(workspaceDir, "pi-review.md", piReviewTemplate);
		writeRole(
			workspaceDir,
			"pi-unsafe-read.md",
			`---
name: pi-unsafe-read
description: misconfigured read role
runtime: external
harness: pi-cli
command: pi
mutates: read
---
`,
		);

		const result = discover(workspaceDir, []);
		const mainRole = result.agents.find((agent) => agent.name === "pi-main");
		const reviewRole = result.agents.find((agent) => agent.name === "pi-review");
		expect(mainRole).toMatchObject({ runtime: "external", harness: "pi-cli", mutates: "write" });
		expect(reviewRole).toMatchObject({ runtime: "external", harness: "pi-cli", mutates: "read" });
		expect(result.warnings.filter((w) => w.startsWith("pi-main.md") || w.startsWith("pi-review.md"))).toEqual([]);
		expect(
			result.warnings.some((w) => w.includes("pi-unsafe-read.md") && w.includes("--tools read,grep,find,ls")),
		).toBe(true);
	});

	it("flags non-executable external binaries via X_OK and probes CLI version on demand in /subagents roles <name>", async () => {
		if (process.platform === "win32") return;
		const workspaceDir = createTempWorkspace();
		const nonExecBin = join(workspaceDir, "no-exec-cli.sh");
		const execBin = join(workspaceDir, "ok-cli.sh");
		writeFileSync(nonExecBin, "#!/bin/sh\necho 0.0.1\n", "utf-8");
		chmodSync(nonExecBin, 0o644);
		writeFileSync(execBin, "#!/bin/sh\necho 2.3.4\n", "utf-8");
		chmodSync(execBin, 0o755);

		writeRole(
			workspaceDir,
			"broken-perm.md",
			`---
name: broken-perm
description: missing exec bit
runtime: external
harness: pi-cli
command: ${nonExecBin}
mutates: write
---
`,
		);
		writeRole(
			workspaceDir,
			"healthy-cli.md",
			`---
name: healthy-cli
description: runnable external role
runtime: external
harness: pi-cli
command: ${execBin}
mutates: write
---
`,
		);

		const discovery = discover(workspaceDir, []);
		const broken = discovery.agents.find((agent) => agent.name === "broken-perm");
		const healthy = discovery.agents.find((agent) => agent.name === "healthy-cli");
		expect(broken?.unavailable).toMatch(/missing \+x permission/);
		expect(healthy?.unavailable).toBeUndefined();

		const manager = new SubAgentRunManager({ desk: "default", deskDir: workspaceDir }, {});
		const detail = await handleSubagentsCommand({
			runManager: manager,
			args: "roles healthy-cli",
			channelId: "dingtalk:dm:role_probe",
			discovery,
		});
		expect(detail).toContain("- CLI 版本：2.3.4");
	});
});
