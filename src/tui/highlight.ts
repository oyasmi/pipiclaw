/**
 * Lightweight, zero-dependency syntax highlighter for TUI Markdown code blocks.
 * Keeps startup instant without pulling heavy grammar bundles, and degrades
 * cleanly when NO_COLOR or non-TTY disables ANSI styling.
 */
import { blue, cyan, gray, green, magenta, yellow } from "./colors.js";

const KEYWORDS = new Set([
	"async",
	"await",
	"break",
	"case",
	"catch",
	"class",
	"const",
	"continue",
	"def",
	"default",
	"defer",
	"elif",
	"else",
	"enum",
	"export",
	"extends",
	"false",
	"finally",
	"fn",
	"for",
	"from",
	"func",
	"function",
	"go",
	"if",
	"impl",
	"import",
	"in",
	"interface",
	"let",
	"match",
	"mut",
	"new",
	"nil",
	"None",
	"null",
	"package",
	"private",
	"protected",
	"pub",
	"public",
	"readonly",
	"return",
	"select",
	"self",
	"static",
	"struct",
	"super",
	"switch",
	"this",
	"throw",
	"trait",
	"true",
	"True",
	"False",
	"try",
	"type",
	"typeof",
	"undefined",
	"use",
	"var",
	"void",
	"while",
	"with",
	"yield",
	"SELECT",
	"FROM",
	"WHERE",
	"INSERT",
	"UPDATE",
	"DELETE",
	"JOIN",
	"ORDER",
	"GROUP",
	"LIMIT",
]);

const HASH_COMMENT_LANGS = new Set(["sh", "bash", "zsh", "shell", "py", "python", "yaml", "yml", "toml", "rb", "ruby"]);
const DASH_COMMENT_LANGS = new Set(["sql", "lua", "hs", "haskell"]);

function normalizeLang(lang: string | undefined): string {
	return (lang ?? "").trim().toLowerCase();
}

function highlightJsonLine(line: string): string {
	return line.replace(
		/("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/g,
		(match, str: string | undefined, colon: string | undefined, literal: string | undefined) => {
			if (str !== undefined) return colon ? `${cyan(str)}${colon}` : green(str);
			if (literal !== undefined) return magenta(literal);
			return yellow(match);
		},
	);
}

function highlightCodeLine(line: string, lang: string): string {
	if (lang === "json" || lang === "jsonc") return highlightJsonLine(line);
	if (lang === "diff" || lang === "patch") {
		if (line.startsWith("+") && !line.startsWith("+++")) return green(line);
		if (line.startsWith("-") && !line.startsWith("---")) return magenta(line);
		if (line.startsWith("@@")) return cyan(line);
		return line;
	}

	const hashComment = HASH_COMMENT_LANGS.has(lang);
	const dashComment = DASH_COMMENT_LANGS.has(lang);
	let out = "";
	let index = 0;

	while (index < line.length) {
		const ch = line[index]!;
		const next = line[index + 1];

		// Line comments
		if ((ch === "/" && next === "/") || (hashComment && ch === "#") || (dashComment && ch === "-" && next === "-")) {
			out += gray(line.slice(index));
			break;
		}
		// Inline block comment `/* ... */`
		if (ch === "/" && next === "*") {
			const end = line.indexOf("*/", index + 2);
			const slice = end === -1 ? line.slice(index) : line.slice(index, end + 2);
			out += gray(slice);
			index += slice.length;
			continue;
		}
		// Quoted strings
		if (ch === '"' || ch === "'" || ch === "`") {
			let end = index + 1;
			while (end < line.length) {
				if (line[end] === "\\") {
					end += 2;
					continue;
				}
				if (line[end] === ch) {
					end += 1;
					break;
				}
				end += 1;
			}
			out += green(line.slice(index, end));
			index = end;
			continue;
		}
		// Numbers
		if (ch >= "0" && ch <= "9" && (index === 0 || !/[A-Za-z0-9_$]/.test(line[index - 1]!))) {
			const match = /^(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(line.slice(index));
			if (match) {
				out += yellow(match[0]);
				index += match[0].length;
				continue;
			}
		}
		// Identifiers & keywords
		if (/[A-Za-z_$]/.test(ch)) {
			const match = /^[A-Za-z0-9_$]+/.exec(line.slice(index));
			if (match) {
				const word = match[0];
				out += KEYWORDS.has(word) ? blue(word) : word;
				index += word.length;
				continue;
			}
		}

		out += ch;
		index += 1;
	}

	return out;
}

/** Highlight lines of a Markdown fenced code block for `MarkdownTheme.highlightCode`. */
export function highlightCode(code: string, lang?: string): string[] {
	const normalized = normalizeLang(lang);
	return code.split("\n").map((line) => highlightCodeLine(line, normalized));
}
