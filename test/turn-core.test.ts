import { describe, expect, it, vi } from "vitest";
import { classifyTurnError, renderTurnErrorReply } from "../src/agent/turn/turn-error.js";
import { TurnOutput } from "../src/agent/turn/turn-output.js";
import { TurnStateMachine } from "../src/agent/turn/turn-state.js";
import type { ChannelContext, TurnEvent, TurnOutcome } from "../src/channel/channel-context.js";
import { createEmptyUsageTotals } from "../src/usage/totals.js";

function recording() {
	const events: TurnEvent[] = [];
	const outcomes: TurnOutcome[] = [];
	const ctx: ChannelContext = {
		emit: (event) => events.push(event),
		finish: async (outcome) => {
			outcomes.push(outcome);
		},
	};
	return { events, outcomes, output: new TurnOutput(ctx, "dingtalk:dm:1") };
}
const usage = createEmptyUsageTotals();

describe("TurnOutput", () => {
	it("hands the transport exactly one outcome and drops everything after the turn has ended", async () => {
		const { events, outcomes, output } = recording();
		output.emit({ type: "commentary", text: "working" });
		const cancelling = output.cancel({ usage });
		output.emit({ type: "answer", text: "a late answer from the aborted provider" });
		const completing = output.finish({ kind: "completed", usage });
		await Promise.all([cancelling, completing]);
		expect(events).toEqual([{ type: "commentary", text: "working" }]);
		expect(outcomes.map((outcome) => outcome.kind)).toEqual(["cancelled"]);
		expect(output.isFinished).toBe(true);
	});

	it("keeps a transport that throws from breaking the turn", async () => {
		const ctx: ChannelContext = {
			emit: () => {
				throw new Error("card api down");
			},
			finish: async () => {
				throw new Error("card api down");
			},
		};
		const output = new TurnOutput(ctx, "dingtalk:dm:1");
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		expect(() => output.emit({ type: "reasoning", text: "x" })).not.toThrow();
		await expect(output.finish({ kind: "completed", usage })).resolves.toBeUndefined();
		warn.mockRestore();
	});
});

describe("classifyTurnError", () => {
	it("recognizes missing credentials from preflight and SDK streaming so the user gets login guidance", () => {
		for (const message of [
			"No API key found for provider: anthropic.",
			"No credentials found for provider: anthropic.",
			"Provider is not configured: anthropic",
		]) {
			expect(classifyTurnError(message)).toBe("missing_credentials");
		}
	});
	it.each([
		['401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}', "auth"],
		["403 Forbidden", "auth"],
		["Incorrect API key provided: sk-proj-****", "auth"],
		["OAuth token has expired", "auth"],
		[
			'429 {"type":"error","error":{"type":"rate_limit_error","message":"Number of request tokens has exceeded"}}',
			"rate_limit",
		],
		["You exceeded your current quota, please check your plan and billing details.", "rate_limit"],
		['529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', "rate_limit"],
		["400 prompt is too long: 215000 tokens > 200000 maximum", "context_overflow"],
		[
			"This model's maximum context length is 128000 tokens. However, your messages resulted in 130000 tokens.",
			"context_overflow",
		],
		["context_length_exceeded", "context_overflow"],
		["connect ETIMEDOUT 104.18.0.1:443", "network"],
		["read ECONNRESET", "network"],
		["TypeError: fetch failed", "network"],
		["502 Bad Gateway", "network"],
		["Request timed out.", "network"],
		["Model returned an empty stream", "other"],
		["max_tokens must be at most 4010", "other"],
	])("%s → %s", (message, kind) => {
		expect(classifyTurnError(message)).toBe(kind);
	});
});

