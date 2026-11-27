import { isAbsolute, relative, sep } from "node:path";
import type { Executor } from "../executor.js";
import { shellEscape } from "../shared/os.js";
import { IGNORED_DIR_SEGMENTS } from "./ignore-dirs.js";

const rgAvailability = new WeakMap<Executor, Promise<boolean>>();

export function isRgAvailable(executor: Executor): Promise<boolean> {
	let available = rgAvailability.get(executor);
	if (!available) {
		available = Promise.resolve()
			.then(() => executor.exec("command -v rg", { timeout: 2 }))
			.then(
				(result) => result.code === 0,
				() => false,
			);
		rgAvailability.set(executor, available);
	}
	return available;
}

interface SearchCommandOptions {
	mode: "content" | "files" | "count";
	pattern: string;
	target: string;
	glob?: string;
	literal?: boolean;
	caseSensitive?: boolean;
	readDeny: string[];
}

function anchoredReadDenyGlobs(entries: string[], target: string): string[] {
	if (!isAbsolute(target)) return [];
	const globs: string[] = [];
	for (const entry of entries) {
		if (/[*?[\]{}]/.test(entry) || !isAbsolute(entry)) continue;
		const rel = relative(target, entry.replace(/\/+$/, "")).split(sep).join("/");
		if (!rel || rel === "." || rel.startsWith("..") || isAbsolute(rel)) continue;
		const escaped = rel.replaceAll("\\", "\\\\");
		globs.push(`!/${escaped}/**`, `!/${escaped}`);
	}
	return globs;
}

function targetIgnoredSegments(target: string): Set<string> {
	const found = new Set<string>();
	for (const segment of target.split(/[\\/]/)) {
		if (IGNORED_DIR_SEGMENTS.has(segment)) found.add(segment);
	}
	return found;
}

function rgFlags(options: SearchCommandOptions): string[] {
	const targetIgnored = targetIgnoredSegments(options.target);
	const flags = ["--no-config", "--null", "--no-messages", "--hidden", "--color=never"];
	if (targetIgnored.size > 0) flags.push("--no-ignore");
	if (options.mode === "files") flags.push("--files-with-matches");
	else if (options.mode === "count") flags.push("--count", "--with-filename");
	else flags.push("--line-number", "--with-filename", "--no-heading", "-B1", "-A3");
	flags.push(options.caseSensitive === false ? "-i" : "-s");
	if (options.literal) flags.push("-F");

	for (const segment of IGNORED_DIR_SEGMENTS) {
		if (targetIgnored.has(segment)) continue;
		const name = segment.replaceAll("\\", "\\\\");
		flags.push("--glob", shellEscape(`!**/${name}/**`));
	}
	for (const denyGlob of anchoredReadDenyGlobs(options.readDeny, options.target)) {
		flags.push("--glob", shellEscape(denyGlob));
	}
	if (options.glob && !/[:/\\[\]{}]/.test(options.glob)) {
		// An include --glob overrides .gitignore. A file type filter keeps the ignore rules in effect.
		// Complex basename patterns are checked by the common output filter.
		flags.push("--type-add", shellEscape(`pipiclawbasename:${options.glob}`), "--type", "pipiclawbasename");
	}
	return flags;
}

function grepFlags(options: SearchCommandOptions): string[] {
	const targetIgnored = targetIgnoredSegments(options.target);
	const flags = ["--null", "-I", options.literal ? "-F" : "-E"];
	if (options.mode === "files") flags.push("-rlH");
	else flags.push("-rnH");
	if (options.mode === "content") flags.push("-B1", "-A3");
	// BSD grep's -c does not NUL-terminate its filenames. Count numbered matching lines instead.
	if (options.caseSensitive === false) flags.push("-i");
	for (const segment of IGNORED_DIR_SEGMENTS) {
		if (targetIgnored.has(segment)) continue;
		flags.push(`--exclude-dir=${segment}`);
	}
	// grep --include does not expand braces. The common basename filter handles those patterns.
	if (options.glob && !/[{}]/.test(options.glob)) flags.push(`--include=${shellEscape(options.glob)}`);
	return flags;
}

export function buildSearchCommand(useRg: boolean, options: SearchCommandOptions): string {
	const flags = useRg ? rgFlags(options) : grepFlags(options);
	return `${useRg ? "rg" : "grep"} ${flags.join(" ")} -- ${shellEscape(options.pattern)} ${shellEscape(options.target)}`;
}
