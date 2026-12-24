/**
 * `pipiclaw subagents list|init`: inspect active roles (built-in + workspace), detect installed
 * external Coding CLIs on `PATH`, and install bundled external role templates into
 * `workspace/sub-agents/` ONLY after explicit operator confirmation.
 */
import {
	accessSync,
	copyFileSync,
	existsSync,
	constants as fsConstants,
	mkdirSync,
	readdirSync,
	readFileSync,
} from "node:fs";
import { join, delimiter as pathDelimiter } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { loadToolsConfig } from "../config/tools.js";
import { SUBAGENT_EXAMPLES_DIR } from "../paths.js";
import { splitShellWords } from "../shared/shell-words.js";
import { discoverSubAgents, getSubAgentsDir, readOptionalTrimmedString } from "../subagents/discovery.js";
import {
	BootstrapExitError,
	type BootstrapIO,
	type BootstrapPaths,
	bootstrapAppHome,
	DEFAULT_BOOTSTRAP_PATHS,
} from "./home.js";

export interface BundledRoleTemplate {
	name: string;
	fileName: string;
	filePath: string;
	description: string;
	runtime: "internal" | "external";
	harness?: string;
	command?: string;
	executable?: string;
	model?: string;
	mutates: string;
	installedOnPath: boolean;
	alreadyInWorkspace: boolean;
}

export interface SubagentsCliOptions {
	paths?: BootstrapPaths;
	io?: BootstrapIO;
	examplesDir?: string;
	pathEnv?: string;
	interactive?: boolean;
	promptSelection?: (question: string) => Promise<string>;
}

type ParsedSubagentsCli =
	| { kind: "help" }
	| { kind: "list" }
	| { kind: "init"; names: string[]; allDetected: boolean; force: boolean }
	| { kind: "error"; message: string };

export function parseSubagentsCliArgs(args: string[]): ParsedSubagentsCli {
	const [subcommand, ...rest] = args;
	if (!subcommand || subcommand === "list") {
		if (rest.includes("--help") || rest.includes("-h")) return { kind: "help" };
		if (rest.length > 0) return { kind: "error", message: `未知参数：${rest[0]}` };
		return { kind: "list" };
	}
	if (subcommand === "--help" || subcommand === "-h") {
		return { kind: "help" };
	}
	if (subcommand === "init") {
		const names: string[] = [];
		let allDetected = false;
		let force = false;
		for (const arg of rest) {
			if (arg === "--help" || arg === "-h") return { kind: "help" };
			if (arg === "--all-detected") {
				allDetected = true;
			} else if (arg === "--force") {
				force = true;
			} else if (arg.startsWith("-")) {
				return { kind: "error", message: `未知选项：${arg}` };
			} else {
				names.push(arg.replace(/\.md$/i, ""));
			}
		}
		return { kind: "init", names, allDetected, force };
	}
	return { kind: "error", message: `未知子命令：${subcommand}` };
}

function isExecutableOnPath(binary: string, pathEnv: string | undefined): boolean {
	if (!binary) return false;
	const dirs = (pathEnv ?? "").split(pathDelimiter).filter(Boolean);
	const extensions = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
	for (const dir of dirs) {
		for (const ext of extensions) {
			const candidate = join(dir, `${binary}${ext}`);
			if (!existsSync(candidate)) continue;
			if (process.platform === "win32") return true;
			try {
				accessSync(candidate, fsConstants.X_OK);
				return true;
			} catch {
				// Not executable; keep scanning PATH.
			}
		}
	}
	return false;
}

export function scanBundledRoleTemplates(options: {
	examplesDir?: string;
	workspaceDir: string;
	pathEnv?: string;
}): BundledRoleTemplate[] {
	const examplesDir = options.examplesDir ?? SUBAGENT_EXAMPLES_DIR;
	if (!existsSync(examplesDir)) return [];

	const workspaceRolesDir = getSubAgentsDir(options.workspaceDir);
	const files = readdirSync(examplesDir)
		.filter((name) => name.endsWith(".md") && name.toLowerCase() !== "readme.md")
		.sort((a, b) => a.localeCompare(b));

	const templates: BundledRoleTemplate[] = [];
	for (const fileName of files) {
		const filePath = join(examplesDir, fileName);
		const content = readFileSync(filePath, "utf-8");
		const { frontmatter } = parseFrontmatter<Record<string, unknown>>(content);
		const name = readOptionalTrimmedString(frontmatter.name) ?? fileName.replace(/\.md$/i, "");
		const description = readOptionalTrimmedString(frontmatter.description) ?? "";
		const runtime = readOptionalTrimmedString(frontmatter.runtime) === "external" ? "external" : "internal";
		const harness = readOptionalTrimmedString(frontmatter.harness);
		const command = readOptionalTrimmedString(frontmatter.command);
		const executable = command ? splitShellWords(command)[0] : undefined;
		const model = readOptionalTrimmedString(frontmatter.model);
		const mutates = readOptionalTrimmedString(frontmatter.mutates) ?? (runtime === "external" ? "write" : "read");
		templates.push({
			name,
			fileName,
			filePath,
			description,
			runtime,
			harness,
			command,
			executable,
			model,
			mutates,
			installedOnPath: runtime === "external" && executable ? isExecutableOnPath(executable, options.pathEnv) : true,
			alreadyInWorkspace: existsSync(join(workspaceRolesDir, fileName)),
		});
	}
	return templates;
}

