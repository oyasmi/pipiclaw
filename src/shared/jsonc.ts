/**
 * JSONC parsing and comment-preserving scalar/object patching powered by `jsonc-parser`.
 *
 * Used by `config.jsonc` loaders (supports `//`, `/* *\/` comments, trailing commas, UTF-8 BOM)
 * and by CLI/chat commands (`auth login`, `/model --default`, `/thinking --default`) so updating
 * `model.*` defaults never strips user comments or formatting.
 */
import { existsSync, readFileSync } from "node:fs";
import { applyEdits, modify, type ParseError, parse, printParseErrorCode } from "jsonc-parser";

export interface JsoncParseIssue {
	offset: number;
	length: number;
	line: number;
	column: number;
	code: string;
	message: string;
}

function stripBom(text: string): string {
	return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function offsetToLineColumn(text: string, offset: number): { line: number; column: number } {
	let line = 1;
	let column = 1;
	const limit = Math.min(offset, text.length);
	for (let i = 0; i < limit; i += 1) {
		if (text.charCodeAt(i) === 10) {
			line += 1;
			column = 1;
		} else {
			column += 1;
		}
	}
	return { line, column };
}

function formatParseError(text: string, err: ParseError): JsoncParseIssue {
	const { line, column } = offsetToLineColumn(text, err.offset);
	const code = printParseErrorCode(err.error);
	return {
		offset: err.offset,
		length: err.length,
		line,
		column,
		code,
		message: `JSONC syntax error (${code}) at line ${line}, column ${column}`,
	};
}

/** Parse JSONC text, returning both the parsed value and any syntax issues. */
export function parseJsonc(rawText: string): { value: unknown; errors: JsoncParseIssue[] } {
	const text = stripBom(rawText);
	const rawErrors: ParseError[] = [];
	const value: unknown = parse(text, rawErrors, {
		allowTrailingComma: true,
		disallowComments: false,
		allowEmptyContent: false,
	});
	return {
		value,
		errors: rawErrors.map((err) => formatParseError(text, err)),
	};
}

/** Parse JSONC text strictly, throwing a readable Error with line/column on any syntax error. */
export function parseJsoncStrict(rawText: string): unknown {
	const { value, errors } = parseJsonc(rawText);
	if (errors.length > 0) {
		throw new Error(errors[0]!.message);
	}
	return value;
}

export type ReadJsoncFileResult =
	| { exists: false }
	| { exists: true; ok: true; value: unknown; rawText: string }
	| { exists: true; ok: false; error: string };

/** Read and strictly parse a JSONC file from disk without throwing. */
export function readJsoncFile(filePath: string): ReadJsoncFileResult {
	if (!existsSync(filePath)) {
		return { exists: false };
	}
	try {
		const rawText = readFileSync(filePath, "utf-8");
		return { exists: true, ok: true, value: parseJsoncStrict(rawText), rawText };
	} catch (error) {
		return {
			exists: true,
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

/**
 * Surgically update or insert a property path in JSONC text while preserving existing comments
 * and formatting. Passing `undefined` deletes the property; passing `null` sets it to `null`.
 */
export function patchJsoncProperty(rawText: string, path: readonly (string | number)[], value: unknown): string {
	const base = stripBom(rawText);
	const target = base.trim().length === 0 ? "{}\n" : base;
	parseJsoncStrict(target);
	const edits = modify(target, [...path], value, {
		formattingOptions: {
			tabSize: 2,
			insertSpaces: true,
			eol: "\n",
		},
	});
	const updated = applyEdits(target, edits);
	return (rawText.charCodeAt(0) === 0xfeff ? "\uFEFF" : "") + (updated.endsWith("\n") ? updated : `${updated}\n`);
}
