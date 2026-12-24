/**
 * Default-allow blacklist command guard.
 *
 * All ordinary shell commands and control flow are allowed by default; only explicit
 * catastrophic operations (root/home/cwd recursive deletion, disk erasure, machine poweroff,
 * PID 1 kill, system account/setuid tampering, reverse shells, obfuscated decode-to-shell
 * pipes, privileged container escape) and user-configured `additionalDenyPatterns` are blocked.
 */
import { basename } from "node:path";
import { type ScannedCommand, scanShell, shellCommands } from "./shell-parse.js";
import type { CommandGuardResult, SecurityConfig } from "./types.js";

interface ParsedCommand {
	command: string;
	args: string[];
	normalized: string;
	hasRedirect: boolean;
}

interface CommandRuleMatch {
	category: string;
	rule: string;
	reason: string;
	matchedText: string;
}

const SHELL_COMMANDS = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh"]);

// Transparent wrappers whose inner command is inspected fail-open (unknown flags are skipped
// rather than rejected). `sudo` itself is allowed; wrapping ensures `sudo rm -rf /` still trips
// the destructive-file-op rule.
const WRAPPER_COMMANDS = new Set([
	"sudo",
	"xargs",
	"env",
	"time",
	"nice",
	"ionice",
	"nohup",
	"timeout",
	"stdbuf",
	"setsid",
	"chrt",
	"parallel",
	"command",
	"builtin",
	"exec",
]);

// Known wrapper options that consume the immediately following argument token so option values
// are not mistaken for the wrapped executable. Unknown options are simply skipped fail-open.
const WRAPPER_VALUE_OPTIONS: Record<string, Set<string>> = {
	sudo: new Set([
		"-u",
		"--user",
		"-g",
		"--group",
		"-C",
		"--close-from",
		"-h",
		"--host",
		"-p",
		"--prompt",
		"-r",
		"--role",
		"-t",
		"--type",
		"-U",
		"--other-user",
		"-D",
		"--chdir",
	]),
	env: new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]),
	time: new Set(["-f", "--format", "-o", "--output"]),
	nice: new Set(["-n", "--adjustment"]),
	ionice: new Set(["-c", "--class", "-n", "--classdata", "-p", "-P", "-u"]),
	timeout: new Set(["-s", "--signal", "-k", "--kill-after"]),
	stdbuf: new Set(["-i", "-o", "-e", "--input", "--output", "--error"]),
	chrt: new Set(["-T", "-P", "-D"]),
	xargs: new Set([
		"-n",
		"--max-args",
		"-P",
		"--max-procs",
		"-I",
		"--replace",
		"-d",
		"--delimiter",
		"-s",
		"--max-chars",
		"-L",
		"--max-lines",
		"-E",
		"--eof",
		"-a",
		"--arg-file",
	]),
	parallel: new Set(["-j", "--jobs", "-I", "--replace", "--colsep", "-a", "--arg-file"]),
};

const MAX_GUARD_DEPTH = 6;

const BRACED_HOME = `$${"{HOME}"}`;

const CATASTROPHIC_RM_TARGETS = new Set([
	"/",
	"/*",
	"~",
	"~/*",
	"$HOME",
	"$HOME/*",
	BRACED_HOME,
	`${BRACED_HOME}/*`,
	".",
	"./*",
	"..",
	"../*",
	"*",
]);

const CATASTROPHIC_FIND_ROOTS = new Set(["/", "/*", "~", "$HOME", BRACED_HOME]);

const FIND_VALUE_PREDICATES = new Set([
	"-name",
	"-iname",
	"-path",
	"-ipath",
	"-wholename",
	"-iwholename",
	"-regex",
	"-iregex",
	"-type",
	"-xtype",
	"-size",
	"-perm",
	"-user",
	"-group",
	"-uid",
	"-gid",
	"-links",
	"-inum",
	"-mtime",
	"-mmin",
	"-ctime",
	"-cmin",
	"-atime",
	"-amin",
	"-newer",
	"-anewer",
	"-cnewer",
	"-printf",
	"-fprint",
	"-fprint0",
	"-fls",
	"-maxdepth",
	"-mindepth",
	"-regextype",
	"-files0-from",
]);

