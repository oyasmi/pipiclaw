import { splitShellWords } from "../../shared/shell-words.js";
import type { ExternalRoleWarningInput } from "./harness.js";

/**
 * CLI flag grammar and static role/invocation warning checks for `pi-cli`.
 *
 * Kept separate from `pi-cli.ts`'s JSONL stream parser so flag-grammar rules and protocol outcome
 * parsing stay concise and independently readable.
 */

const PI_DEFAULT_TOOLS = ["read", "bash", "edit", "write"] as const;
const PI_WRITE_TOOLS = new Set(["bash", "powershell", "edit", "write"]);

/** Flags that consume the next argv token as their value in `pi`'s `parseArgs`. */
const PI_VALUE_FLAGS = new Set([
	"--mode",
	"--model",
	"--provider",
	"--thinking",
	"--api-key",
	"--system-prompt",
	"--append-system-prompt",
	"--name",
	"-n",
	"--session",
	"--session-id",
	"--fork",
	"--session-dir",
	"--agent-dir",
	"--models",
	"--tools",
	"-t",
	"--exclude-tools",
	"-xt",
	"--extension",
	"-e",
	"--skill",
	"--prompt-template",
	"--theme",
	"--use-theme",
	"--tui-mode",
	"--export",
]);

/** Built-in flags that must not be written as `--flag=value` because `pi` treats them as unknown extension flags. */
const PI_BUILTIN_EQ_FLAGS = [
	"--mode=",
	"--model=",
	"--provider=",
	"--thinking=",
	"--api-key=",
	"--system-prompt=",
	"--append-system-prompt=",
	"--name=",
	"--session=",
	"--session-id=",
	"--fork=",
	"--session-dir=",
	"--agent-dir=",
	"--models=",
	"--tools=",
	"--exclude-tools=",
	"--extension=",
] as const;

const PI_SESSION_CONTROL_FLAGS = new Set(["-c", "--continue", "-r", "--resume", "--session", "--session-id", "--fork"]);

export interface PiFlagScan {
	hasModelFlag: boolean;
	hasThinkingFlag: boolean;
	modeConflict: boolean;
	hasSessionControlFlag: boolean;
	hasNoSessionFlag: boolean;
	hasPrintWithInlineArg: boolean;
	unsupportedFlagSyntax: string[];
	noTools: boolean;
	noBuiltinTools: boolean;
	noMcp: boolean;
	noExtensions: boolean;
	toolsArg?: string[];
	excludeToolsArg?: string[];
}

function splitCsvTools(value: string): string[] {
	return value
		.split(",")
		.map((item) => item.trim())
		.filter((item) => item.length > 0);
}

export function scanPiFlags(tokens: readonly string[]): PiFlagScan {
	const scan: PiFlagScan = {
		hasModelFlag: false,
		hasThinkingFlag: false,
		modeConflict: false,
		hasSessionControlFlag: false,
		hasNoSessionFlag: false,
		hasPrintWithInlineArg: false,
		unsupportedFlagSyntax: [],
		noTools: false,
		noBuiltinTools: false,
		noMcp: false,
		noExtensions: false,
	};

	for (let i = 0; i < tokens.length; i += 1) {
		const token = tokens[i]!;
		if (token === "--") break;

		if (token === "-m" || token.startsWith("-m=") || token === "--effort" || token.startsWith("--effort=")) {
			scan.unsupportedFlagSyntax.push(token);
			continue;
		}
		if (PI_BUILTIN_EQ_FLAGS.some((prefix) => token.startsWith(prefix))) {
			scan.unsupportedFlagSyntax.push(token);
			if (token.startsWith("--mode=") && token.slice("--mode=".length) !== "json") {
				scan.modeConflict = true;
			}
			if (token.startsWith("--session=") || token.startsWith("--session-id=") || token.startsWith("--fork=")) {
				scan.hasSessionControlFlag = true;
			}
			continue;
		}

		if (token === "-p" || token === "--print") {
			const next = tokens[i + 1];
			if (next !== undefined && !next.startsWith("@") && (!next.startsWith("-") || next.startsWith("---"))) {
				scan.hasPrintWithInlineArg = true;
				i += 1;
			}
			continue;
		}

		if (PI_SESSION_CONTROL_FLAGS.has(token)) {
			scan.hasSessionControlFlag = true;
		}
		if (token === "--no-session") {
			scan.hasNoSessionFlag = true;
			continue;
		}
		if (token === "--no-tools" || token === "-nt") {
			scan.noTools = true;
			continue;
		}
		if (token === "--no-builtin-tools" || token === "-nbt") {
			scan.noBuiltinTools = true;
			continue;
		}
		if (token === "--no-mcp") {
			scan.noMcp = true;
			continue;
		}
		if (token === "--no-extensions" || token === "-ne") {
			scan.noExtensions = true;
			continue;
		}

		if (PI_VALUE_FLAGS.has(token)) {
			const value = i + 1 < tokens.length ? tokens[i + 1] : undefined;
			if (token === "--model" && value !== undefined) {
				scan.hasModelFlag = true;
			} else if (token === "--thinking" && value !== undefined) {
				scan.hasThinkingFlag = true;
			} else if (token === "--mode" && value !== undefined && value !== "json") {
				scan.modeConflict = true;
			} else if ((token === "--tools" || token === "-t") && value !== undefined) {
				scan.toolsArg = splitCsvTools(value);
			} else if ((token === "--exclude-tools" || token === "-xt") && value !== undefined) {
				scan.excludeToolsArg = splitCsvTools(value);
			}
			if (value !== undefined) i += 1;
		}
	}

	return scan;
}

