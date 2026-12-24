import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BootstrapExitError, type BootstrapIO, type BootstrapPaths } from "../src/app/home.js";
import { parseSubagentsCliArgs, runSubagentsCommand, scanBundledRoleTemplates } from "../src/app/subagents-command.js";
import { getSubAgentsDir } from "../src/subagents/discovery.js";
import { useTempDirs } from "./helpers/fixtures.js";

const createTempDir = useTempDirs("pipiclaw-subagents-cli-");

function createPaths(): BootstrapPaths {
	const appHomeDir = createTempDir();
	return {
		appName: "pipiclaw",
		appHomeDir,
		workspaceDir: join(appHomeDir, "workspace"),
		authConfigPath: join(appHomeDir, "auth.json"),
		channelConfigPath: join(appHomeDir, "channel.json"),
		modelsConfigPath: join(appHomeDir, "models.json"),
		settingsConfigPath: join(appHomeDir, "settings.json"),
		toolsConfigPath: join(appHomeDir, "tools.json"),
		securityConfigPath: join(appHomeDir, "security.json"),
		eventHistoryPath: join(appHomeDir, "state", "events", "history.jsonl"),
	};
}

function createFakeBin(dir: string, name: string): void {
	mkdirSync(dir, { recursive: true });
	const binPath = join(dir, name);
	writeFileSync(binPath, "#!/bin/sh\nexit 0\n", "utf-8");
	chmodSync(binPath, 0o755);
}

function createIO() {
	return { log: vi.fn(), error: vi.fn() } satisfies BootstrapIO;
}

describe("pipiclaw subagents CLI", () => {
	it("parses list, init, flags, help, and rejects unknown options", () => {
		expect(parseSubagentsCliArgs([])).toEqual({ kind: "list" });
		expect(parseSubagentsCliArgs(["list"])).toEqual({ kind: "list" });
		expect(parseSubagentsCliArgs(["init", "claude-main.md", "--force"])).toEqual({
			kind: "init",
			names: ["claude-main"],
			allDetected: false,
			force: true,
		});
		expect(parseSubagentsCliArgs(["init", "--all-detected"])).toEqual({
			kind: "init",
			names: [],
			allDetected: true,
			force: false,
		});
		expect(parseSubagentsCliArgs(["--help"])).toEqual({ kind: "help" });
		expect(parseSubagentsCliArgs(["bogus"])).toMatchObject({ kind: "error" });
		expect(parseSubagentsCliArgs(["init", "--unknown"])).toMatchObject({ kind: "error" });
	});

	it("scans PATH for installed external CLIs, lists active built-ins, and installs templates only after explicit confirmation", async () => {
		const paths = createPaths();
		const fakeBinDir = join(createTempDir(), "bin");
		createFakeBin(fakeBinDir, "codex");

		const scanned = scanBundledRoleTemplates({ workspaceDir: paths.workspaceDir, pathEnv: fakeBinDir });
		const codexMain = scanned.find((t) => t.name === "codex-main");
		const claudeMain = scanned.find((t) => t.name === "claude-main");
		expect(codexMain?.installedOnPath).toBe(true);
		expect(claudeMain?.installedOnPath).toBe(false);

		// `list` shows built-in roles (hiding web-scout when web is disabled) and detected external templates.
		mkdirSync(paths.appHomeDir, { recursive: true });
		writeFileSync(paths.toolsConfigPath, JSON.stringify({ tools: { web: { enabled: false } } }), "utf-8");
		const listIo = createIO();
		await runSubagentsCommand(["node", "pipiclaw", "subagents", "list"], {
			paths,
			io: listIo,
			pathEnv: fakeBinDir,
		});
		const listOut = listIo.log.mock.calls.map((args) => args.join(" ")).join("\n");
		expect(listOut).toContain("scout");
		expect(listOut).toContain("tools.web.enabled 当前为 false");
		expect(listOut).toContain("codex-main");
		expect(listOut).not.toContain("claude-main");

		// Non-interactive `init` without explicit names or `--all-detected` refuses to copy silently.
		const nonInteractiveIo = createIO();
		await expect(
			runSubagentsCommand(["node", "pipiclaw", "subagents", "init"], {
				paths,
				io: nonInteractiveIo,
				pathEnv: fakeBinDir,
				interactive: false,
			}),
		).rejects.toBeInstanceOf(BootstrapExitError);
		expect(existsSync(join(getSubAgentsDir(paths.workspaceDir), "codex-main.md"))).toBe(false);

		// Interactive `init` displays permission warning and installs only the selected template.
		const interactiveIo = createIO();
		await runSubagentsCommand(["node", "pipiclaw", "subagents", "init"], {
			paths,
			io: interactiveIo,
			pathEnv: fakeBinDir,
			interactive: true,
			promptSelection: async () => "1",
		});
		const interactiveOut = interactiveIo.log.mock.calls.map((args) => args.join(" ")).join("\n");
		expect(interactiveOut).toContain("security.json");
		const installedFiles = scanned.filter((t) => t.runtime === "external" && t.installedOnPath);
		const firstTarget = join(getSubAgentsDir(paths.workspaceDir), installedFiles[0]!.fileName);
		expect(existsSync(firstTarget)).toBe(true);

		// Re-running without `--force` preserves custom edits; `--force` overwrites.
		writeFileSync(firstTarget, "# custom-override\n", "utf-8");
		await runSubagentsCommand(["node", "pipiclaw", "subagents", "init", installedFiles[0]!.name], {
			paths,
			io: createIO(),
			pathEnv: fakeBinDir,
		});
		expect(readFileSync(firstTarget, "utf-8")).toBe("# custom-override\n");

		await runSubagentsCommand(["node", "pipiclaw", "subagents", "init", installedFiles[0]!.name, "--force"], {
			paths,
			io: createIO(),
			pathEnv: fakeBinDir,
		});
		expect(readFileSync(firstTarget, "utf-8")).toContain(`name: ${installedFiles[0]!.name}`);
	});
});
