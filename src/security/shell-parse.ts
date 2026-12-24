/**
 * Lightweight, fail-open shell command extractor for the blacklist command guard.
 *
 * Its sole job is avoiding false positives on quoted strings, comments, and non-shell
 * heredoc data while finding executable command words across control flow, pipelines,
 * subshells, substitutions, and shell-consumed heredocs. Unrecognized syntax is skipped
 * rather than rejected; only NUL bytes are invalid because POSIX argv cannot carry them.
 */

export interface ScannedCommand {
	words: string[];
	/** True when this command receives stdin from the immediately preceding command via `|` or `|&`. */
	pipedFromPrev: boolean;
	/** True when this command had any redirection operator (`<`, `>`, `>&`, etc.). */
	hasRedirect: boolean;
}

export interface ShellScanResult {
	commands: ScannedCommand[];
	redirections: string[];
}

const SHELL_HEREDOC_CONSUMERS = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh"]);
const CONTROL_KEYWORDS = new Set([
	"if",
	"then",
	"elif",
	"else",
	"fi",
	"while",
	"until",
	"do",
	"done",
	"esac",
	"{",
	"}",
	"!",
	"coproc",
	"function",
	"select",
	"in",
]);
const MAX_NESTING = 32;

interface PendingHeredoc {
	delimiter: string;
	stripTabs: boolean;
	commandWords: string[];
}

function isShellConsumerCommand(words: string[]): boolean {
	for (const word of words) {
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) continue;
		const base = word.includes("/") ? word.slice(word.lastIndexOf("/") + 1) : word;
		const lower = base.toLowerCase();
		if (SHELL_HEREDOC_CONSUMERS.has(lower)) return true;
		if (lower === "env" || lower === "sudo" || lower === "nohup" || lower === "time" || lower === "setsid") {
			continue;
		}
		if (word.startsWith("-")) continue;
		return false;
	}
	return false;
}

function decodeAnsiCEscape(input: string, index: number): { char: string; next: number } {
	const c = input[index];
	if (c === "n") return { char: "\n", next: index + 1 };
	if (c === "t") return { char: "\t", next: index + 1 };
	if (c === "r") return { char: "\r", next: index + 1 };
	if (c === "x") {
		const hex = /^[0-9a-fA-F]{1,2}/.exec(input.slice(index + 1));
		if (hex) return { char: String.fromCharCode(Number.parseInt(hex[0], 16)), next: index + 1 + hex[0].length };
	}
	return { char: c ?? "", next: Math.min(index + 1, input.length) };
}

