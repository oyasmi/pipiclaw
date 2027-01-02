import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { PLAYBOOKS_DIR } from "../paths.js";

const DEFAULT_ORDER = 100;
/** A catalog entry is a single trigger, not a summary; longer descriptions are clipped in the prompt. */
export const MAX_PLAYBOOK_DESCRIPTION_CHARS = 100;
const KNOWN_TASK_MODES = new Set(["standard", "optimize", "compete", "evolve"]);

export interface RuntimePlaybookMetadata {
	name: string;
	description: string;
	filename: string;
	path: string;
	/**
	 * Listed only when at least one of these tools is registered — any-of, not all-of:
	 * a guide spanning user-provided tools can leave this empty so it remains discoverable.
	 * (Prompt sections gate the other way: see `requiresAllTools` in agent/prompt/types.ts.)
	 */
	requiresAnyTool: string[];
	/**
	 * Optional task-session mode filter (`task-modes:` in frontmatter). Applied only when selecting
	 * playbooks for a task session whose mode is known; chat sessions still gate by tools alone so
	 * mode guides stay discoverable before `task_create`.
	 */
	taskModes?: string[];
	/** Ascending catalog position. Values must be unique non-negative integers. */
	order: number;
}

function parseList(value: string | undefined): string[] {
	if (!value) return [];
	return value
		.split(",")
		.map((item) => item.trim())
		.filter(Boolean);
}

function parseFrontmatter(
	content: string,
	filename: string,
	knownToolNames: ReadonlySet<string>,
): Omit<RuntimePlaybookMetadata, "filename" | "path"> {
	const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
	if (!match) throw new Error(`Runtime playbook ${filename} has no YAML frontmatter.`);

	const fields = new Map<string, string>();
	for (const line of match[1]?.split(/\r?\n/) ?? []) {
		const separator = line.indexOf(":");
		if (separator < 0) continue;
		const key = line.slice(0, separator).trim();
		let value = line.slice(separator + 1).trim();
		if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
			value = value.slice(1, -1);
		}
		fields.set(key, value);
	}

	const name = fields.get("name")?.trim();
	const description = fields.get("description")?.trim();
	if (!name || !description) {
		throw new Error(`Runtime playbook ${filename} requires non-empty name and description metadata.`);
	}
	if (`${name}.md` !== filename) {
		throw new Error(`Runtime playbook ${filename} metadata name must be "${basename(filename, ".md")}".`);
	}

	// Authored metadata is validated, never silently ignored: a typo in a tool name would
	// otherwise drop the playbook from the catalog with no signal anywhere.
	const requiresAnyTool = parseList(fields.get("requires-tools"));
	for (const tool of requiresAnyTool) {
		if (!knownToolNames.has(tool)) {
			throw new Error(`Runtime playbook ${filename} requires unknown tool "${tool}".`);
		}
	}

	const taskModes = parseList(fields.get("task-modes"));
	for (const mode of taskModes) {
		if (!KNOWN_TASK_MODES.has(mode)) {
			throw new Error(`Runtime playbook ${filename} specifies unknown task mode "${mode}".`);
		}
	}

	if (fields.has("priority")) {
		throw new Error(`Runtime playbook ${filename} uses unsupported metadata "priority"; rename it to "order".`);
	}
	const orderField = fields.get("order");
	const order = orderField === undefined ? DEFAULT_ORDER : orderField === "" ? Number.NaN : Number(orderField);
	if (!Number.isInteger(order) || order < 0) {
		throw new Error(
			`Runtime playbook ${filename} order must be a non-negative integer; received "${orderField ?? DEFAULT_ORDER}".`,
		);
	}

	return { name, description, requiresAnyTool, ...(taskModes.length > 0 ? { taskModes } : {}), order };
}

interface RawPlaybookFile {
	filename: string;
	path: string;
	content: string;
}

/** Bundled playbooks are read-only at runtime; cache raw disk reads to avoid repeated sync I/O. */
let bundledPlaybookFilesCache: readonly RawPlaybookFile[] | null = null;

function readPlaybookFiles(directory: string): readonly RawPlaybookFile[] {
	if (directory === PLAYBOOKS_DIR && bundledPlaybookFilesCache !== null) {
		return bundledPlaybookFilesCache;
	}
	const files = readdirSync(directory)
		.filter((filename) => filename.endsWith(".md"))
		.sort()
		.map((filename) => {
			const path = join(directory, filename);
			return { filename, path, content: readFileSync(path, "utf-8") };
		});
	if (directory === PLAYBOOKS_DIR) {
		bundledPlaybookFilesCache = files;
	}
	return files;
}

/**
 * Parse the bundled files once. Only catalog metadata enters the prompt until the agent reads a guide.
 * `knownToolNames` is the caller's tool registry: a `requires-tools` entry outside it is a typo
 * and throws (the registry lives above this module, so it is passed in).
 */
export function loadRuntimePlaybookCatalog(
	knownToolNames: ReadonlySet<string>,
	directory = PLAYBOOKS_DIR,
): RuntimePlaybookMetadata[] {
	const catalog = readPlaybookFiles(directory).map(({ filename, path, content }) => ({
		...parseFrontmatter(content, filename, knownToolNames),
		filename,
		path,
	}));

	const orderOwners = new Map<number, string>();
	for (const playbook of catalog) {
		const owner = orderOwners.get(playbook.order);
		if (owner) {
			throw new Error(
				`Runtime playbooks ${owner} and ${playbook.filename} use duplicate order ${playbook.order}; assign each playbook a unique order.`,
			);
		}
		orderOwners.set(playbook.order, playbook.filename);
	}

	return catalog.sort((a, b) => a.order - b.order || a.filename.localeCompare(b.filename));
}

/**
 * Drop playbooks whose mechanism is unreachable with the current tool set: the task
 * playbooks are pure noise for a runtime with the task_* tools switched off. Inside a task
 * session (`options.taskMode`), also omit mode-specific playbooks that do not apply to this mode.
 */
export function selectRuntimePlaybooks(
	catalog: RuntimePlaybookMetadata[],
	toolNames: readonly string[],
	options?: { taskMode?: string },
): RuntimePlaybookMetadata[] {
	const tools = new Set(toolNames);
	const taskMode = options?.taskMode;
	return catalog.filter((playbook) => {
		if (playbook.requiresAnyTool.length > 0 && !playbook.requiresAnyTool.some((tool) => tools.has(tool))) {
			return false;
		}
		if (taskMode && playbook.taskModes && playbook.taskModes.length > 0) {
			return playbook.taskModes.includes(taskMode);
		}
		return true;
	});
}

/**
 * The always-loaded catalog. It shows the real absolute PLAYBOOKS_DIR once at the
 * top so the model can `read` a guide without guessing the install path;
 * each entry is filename + one short trigger, never the body.
 */
export function renderPlaybookCatalog(playbooks: RuntimePlaybookMetadata[]): string {
	const entries = playbooks.map((playbook) => {
		const description =
			playbook.description.length > MAX_PLAYBOOK_DESCRIPTION_CHARS
				? `${playbook.description.slice(0, MAX_PLAYBOOK_DESCRIPTION_CHARS - 1)}…`
				: playbook.description;
		return `- ${playbook.filename} — ${description}`;
	});
	return [
		"Guide directory (join filenames or relative .md links inside guides with this path for `read`):",
		PLAYBOOKS_DIR,
		"",
		...entries,
	].join("\n");
}
