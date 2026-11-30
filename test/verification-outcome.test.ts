import { describe, expect, it } from "vitest";
import {
	inspectVerificationVerdict,
	parseVerificationVerdict,
	resolveVerificationVerdict,
} from "../src/subagents/verification-outcome.js";

describe("verification verdict (spec 052 D6, spec 075 D2)", () => {
	it("takes the checker's declared verdict from the final line only, tolerating Markdown wrappers", () => {
		expect(parseVerificationVerdict("looked fine\nVERDICT: PASS")).toBe("pass");
		expect(parseVerificationVerdict("VERDICT: FAIL")).toBe("fail");
		expect(parseVerificationVerdict("summary\n**VERDICT: PASS**")).toBe("pass");
		expect(parseVerificationVerdict("summary\n`VERDICT: PASS`")).toBe("pass");
		expect(parseVerificationVerdict("summary\n### VERDICT: PASS.")).toBe("pass");
		expect(parseVerificationVerdict("总结\n- **VERDICT：FAIL**！\n---\n")).toBe("fail");
		// A verdict that is not the last line is part of the discussion, not the verdict.
		expect(parseVerificationVerdict("VERDICT: PASS\nbut then I noticed a problem")).toBeUndefined();
		expect(parseVerificationVerdict("The report mentioned VERDICT: PASS")).toBeUndefined();
	});

	it("never believes a PASS from a run that did not finish cleanly and flags missing verdict lines", () => {
		expect(resolveVerificationVerdict({ finalText: "VERDICT: PASS", runFailed: false })).toBe("pass");
		expect(resolveVerificationVerdict({ finalText: "VERDICT: PASS", runFailed: true })).toBe("fail");
		expect(resolveVerificationVerdict({ finalText: "all good, ship it", runFailed: false })).toBe("fail");
		expect(inspectVerificationVerdict({ finalText: "all good, ship it", runFailed: false })).toEqual({
			verdict: "fail",
			declared: undefined,
			missingVerdict: true,
		});
		expect(inspectVerificationVerdict({ finalText: "VERDICT: FAIL", runFailed: false })).toEqual({
			verdict: "fail",
			declared: "fail",
			missingVerdict: false,
		});
		expect(inspectVerificationVerdict({ finalText: "all good, ship it", runFailed: true })).toEqual({
			verdict: "fail",
			declared: undefined,
			missingVerdict: false,
		});
	});
});