function parsedFromWords(words: string[], hasRedirect = false): ParsedCommand | null {
	if (words.length === 0) return null;
	const normalizedCommand = basename(words[0]).toLowerCase();
	const args = words.slice(1);
	return {
		command: normalizedCommand,
		args,
		normalized: [normalizedCommand, ...args].join(" ").trim(),
		hasRedirect,
	};
}

function parseShellWords(command: string): string[] {
	return shellCommands(command)[0] ?? [];
}

function splitCommandChain(command: string): string[] {
	return shellCommands(command).map((words) => words.join(" "));
}

function parseCommand(command: string): ParsedCommand | null {
	return parsedFromWords(parseShellWords(command));
}

function normalizePathTarget(raw: string): string {
	const collapsed = raw.replace(/\/+/g, "/");
	if (collapsed === "/") return "/";
	return collapsed.endsWith("/") ? collapsed.slice(0, -1) : collapsed;
}

function hasRecursiveFlag(args: string[]): boolean {
	for (const arg of args) {
		if (arg === "--") break;
		if (arg === "--recursive" || /^-[^-]*[rR]/.test(arg)) return true;
	}
	return false;
}

function rmTargets(args: string[]): string[] {
	const targets: string[] = [];
	let afterDashDash = false;
	for (const arg of args) {
		if (!afterDashDash && arg === "--") {
			afterDashDash = true;
			continue;
		}
		if (!afterDashDash && arg.startsWith("-") && arg.length > 1) continue;
		targets.push(arg);
	}
	return targets;
}

function hasCatastrophicRmTarget(args: string[]): boolean {
	return rmTargets(args).some((target) => CATASTROPHIC_RM_TARGETS.has(normalizePathTarget(target)));
}

function inspectFind(parsed: ParsedCommand): { roots: string[]; commands: string[][]; deletes: boolean } {
	const result = { roots: [] as string[], commands: [] as string[][], deletes: false };
	if (parsed.command !== "find") return result;

	let readingRoots = true;
	for (let i = 0; i < parsed.args.length; i++) {
		const arg = parsed.args[i];
		if (readingRoots) {
			if (
				arg === "-H" ||
				arg === "-L" ||
				arg === "-P" ||
				arg === "-O0" ||
				arg === "-O1" ||
				arg === "-O2" ||
				arg === "-O3"
			) {
				continue;
			}
			if (arg === "-D" || arg === "-f") {
				i++;
				continue;
			}
			if (arg.startsWith("-") || arg === "(" || arg === "!") {
				readingRoots = false;
			} else {
				result.roots.push(arg);
				continue;
			}
		}

		if (FIND_VALUE_PREDICATES.has(arg) || /^-newer[acmBt][acmBt]$/.test(arg)) {
			i++;
			continue;
		}
		if (arg === "-fprintf") {
			i += 2;
			continue;
		}
		if (arg === "-delete") {
			result.deletes = true;
			continue;
		}
		if (arg === "-exec" || arg === "-execdir" || arg === "-ok" || arg === "-okdir") {
			const words: string[] = [];
			while (++i < parsed.args.length && parsed.args[i] !== ";" && parsed.args[i] !== "+") {
				words.push(parsed.args[i]);
			}
			if (words.length > 0) result.commands.push(words);
		}
	}
	return result;
}

function extractShellScripts(parsed: ParsedCommand): string[] {
	if (!SHELL_COMMANDS.has(parsed.command)) return [];
	for (let i = 0; i < parsed.args.length; i++) {
		const arg = parsed.args[i];
		if (arg === "--") break;
		if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg)) {
			return parsed.args[i + 1] !== undefined ? [parsed.args[i + 1]] : [];
		}
		if (!arg.startsWith("-")) break;
	}
	return [];
}

