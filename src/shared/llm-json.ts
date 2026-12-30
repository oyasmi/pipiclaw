export class LlmJsonParseError extends Error {
	readonly rawText: string;

	constructor(message: string, rawText: string) {
		super(message);
		this.name = "LlmJsonParseError";
		this.rawText = rawText;
	}
}

function extractFromFence(text: string): string | null {
	const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
	return fenceMatch?.[1]?.trim() || null;
}

function findAllBalancedJsonObjects(text: string): string[] {
	const results: string[] = [];
	let start = -1;
	let depth = 0;
	let inString = false;
	let escaped = false;

	for (let index = 0; index < text.length; index++) {
		const char = text[index];

		if (start === -1) {
			if (char === "{") {
				start = index;
				depth = 1;
			}
			continue;
		}

		if (inString) {
			if (escaped) {
				escaped = false;
				continue;
			}
			if (char === "\\") {
				escaped = true;
				continue;
			}
			if (char === '"') {
				inString = false;
			}
			continue;
		}

		if (char === '"') {
			inString = true;
			continue;
		}

		if (char === "{") {
			depth++;
			continue;
		}

		if (char === "}") {
			depth--;
			if (depth === 0) {
				results.push(text.slice(start, index + 1));
				start = -1;
			}
		}
	}

	return results;
}

function tryParseJsonObject(candidate: string): boolean {
	try {
		const parsed: unknown = JSON.parse(candidate);
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
	} catch {
		return false;
	}
}

export function extractJsonObject(text: string): string {
	const trimmed = text.trim();
	if (!trimmed) {
		throw new LlmJsonParseError("Model response was empty; expected a JSON object", text);
	}

	// Prefer a fenced JSON block over stray `{...}` prose appearing earlier in the response.
	const fenced = extractFromFence(trimmed);
	const candidates = [fenced, trimmed].filter((candidate): candidate is string => !!candidate);
	let firstBalanced: string | null = null;
	for (const candidate of candidates) {
		if (candidate.startsWith("{") && candidate.endsWith("}") && tryParseJsonObject(candidate)) {
			return candidate;
		}
		const spans = findAllBalancedJsonObjects(candidate);
		for (const span of spans) {
			firstBalanced ??= span;
			if (tryParseJsonObject(span)) return span;
		}
	}
	if (firstBalanced) return firstBalanced;

	throw new LlmJsonParseError("Could not locate a balanced JSON object in the model response", text);
}

export function parseJsonObject(text: string): unknown {
	return JSON.parse(extractJsonObject(text));
}