function printSubagentsHelp(appName: string, io: BootstrapIO): void {
	io.log(`用法：${appName} subagents <list|init> [options]`);
	io.log("");
	io.log("查看内置/工作区委派角色，或探测本机已安装的外部 Coding CLI 并按需启用角色模板。");
	io.log("");
	io.log("子命令：");
	io.log("  list                          查看当前生效角色与本机检测到的外部 CLI 模板");
	io.log("  init [角色名...]              显式确认后将外部 CLI 角色模板复制到 workspace/sub-agents/");
	io.log("");
	io.log("init 选项：");
	io.log("  --all-detected                直接启用所有已在本机 PATH 探测到的外部 CLI 模板");
	io.log("  --force                       覆盖工作区中已存在的同名角色文件");
}

function formatTemplateSummary(template: BundledRoleTemplate): string {
	const meta = [
		template.harness ?? template.runtime,
		`mutates: ${template.mutates}`,
		...(template.model ? [`model: ${template.model}`] : []),
	].join(" · ");
	const state = template.alreadyInWorkspace ? " [已安装]" : "";
	const cmd = template.command ? `\n     command: ${template.command}` : "";
	return `${template.name} (${meta})${state}\n     ${template.description}${cmd}`;
}

function parseSelectionIndices(raw: string, max: number): number[] | null {
	const trimmed = raw.trim().toLowerCase();
	if (!trimmed) return [];
	if (trimmed === "all" || trimmed === "*") {
		return Array.from({ length: max }, (_, idx) => idx);
	}
	const indices = new Set<number>();
	for (const part of trimmed.split(/[,\s]+/).filter(Boolean)) {
		const num = Number.parseInt(part, 10);
		if (!Number.isInteger(num) || String(num) !== part || num < 1 || num > max) {
			return null;
		}
		indices.add(num - 1);
	}
	return [...indices].sort((a, b) => a - b);
}

async function promptLineOnTty(question: string): Promise<string> {
	const rl = createInterface({ input: process.stdin, output: process.stderr });
	try {
		return await rl.question(question);
	} finally {
		rl.close();
	}
}

