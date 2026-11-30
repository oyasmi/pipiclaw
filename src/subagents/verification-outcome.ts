/**
 * The `purpose=verify` verdict rule, shared by the internal verifier path (`internal/outcome.ts`) and the
 * external one (`external/settlement.ts`).
 *
 * Spec 052, D6: a verifier's verdict is information for the leader, not a gate the runtime
 * enforces. The runtime no longer snapshots the workspace or writes attestations; it reads the
 * checker's declared `VERDICT:` line, records it on the run and on the task's board, and the
 * leader decides whether to trust it. The only thing the runtime still refuses to believe is a
 * run that did not finish cleanly or did not say anything verdict-shaped.
 */
export type VerificationVerdict = "pass" | "fail";

export interface VerificationVerdictInspection {
	verdict: VerificationVerdict;
	declared?: VerificationVerdict;
	/** True when the run finished cleanly but omitted a recognizable final `VERDICT:` line. */
	missingVerdict: boolean;
}

const IGNORABLE_TRAILING_LINE = /^(?:[-*_]{3,}|`{3,}|~{3,})$/;

/** Normalize common Markdown wrappers (`**VERDICT: PASS**`, `` `VERDICT: PASS` ``, `### VERDICT: PASS.`) on the final line. */
function normalizeVerdictLine(line: string): string {
	return line
		.trim()
		.replace(/^[#>*_`\-\s+]+/, "")
		.replace(/[*_`.\u3002!\uff01\s]+$/, "");
}

/** The final `VERDICT: PASS|FAIL` line of a checker's output, if there is one (spec 075, D2). */
export function parseVerificationVerdict(output: string): VerificationVerdict | undefined {
	const lines = output.split(/\r?\n/);
	let finalLine: string | undefined;
	for (let i = lines.length - 1; i >= 0; i--) {
		const trimmed = lines[i]?.trim() ?? "";
		if (!trimmed || IGNORABLE_TRAILING_LINE.test(trimmed)) continue;
		finalLine = trimmed;
		break;
	}
	if (!finalLine) return undefined;
	const value = /^VERDICT\s*[:\uff1a]\s*(PASS|FAIL)$/i.exec(normalizeVerdictLine(finalLine))?.[1]?.toLowerCase();
	return value === "pass" || value === "fail" ? value : undefined;
}

export interface ResolveVerificationVerdictInput {
	finalText: string;
	/** Whether the underlying run itself failed or aborted — a verifier that never finished cleanly
	 *  cannot produce a trustworthy PASS regardless of what it printed. */
	runFailed: boolean;
}

export function inspectVerificationVerdict(input: ResolveVerificationVerdictInput): VerificationVerdictInspection {
	const declared = parseVerificationVerdict(input.finalText);
	const verdict: VerificationVerdict = declared === "pass" && !input.runFailed ? "pass" : "fail";
	return {
		verdict,
		declared,
		missingVerdict: !input.runFailed && declared === undefined,
	};
}

export function resolveVerificationVerdict(input: ResolveVerificationVerdictInput): VerificationVerdict {
	return inspectVerificationVerdict(input).verdict;
}