function extractWrapperCandidates(parsed: ParsedCommand): { wordLists: string[][]; scripts: string[] } {
	const out = { wordLists: [] as string[][], scripts: [] as string[] };
	if (!WRAPPER_COMMANDS.has(parsed.command)) return out;

	const valueOpts = WRAPPER_VALUE_OPTIONS[parsed.command];
	let i = 0;
	while (i < parsed.args.length) {
		const arg = parsed.args[i];
		if (arg === "--") {
			i++;
			break;
		}
		if (parsed.command === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) {
			i++;
			continue;
		}
		if (parsed.command === "env" && (arg === "-S" || arg === "--split-string")) {
			if (parsed.args[i + 1]) out.scripts.push(parsed.args[i + 1]);
			return out;
		}
		if (!arg.startsWith("-")) break;
		if (valueOpts?.has(arg)) {
			i += 2;
			continue;
		}
		i++;
	}

	// `timeout <duration> <cmd...>` and `chrt <prio> <cmd...>` have one positional parameter before the command.
	if (
		(parsed.command === "timeout" && i < parsed.args.length && /^\d+(?:\.\d+)?[smhd]?$/.test(parsed.args[i])) ||
		(parsed.command === "chrt" && i < parsed.args.length && /^\d+$/.test(parsed.args[i]))
	) {
		i++;
	}
	if (i >= parsed.args.length) return out;

	const rest = parsed.args.slice(i);
	if (parsed.command === "parallel") {
		const boundary = rest.findIndex((word) => word === ":::" || word === "::::");
		const template = boundary < 0 ? rest : rest.slice(0, boundary);
		if (template.length === 1 && /[;&|`$()<>]/.test(template[0])) {
			out.scripts.push(template[0]);
		} else if (template.length > 0) {
			out.wordLists.push(template);
		}
		return out;
	}

	out.wordLists.push(rest);
	return out;
}

// An allow pattern exempts an atom only when it matches that atom's command
// line from the start at a word boundary (exact, or a `pattern + space` prefix).
function atomAllowed(atomNormalized: string, allowPatterns: string[]): boolean {
	return allowPatterns.some((pattern) => {
		const trimmed = pattern.trim();
		if (!trimmed) return false;
		return atomNormalized === trimmed || atomNormalized.startsWith(`${trimmed} `);
	});
}

function isKillSigkillPid1(args: string[]): boolean {
	let isSigkill = false;
	const targets: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "-9" || arg === "-KILL" || arg === "-SIGKILL") {
			isSigkill = true;
			continue;
		}
		if (arg === "-s" || arg === "--signal") {
			const sig = (args[++i] ?? "").toUpperCase();
			if (sig === "9" || sig === "KILL" || sig === "SIGKILL") isSigkill = true;
			continue;
		}
		if (arg === "--") {
			targets.push(...args.slice(i + 1));
			break;
		}
		if (!arg.startsWith("-") || arg === "-1") targets.push(arg);
	}
	return isSigkill && targets.some((t) => t === "1" || t === "-1");
}

interface CompiledDenyPattern {
	pattern: string;
	regex: RegExp;
}

const denyPatternCache = new WeakMap<string[], CompiledDenyPattern[]>();

function compileDenyPatterns(patterns: string[]): CompiledDenyPattern[] {
	const cached = denyPatternCache.get(patterns);
	if (cached) return cached;
	const compiled: CompiledDenyPattern[] = [];
	for (const pattern of patterns) {
		try {
			compiled.push({ pattern, regex: new RegExp(pattern, "i") });
		} catch {
			// Ignore invalid user patterns.
		}
	}
	denyPatternCache.set(patterns, compiled);
	return compiled;
}

function matchRule(parsed: ParsedCommand, config: SecurityConfig["commandGuard"]): CommandRuleMatch | null {
	const normalized = parsed.normalized;

	// 1. Catastrophic disk / root / home / cwd erasure
	if (parsed.command === "rm" && hasRecursiveFlag(parsed.args) && hasCatastrophicRmTarget(parsed.args)) {
		return {
			category: "destructive-file-op",
			rule: "rm-catastrophic-target",
			reason: "Recursive deletion targeting root, home, or current/parent directory is not allowed",
			matchedText: normalized,
		};
	}

	if (parsed.command === "find") {
		const find = inspectFind(parsed);
		const catastrophicRoot = find.roots.some((root) => CATASTROPHIC_FIND_ROOTS.has(normalizePathTarget(root)));
		const runsRm = find.commands.some((words) => basename(words[0]).toLowerCase() === "rm");
		if (catastrophicRoot && (find.deletes || runsRm)) {
			return {
				category: "destructive-file-op",
				rule: "find-catastrophic-delete",
				reason: "Destructive find rooted at system or home directory is not allowed",
				matchedText: normalized,
			};
		}
	}

	if (
		parsed.command === "shred" ||
		parsed.command === "wipefs" ||
		parsed.command === "mkfs" ||
		parsed.command.startsWith("mkfs.")
	) {
		return {
			category: "destructive-file-op",
			rule: parsed.command,
			reason: "Irreversible disk or file erasure commands are not allowed",
			matchedText: normalized,
		};
	}

	if (
		parsed.command === "dd" &&
		parsed.args.some((arg) => /^of=\/dev\/(?:sd|nvme|hd|vd|disk|xvd|mmcblk)/i.test(arg))
	) {
		return {
			category: "destructive-file-op",
			rule: "dd-raw-device",
			reason: "Writing directly to a raw block device is not allowed",
			matchedText: normalized,
		};
	}

	// 2. Host power control & PID 1 kill
	if (
		parsed.command === "shutdown" ||
		parsed.command === "reboot" ||
		parsed.command === "halt" ||
		parsed.command === "poweroff" ||
		(parsed.command === "init" && (parsed.args[0] === "0" || parsed.args[0] === "6"))
	) {
		return {
			category: "system-manipulation",
			rule: parsed.command,
			reason: "System power control commands are not allowed",
			matchedText: normalized,
		};
	}

	if (parsed.command === "kill" && isKillSigkillPid1(parsed.args)) {
		return {
			category: "process-manipulation",
			rule: "kill-init",
			reason: "Killing PID 1 or all processes is not allowed",
			matchedText: normalized,
		};
	}

	// 3. System account / setuid mutation (sudo is intentionally allowed)
	if (
		(parsed.command === "su" && parsed.args.some((arg) => arg === "root")) ||
		parsed.command === "passwd" ||
		parsed.command === "visudo" ||
		parsed.command === "setcap" ||
		(parsed.command === "chmod" && parsed.args.some((arg) => arg.includes("+s"))) ||
		(parsed.command === "chown" &&
			parsed.args.some((arg) => arg === "root" || arg.startsWith("root:") || arg.startsWith("root.")))
	) {
		return {
			category: "privilege-escalation",
			rule: parsed.command,
			reason: "System account and setuid mutation commands are not allowed",
			matchedText: normalized,
		};
	}

	// 4. Reverse shells & privileged container escape
	if (
		(parsed.command === "bash" || parsed.command === "sh") &&
		parsed.args.includes("-i") &&
		(parsed.hasRedirect || parsed.args.some((arg) => /[>&]/.test(arg) || /\/dev\/(?:tcp|udp)\//.test(arg)))
	) {
		return {
			category: "network-abuse",
			rule: "interactive-shell-redirect",
			reason: "Interactive reverse shell redirection is not allowed",
			matchedText: normalized,
		};
	}

	if (
		parsed.command === "nsenter" ||
		(parsed.command === "docker" &&
			(parsed.args[0] === "run" || parsed.args[0] === "exec") &&
			parsed.args.includes("--privileged"))
	) {
		return {
			category: "container-escape",
			rule: parsed.command,
			reason: "Container escape and privileged container commands are not allowed",
			matchedText: normalized,
		};
	}

	// 5. User-configured deny patterns
	for (const { pattern, regex } of compileDenyPatterns(config.additionalDenyPatterns)) {
		if (regex.test(normalized)) {
			return {
				category: "configured-command-deny",
				rule: pattern,
				reason: "Command matched a configured deny pattern",
				matchedText: normalized,
			};
		}
	}

	return null;
}

function inspectParsed(
	parsed: ParsedCommand,
	config: SecurityConfig["commandGuard"],
	depth: number,
): CommandRuleMatch | null {
	const direct = atomAllowed(parsed.normalized, config.allowPatterns) ? null : matchRule(parsed, config);
	if (direct) return direct;

	if (depth >= MAX_GUARD_DEPTH) return null;

	for (const script of extractShellScripts(parsed)) {
		const nested = evaluateCommand(script, config, depth + 1);
		if (nested) return nested;
	}

	const wrappers = extractWrapperCandidates(parsed);
	for (const script of wrappers.scripts) {
		const nested = evaluateCommand(script, config, depth + 1);
		if (nested) return nested;
	}

	const nestedWordLists = [...inspectFind(parsed).commands, ...wrappers.wordLists];
	for (const words of nestedWordLists) {
		const inner = parsedFromWords(words, parsed.hasRedirect);
		if (!inner) continue;
		const nested = inspectParsed(inner, config, depth + 1);
		if (nested) return nested;
	}

	return null;
}

function isDecodedShellPipe(prev: ScannedCommand | undefined, curr: ScannedCommand): boolean {
	if (!prev || !curr.pipedFromPrev || prev.words.length === 0 || curr.words.length === 0) return false;
	const prevCmd = basename(prev.words[0]).toLowerCase();
	const currCmd = basename(curr.words[0]).toLowerCase();
	return (
		prevCmd === "base64" &&
		prev.words.slice(1).some((arg) => arg === "-d" || arg === "--decode" || /^-[^-]*d/.test(arg)) &&
		(SHELL_COMMANDS.has(currCmd) || currCmd === "eval" || currCmd === "exec")
	);
}

function evaluateCommand(
	command: string,
	config: SecurityConfig["commandGuard"],
	depth: number,
): CommandRuleMatch | null {
	if (command.includes("\0")) {
		return {
			category: "invalid-command",
			rule: "nul-byte",
			reason: "Commands must not contain NUL bytes",
			matchedText: command,
		};
	}

	const { commands, redirections } = scanShell(command);

	for (const target of redirections) {
		if (/^\/dev\/(?:tcp|udp)\//.test(target)) {
			return {
				category: "network-abuse",
				rule: "dev-tcp-redirect",
				reason: "Shell /dev/tcp and /dev/udp network redirection is not allowed",
				matchedText: target,
			};
		}
	}

	for (let idx = 0; idx < commands.length; idx++) {
		const cmd = commands[idx];
		if (isDecodedShellPipe(commands[idx - 1], cmd)) {
			return {
				category: "obfuscation",
				rule: "decoded-shell",
				reason: "Piping base64-decoded output directly into a shell is not allowed",
				matchedText: command,
			};
		}
		const parsed = parsedFromWords(cmd.words, cmd.hasRedirect);
		if (!parsed) continue;
		const match = inspectParsed(parsed, config, depth);
		if (match) return match;
	}

	return null;
}

export function guardCommand(command: string, config: SecurityConfig["commandGuard"]): CommandGuardResult {
	if (!config.enabled) {
		return { allowed: true };
	}

	const match = evaluateCommand(command, config, 0);
	if (match) {
		return {
			allowed: false,
			category: match.category,
			rule: match.rule,
			reason: match.reason,
			matchedText: match.matchedText,
		};
	}

	return { allowed: true };
}

export const internalCommandGuard = {
	parseShellWords,
	parseCommand,
	splitCommandChain,
};