export async function runSubagentsCommand(argv: string[], options: SubagentsCliOptions = {}): Promise<void> {
	const paths = options.paths ?? DEFAULT_BOOTSTRAP_PATHS;
	const io = options.io ?? console;
	const pathEnv = options.pathEnv ?? process.env.PATH;
	const parsed = parseSubagentsCliArgs(argv.slice(3));

	if (parsed.kind === "help") {
		printSubagentsHelp(paths.appName, io);
		return;
	}
	if (parsed.kind === "error") {
		io.error(parsed.message);
		io.error(`运行 \`${paths.appName} subagents --help\` 查看用法。`);
		throw new BootstrapExitError(1);
	}

	const webEnabled = loadToolsConfig(paths.appHomeDir).tools.web.enabled;
	const discovery = discoverSubAgents(paths.workspaceDir, [], { webEnabled });
	const templates = scanBundledRoleTemplates({
		examplesDir: options.examplesDir,
		workspaceDir: paths.workspaceDir,
		pathEnv,
	});
	const externalTemplates = templates.filter((item) => item.runtime === "external");
	const detectedExternal = externalTemplates.filter((item) => item.installedOnPath);

	if (parsed.kind === "list") {
		io.log(`委派角色目录：${discovery.directory}`);
		io.log("");
		io.log("当前生效角色：");
		for (const agent of discovery.agents) {
			const origin = agent.builtin
				? "内置默认"
				: agent.runtime === "external"
					? `外部/${agent.harness}`
					: "工作区内置";
			const mutates = agent.mutates ?? "read";
			const status = agent.unavailable ? `（⚠️ 不可用：${agent.unavailable}）` : "";
			io.log(`  - ${agent.name} [${origin} · ${mutates}] — ${agent.description}${status}`);
		}
		if (!webEnabled) {
			io.log("  （提示：tools.web.enabled 当前为 false，内置 web-scout 已自动隐藏）");
		}
		io.log("");
		if (detectedExternal.length > 0) {
			io.log(`本机已探测到 ${detectedExternal.length} 个可启用的外部 CLI 角色模板：`);
			for (const template of detectedExternal) {
				io.log(`  - ${formatTemplateSummary(template)}`);
			}
			io.log("");
			io.log(
				`运行 \`${paths.appName} subagents init\` 交互式选择启用，或指定名称如 \`${paths.appName} subagents init ${detectedExternal[0]!.name}\`。`,
			);
		} else {
			io.log("本机 PATH 未探测到已安装的外部 Coding CLI（支持 claude / codex / agent / agy / pi）。");
		}
		return;
	}

	// `init`
	let chosen: BundledRoleTemplate[] = [];
	if (parsed.names.length > 0) {
		const byName = new Map(templates.map((template) => [template.name, template]));
		const unknown = parsed.names.filter((name) => !byName.has(name));
		if (unknown.length > 0) {
			io.error(`未找到角色模板：${unknown.join("、")}`);
			io.error(`可用模板：${templates.map((t) => t.name).join(", ")}`);
			throw new BootstrapExitError(1);
		}
		chosen = parsed.names.map((name) => byName.get(name)!);
	} else if (parsed.allDetected) {
		chosen = detectedExternal;
		if (chosen.length === 0) {
			io.log("本机 PATH 未探测到任何可启用的外部 Coding CLI 模板，未写入文件。");
			return;
		}
	} else {
		if (detectedExternal.length === 0) {
			io.log("本机 PATH 未探测到已安装的外部 Coding CLI（支持 claude / codex / agent / agy / pi）。");
			io.log(`内置角色 scout${webEnabled ? " 与 web-scout" : ""} 已默认就绪，无需额外安装。`);
			return;
		}
		const interactive =
			options.interactive ?? (io === console && process.stdin.isTTY === true && process.stderr.isTTY === true);
		io.log("⚠️  外部 Coding CLI 角色作为独立宿主机进程运行，不经过 Pipiclaw 的安全守卫（config.jsonc → security）；");
		io.log("    其真实权限由下方 command 中的参数（如 --dangerously-skip-permissions / --sandbox）与系统账号决定。");
		io.log("");
		io.log("本机探测到以下外部 CLI 角色模板：");
		detectedExternal.forEach((template, idx) => {
			io.log(`  [${idx + 1}] ${formatTemplateSummary(template)}`);
		});
		io.log("");
		if (!interactive && !options.promptSelection) {
			io.error(
				`当前非交互终端，未自动启用任何外部角色。请显式传入名称（如 \`${paths.appName} subagents init ${detectedExternal[0]!.name}\`）或 \`--all-detected\`。`,
			);
			throw new BootstrapExitError(1);
		}
		const answer = await (options.promptSelection ?? promptLineOnTty)(
			"请输入要启用的编号（逗号分隔，如 1,3；输入 all 全部启用；直接回车取消）：",
		);
		const indices = parseSelectionIndices(answer, detectedExternal.length);
		if (indices === null) {
			io.error(`无效选择：${answer.trim()}（请输入 1-${detectedExternal.length} 之间的编号或 all）。`);
			throw new BootstrapExitError(1);
		}
		if (indices.length === 0) {
			io.log("已取消，未写入任何角色文件。");
			return;
		}
		chosen = indices.map((idx) => detectedExternal[idx]!);
	}

	bootstrapAppHome(paths);
	const targetDir = getSubAgentsDir(paths.workspaceDir);
	mkdirSync(targetDir, { recursive: true });

	const installed: string[] = [];
	const skipped: string[] = [];
	for (const template of chosen) {
		const dest = join(targetDir, template.fileName);
		if (existsSync(dest) && !parsed.force) {
			skipped.push(template.name);
			continue;
		}
		copyFileSync(template.filePath, dest);
		installed.push(`${template.name} (${template.mutates}${template.command ? `: ${template.command}` : ""})`);
	}

	if (installed.length > 0) {
		io.log(`已启用以下角色（写入 ${targetDir}）：`);
		for (const line of installed) {
			io.log(`  - ${line}`);
		}
		io.log("角色目录支持实时发现；在已有会话中发送 `/reload` 即可刷新系统提示中的角色目录。");
	}
	if (skipped.length > 0) {
		io.log(`已跳过工作区中已存在的同名角色：${skipped.join("、")}（如需覆盖请加 --force）。`);
	}
}