function wildcardMatches(pattern: string, candidate: string): boolean {
	if (!pattern.includes("*")) return pattern === candidate;
	const escaped = pattern
		.split("*")
		.map((part) => RegExp.escape(part))
		.join(".*");
	return new RegExp(`^${escaped}$`).test(candidate);
}

/** Whether built-in write tools (`bash`, `powershell`, `edit`, `write`) remain enabled under `scan`. */
function builtinWriteToolsEnabled(scan: PiFlagScan): boolean {
	let active: string[];
	if (scan.toolsArg) {
		const isModifierList = scan.toolsArg.every((entry) => entry.startsWith("+") || entry.startsWith("-"));
		if (isModifierList) {
			active = scan.noTools || scan.noBuiltinTools ? [] : [...PI_DEFAULT_TOOLS];
			for (const entry of scan.toolsArg) {
				const name = entry.slice(1);
				const idx = active.indexOf(name);
				if (entry.startsWith("+") && idx === -1 && name) active.push(name);
				else if (entry.startsWith("-") && idx !== -1) active.splice(idx, 1);
			}
		} else {
			active = [...scan.toolsArg];
		}
	} else {
		active = scan.noTools || scan.noBuiltinTools ? [] : [...PI_DEFAULT_TOOLS];
	}

	const excluded = scan.excludeToolsArg ?? [];
	for (const writeTool of PI_WRITE_TOOLS) {
		const included = active.some((entry) => wildcardMatches(entry, writeTool));
		if (!included) continue;
		const denied = excluded.some((pattern) => wildcardMatches(pattern, writeTool));
		if (!denied) return true;
	}
	return false;
}

export function piCliRoleWarnings(input: ExternalRoleWarningInput): string[] {
	const tokens = splitShellWords(input.command);
	const scan = scanPiFlags(tokens.slice(1));
	const warnings: string[] = [];

	if (scan.modeConflict) {
		warnings.push(
			`${input.entryName}: --mode must be json for pi-cli; Pipiclaw appends --mode json and parses JSONL session events`,
		);
	}
	if (scan.hasSessionControlFlag) {
		warnings.push(
			`${input.entryName}: -c, --continue, -r, --resume, --session, --session-id, and --fork conflict with Pipiclaw's managed sessions and follow_up resumption`,
		);
	}
	if (scan.hasNoSessionFlag) {
		warnings.push(
			`${input.entryName}: --no-session disables session persistence on disk, so follow_up will not be able to resume runs from this role`,
		);
	}
	if (scan.hasPrintWithInlineArg) {
		warnings.push(
			`${input.entryName}: -p/--print followed by a non-flag argument turns that argument into an extra prompt message alongside stdin in pi`,
		);
	}
	if (scan.unsupportedFlagSyntax.length > 0) {
		warnings.push(
			`${input.entryName}: unsupported pi flag syntax (${scan.unsupportedFlagSyntax.join(", ")}); pi rejects -m, ignores --effort, and treats --flag=value on built-in flags as unknown extension flags — use space-separated --model <m> / --thinking <level> / --tools <list>`,
		);
	}

	const canWriteBuiltin = builtinWriteToolsEnabled(scan);
	if (input.mutates === "read") {
		if (canWriteBuiltin) {
			warnings.push(
				`${input.entryName}: pi enables read, bash, edit, and write by default without confirmation prompts; pass --tools read,grep,find,ls --no-mcp --no-extensions so this read role cannot modify files outside the workspace write lock`,
			);
		} else if (!scan.noMcp || !scan.noExtensions) {
			warnings.push(
				`${input.entryName}: --tools restricts built-in write tools, but pi still loads MCP servers and extensions unless --no-mcp and --no-extensions are passed; verify installed tools/extensions are read-only or add both flags`,
			);
		}
	} else if (
		input.mutates === "write" &&
		!canWriteBuiltin &&
		(scan.noTools || scan.noBuiltinTools || scan.toolsArg || scan.excludeToolsArg)
	) {
		warnings.push(
			`${input.entryName}: command disables built-in write tools (bash, edit, write), so this mutates: write role may be unable to modify files`,
		);
	}

	return warnings;
}

export function collectPiInvocationWarnings(scan: PiFlagScan, droppedWarnings: string[]): string[] {
	const warnings = [...droppedWarnings];
	if (scan.modeConflict) {
		warnings.push(
			"Appended --mode json; the command already set a different --mode, and settlement parses JSONL events.",
		);
	}
	if (scan.hasSessionControlFlag) {
		warnings.push(
			"Command includes a pi session flag (-c/--continue/-r/--resume/--session/--session-id/--fork); pinning or resuming a session in the role command can share state across runs and conflict with runtime follow_up resumption.",
		);
	}
	if (scan.hasNoSessionFlag) {
		warnings.push("Command includes --no-session; pi will not persist sessions to disk, so follow_up cannot resume.");
	}
	if (scan.hasPrintWithInlineArg) {
		warnings.push(
			"Command includes -p/--print with a following non-flag argument; pi treats that argument as an extra prompt message alongside stdin.",
		);
	}
	if (scan.unsupportedFlagSyntax.length > 0) {
		warnings.push(
			`Command uses unsupported pi flag syntax (${scan.unsupportedFlagSyntax.join(", ")}); pi requires space-separated built-in flags (e.g. --model <m>, --thinking <level>).`,
		);
	}
	return warnings;
}