describe("renderTurnErrorReply", () => {
	it("leads with the next step and keeps the raw error on one quoted line", () => {
		const reply = renderTurnErrorReply({
			errorMessage: "429 rate_limit_error:\n`retry` later",
			fallbackRef: "openai/gpt-5",
		});
		const lines = reply.split("\n");
		expect(lines.at(-1)).toMatch(/^原始错误：`[^`]*`$/);
		expect(reply).toContain("`/model`");
		expect(reply).toContain("openai/gpt-5");
		expect(reply.indexOf("/model")).toBeLessThan(reply.indexOf("429"));
	});
});

describe("TurnStateMachine", () => {
	it("absorbs one late end() per force-release, not just the first", () => {
		const machine = new TurnStateMachine();
		machine.begin("first");
		machine.forceEnd("watchdog");
		machine.begin("second");
		machine.forceEnd("watchdog");
		machine.begin("third");
		machine.end();
		expect(machine.isBusy()).toBe(true);
		expect(machine.status().taskText).toBe("third");
		machine.end();
		expect(machine.status().taskText).toBe("third");
		machine.end();
		expect(machine.isBusy()).toBe(false);
	});

	it("does not arm an absorb when it force-ends nothing", () => {
		const machine = new TurnStateMachine();
		expect(machine.forceEnd("nothing running")).toBe(false);
		machine.begin("real turn");
		machine.end();
		expect(machine.isBusy()).toBe(false);
	});

	it("reports the phase it interrupted so the operator can tell where turns wedge", () => {
		const onWarn = vi.fn();
		const machine = new TurnStateMachine(onWarn);
		machine.begin("turn");
		machine.setPhase(machine.current(), "finishing");
		machine.forceEnd("/stop did not take effect within 15000ms");
		expect(onWarn).toHaveBeenCalledWith(
			expect.stringContaining("phase=finishing"),
			expect.stringContaining("/stop did not take effect"),
		);
	});

	it("ignores a stale handle for setPhase whether busy or idle", () => {
		const machine = new TurnStateMachine();
		machine.begin("wedged turn");
		const staleHandle = machine.current();
		machine.forceEnd("watchdog");
		machine.begin("next turn");
		const current = machine.current();
		machine.setPhase(current, "preparing");
		machine.setPhase(current, "streaming");
		machine.setPhase(staleHandle, "finishing");
		expect(machine.status()).toMatchObject({ phase: "streaming", taskText: "next turn" });

		// First end() absorbs the force-ended turn's teardown; second end() releases next turn.
		machine.end();
		expect(machine.isBusy()).toBe(true);
		machine.end();
		machine.setPhase(current, "streaming");
		expect(machine.isBusy()).toBe(false);
	});

	it("advances markStreaming only from preparing and cannot revive a released turn", () => {
		const machine = new TurnStateMachine();
		machine.begin("turn");
		expect(machine.markStreaming()).toBe(false);
		expect(machine.phase()).toBe("dispatching");
		machine.setPhase(machine.current(), "preparing");
		expect(machine.markStreaming()).toBe(true);
		expect(machine.phase()).toBe("streaming");

		machine.forceEnd("watchdog");
		expect(machine.markStreaming()).toBe(false);
		expect(machine.isBusy()).toBe(false);
	});

	it("sticks requestStop across phase changes, clears on end, and ignores idle /stop", () => {
		const machine = new TurnStateMachine();
		machine.requestStop();
		expect(machine.isBusy()).toBe(false);
		machine.begin("turn");
		expect(machine.status().stopRequested).toBe(false);
		machine.requestStop();
		machine.setPhase(machine.current(), "streaming");
		expect(machine.status().stopRequested).toBe(true);
		machine.end();
		machine.begin("next turn");
		expect(machine.status().stopRequested).toBe(false);
	});

	it("warns but still takes over when a turn begins while one is running", () => {
		const onWarn = vi.fn();
		const machine = new TurnStateMachine(onWarn);
		machine.begin("first");
		machine.begin("second");
		expect(onWarn).toHaveBeenCalledWith(expect.stringContaining("turns must be serialized"));
		expect(machine.status().taskText).toBe("second");
	});

	it("hands out a status snapshot callers cannot mutate the machine through", () => {
		const machine = new TurnStateMachine();
		machine.begin("turn");
		const snapshot = machine.status();
		snapshot.phase = "streaming";
		snapshot.stopRequested = true;
		expect(machine.phase()).toBe("dispatching");
		expect(machine.status().stopRequested).toBe(false);
	});
});