export function scanShell(input: string, depth = 0): ShellScanResult {
	const commands: ScannedCommand[] = [];
	const redirections: string[] = [];
	if (depth > MAX_NESTING || !input) return { commands, redirections };

	let i = 0;
	let nesting = depth;
	const pendingHeredocs: PendingHeredoc[] = [];

	function mergeSubScan(source: string): void {
		const sub = scanShell(source, nesting + 1);
		commands.push(...sub.commands);
		redirections.push(...sub.redirections);
	}

	function consumePendingHeredocs(): void {
		while (pendingHeredocs.length > 0 && i < input.length) {
			const doc = pendingHeredocs.shift()!;
			const lines: string[] = [];
			while (i < input.length) {
				const nl = input.indexOf("\n", i);
				const end = nl === -1 ? input.length : nl;
				const rawLine = input.slice(i, end);
				i = nl === -1 ? input.length : nl + 1;
				const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
				const candidate = doc.stripTabs ? line.replace(/^\t+/, "") : line;
				if (candidate === doc.delimiter) break;
				lines.push(line);
			}
			if (isShellConsumerCommand(doc.commandWords) && lines.length > 0) {
				mergeSubScan(lines.join("\n"));
			}
		}
	}

	function skipSpaces(): void {
		while (i < input.length && (input[i] === " " || input[i] === "\t" || input[i] === "\r")) i++;
	}

	function skipBalancedDoubleParen(): void {
		// Called right after consuming `((`.
		let parenDepth = 2;
		let quote = "";
		while (i < input.length && parenDepth > 0) {
			const c = input[i];
			if (quote) {
				if (c === "\\" && quote === '"' && i + 1 < input.length) {
					i += 2;
					continue;
				}
				if (c === quote) quote = "";
				i++;
				continue;
			}
			if (c === "'" || c === '"') {
				quote = c;
				i++;
				continue;
			}
			if (c === "$" && input[i + 1] === "(") {
				if (input[i + 2] === "(") {
					i += 3;
					skipBalancedDoubleParen();
					continue;
				}
				i += 2;
				sequence(")");
				continue;
			}
			if (c === "(") parenDepth++;
			else if (c === ")") parenDepth--;
			i++;
		}
	}

	function readWord(): string {
		let value = "";
		let quote = "";
		while (i < input.length) {
			const c = input[i];
			if (!quote && /[\s;|&<>()]/.test(c)) break;
			if (!quote && c === "$" && input[i + 1] === "'") {
				i += 2;
				while (i < input.length && input[i] !== "'") {
					if (input[i] === "\\" && i + 1 < input.length) {
						const decoded = decodeAnsiCEscape(input, i + 1);
						value += decoded.char;
						i = decoded.next;
					} else {
						value += input[i++];
					}
				}
				if (input[i] === "'") i++;
				continue;
			}
			if (c === "\\" && quote !== "'") {
				i++;
				if (i >= input.length) break;
				if (input[i] === "\n") {
					i++;
					continue;
				}
				if (quote === '"' && !/[$`"\\]/.test(input[i])) value += "\\";
				value += input[i++];
				continue;
			}
			if (c === "'" || c === '"') {
				if (!quote) {
					quote = c;
					i++;
					continue;
				}
				if (quote === c) {
					quote = "";
					i++;
					continue;
				}
			}
			if (quote !== "'" && c === "$" && input[i + 1] === "(") {
				if (input[i + 2] === "(") {
					i += 3;
					skipBalancedDoubleParen();
					value += "$((...))";
					continue;
				}
				i += 2;
				sequence(")");
				value += "$(...)";
				continue;
			}
			if (quote !== "'" && c === "`") {
				i++;
				let body = "";
				while (i < input.length && input[i] !== "`") {
					if (input[i] === "\\" && i + 1 < input.length) i++;
					body += input[i++];
				}
				if (input[i] === "`") i++;
				mergeSubScan(body);
				value += "$(...)";
				continue;
			}
			value += c;
			i++;
		}
		return value;
	}

	function consumeForHeader(): void {
		skipSpaces();
		if (input[i] === "(" && input[i + 1] === "(") {
			i += 2;
			skipBalancedDoubleParen();
			return;
		}
		// Read `for var [in items...]` up to `;` or `\n`, scanning any command substitutions inside items.
		while (i < input.length && input[i] !== ";" && input[i] !== "\n") {
			if (input[i] === " " || input[i] === "\t" || input[i] === "\r") {
				i++;
				continue;
			}
			if (input[i] === "#") {
				while (i < input.length && input[i] !== "\n") i++;
				break;
			}
			const w = readWord();
			if (w === "do") break;
			if (!w) i++;
		}
	}

	function consumeCaseConstruct(): void {
		// Consume `<expr> in` before entering case branches.
		while (i < input.length) {
			if (input[i] === "\n") {
				i++;
				consumePendingHeredocs();
				continue;
			}
			if (input[i] === " " || input[i] === "\t" || input[i] === "\r") {
				i++;
				continue;
			}
			if (input[i] === "#") {
				while (i < input.length && input[i] !== "\n") i++;
				continue;
			}
			const w = readWord();
			if (w === "in" || w === "esac") {
				if (w === "esac") return;
				break;
			}
			if (!w) i++;
		}
		// Parse pattern) commands ;; ... esac
		while (i < input.length) {
			while (i < input.length && (input[i] === " " || input[i] === "\t" || input[i] === "\r" || input[i] === "\n")) {
				const nl = input[i] === "\n";
				i++;
				if (nl) consumePendingHeredocs();
			}
			if (i >= input.length) return;
			if (input[i] === "#") {
				while (i < input.length && input[i] !== "\n") i++;
				continue;
			}
			if (input.startsWith("esac", i) && (i + 4 >= input.length || /[\s;|&)]/.test(input[i + 4]))) {
				i += 4;
				return;
			}
			// Skip pattern tokens up to `)`.
			while (i < input.length && input[i] !== ")") {
				if (
					input[i] === " " ||
					input[i] === "\t" ||
					input[i] === "\r" ||
					input[i] === "\n" ||
					input[i] === "|" ||
					input[i] === "("
				) {
					i++;
					continue;
				}
				const w = readWord();
				if (w === "esac") return;
				if (!w) i++;
			}
			if (input[i] === ")") i++;
			sequence(";;");
		}
	}

	function sequence(end?: string): void {
		if (++nesting > MAX_NESTING) {
			nesting--;
			return;
		}
		let words: string[] = [];
		let pipedFromPrev = false;
		let hasRedirect = false;

		const flush = (nextPiped = false) => {
			if (words.length > 0) {
				commands.push({ words, pipedFromPrev, hasRedirect });
			}
			words = [];
			hasRedirect = false;
			pipedFromPrev = nextPiped;
		};

		while (i < input.length) {
			const c = input[i];
			if (end === ")" && c === ")") {
				flush();
				i++;
				nesting--;
				return;
			}
			if (end === ";;") {
				if (c === ";" && (input[i + 1] === ";" || input[i + 1] === "&")) {
					flush();
					i += 2;
					if (input[i] === "&") i++;
					nesting--;
					return;
				}
				if (
					words.length === 0 &&
					input.startsWith("esac", i) &&
					(i + 4 >= input.length || /[\s;|&)]/.test(input[i + 4]))
				) {
					flush();
					nesting--;
					return;
				}
			}
			if (c === " " || c === "\t" || c === "\r") {
				i++;
				continue;
			}
			if (c === "#") {
				while (i < input.length && input[i] !== "\n") i++;
				continue;
			}
			if (c === "\n") {
				flush(false);
				i++;
				consumePendingHeredocs();
				continue;
			}
			if (c === ";") {
				flush(false);
				i++;
				if (input[i] === ";" || input[i] === "&") i++;
				continue;
			}
			if (c === "|") {
				if (input[i + 1] === "|") {
					flush(false);
					i += 2;
				} else {
					flush(true);
					i++;
					if (input[i] === "&") i++;
				}
				continue;
			}
			if (c === "&" && input[i + 1] !== ">") {
				flush(false);
				i++;
				if (input[i] === "&") i++;
				continue;
			}
			if (c === "(") {
				if (words.length === 0 && input[i + 1] === "(") {
					i += 2;
					skipBalancedDoubleParen();
					continue;
				}
				if (words.length === 0) {
					i++;
					sequence(")");
					continue;
				}
				// e.g. `func()` or array assignment: skip parentheses fail-open.
				i++;
				continue;
			}
			if (c === ")") {
				flush(false);
				i++;
				continue;
			}

			// Redirections (including leading fd like 2>&1, &>file, <<EOF, <<<str, <(cmd), >(cmd)).
			const fdMatch = /^\d+(?=[<>])/.exec(input.slice(i));
			if (fdMatch) i += fdMatch[0].length;
			if (input[i] === "&" && input[i + 1] === ">") i++;
			if (input[i] === "<" || input[i] === ">") {
				hasRedirect = true;
				const op = input[i++];
				if (input[i] === "(") {
					i++;
					sequence(")");
					continue;
				}
				if (op === "<" && input[i] === "<") {
					i++;
					if (input[i] === "<") {
						// Here-string `<<< word`
						i++;
						skipSpaces();
						readWord();
						continue;
					}
					const stripTabs = input[i] === "-";
					if (stripTabs) i++;
					skipSpaces();
					const delimiter = readWord();
					if (delimiter) {
						pendingHeredocs.push({
							delimiter,
							stripTabs,
							commandWords: words,
						});
					}
					continue;
				}
				if (input[i] === op || input[i] === "&" || input[i] === "|" || input[i] === ">") i++;
				skipSpaces();
				if (i < input.length && !/[\n;|&<>()]/.test(input[i])) {
					const target = readWord();
					if (target) redirections.push(target);
				}
				continue;
			}

			const value = readWord();
			if (!value) {
				i++;
				continue;
			}

			if (words.length === 0) {
				if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(value)) continue;
				if (value === "for") {
					consumeForHeader();
					continue;
				}
				if (value === "case") {
					consumeCaseConstruct();
					continue;
				}
				if (value === "[[") {
					// Scan conditional expression until `]]` so substitutions are still checked without treating operands as commands.
					while (i < input.length) {
						if (input[i] === "\n" || input[i] === ";" || input[i] === "&" || input[i] === "|") break;
						if (input[i] === " " || input[i] === "\t" || input[i] === "\r") {
							i++;
							continue;
						}
						const condWord = readWord();
						if (condWord === "]]") break;
						if (!condWord) i++;
					}
					continue;
				}
				if (CONTROL_KEYWORDS.has(value)) continue;
			}

			words.push(value);
		}

		flush(false);
		nesting--;
	}

	sequence();
	return { commands, redirections };
}

export function shellCommands(input: string): string[][] {
	return scanShell(input).commands.map((cmd) => cmd.words);
}
