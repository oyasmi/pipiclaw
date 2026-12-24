import { describe, expect, it } from "vitest";
import { MAX_TOOL_OUTPUT_CHARS } from "../src/webapi/limits.js";
import type { ResponseRecord } from "../src/webapi/response-record.js";
import { LiveResponse, type LoggedEvent } from "../src/webapi/response-state.js";

const blank = (): ResponseRecord => ({
	id: "resp_1",
	conversation_id: "conv_1",
	owner: "ci",
	status: "in_progress",
	created_at: 1,
	completed_at: null,
	previous_response_id: null,
	background: false,
	metadata: null,
	input_items: [],
	output: [],
	usage: null,
	error: null,
	incomplete_details: null,
});
const usage = {
	input_tokens: 1,
	input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
	output_tokens: 1,
	output_tokens_details: { reasoning_tokens: 0 },
	total_tokens: 2,
};

function live() {
	const saved: ResponseRecord[] = [];
	const response = new LiveResponse(blank(), { persist: async (record) => void saved.push(record) }, true);
	const events: LoggedEvent[] = [];
	response.subscribe(0, { onEvent: (event) => events.push(event), onEnd: () => undefined });
	return { response, events, saved };
}

describe("LiveResponse event log", () => {
	it("orders what happened before announce after response.created, numbers every event, and replays from any point", () => {
		const { response, events } = live();
		response.appendReasoning("先思考");
		response.appendReasoning("一下");
		response.addReasoning("先思考一下");
		response.appendText("先看");
		response.appendText("一下");
		response.addMessage("commentary", "先看一下");
		response.announce("in_progress");
		response.complete(usage);

		expect(events[0]?.type).toBe("response.created");
		expect(events.at(-1)?.type).toBe("response.completed");
		expect(events.map((e) => e.sequence_number)).toEqual(events.map((_, index) => index));
		const types = events.map((e) => e.type);
		expect(types.indexOf("response.output_item.added")).toBeGreaterThan(types.indexOf("response.in_progress"));
		expect(events.filter((e) => e.type === "response.reasoning_summary_text.delta")).toHaveLength(2);
		expect(events.filter((e) => e.type === "response.output_text.delta")).toHaveLength(2);
		expect(events.filter((e) => e.type === "response.output_item.done")).toHaveLength(2);

		const replayed: LoggedEvent[] = [];
		response.subscribe(5, { onEvent: (event) => replayed.push(event), onEnd: () => undefined });
		expect(replayed.map((e) => e.sequence_number)).toEqual(events.slice(5).map((e) => e.sequence_number));
	});

	it("shows a failed tool as a failed mcp_call, cuts long output, closes a call left open, and ignores events after the end", () => {
		const { response, events, saved } = live();
		response.announce("in_progress");
		response.beginToolCall("a", "bash", { command: "false" });
		response.endToolCall("a", false, "x".repeat(MAX_TOOL_OUTPUT_CHARS + 500));
		response.beginToolCall("b", "bash", { command: "sleep 99" });
		response.addMessage("final_answer", "完成");
		response.complete(usage);
		response.addMessage("final_answer", "too late");

		const [failed, open] = response.record.output as Array<{ status: string; output: string | null; error: unknown }>;
		expect(failed.status).toBe("failed");
		expect(failed.output?.length).toBe(MAX_TOOL_OUTPUT_CHARS + 1);
		expect(failed.error).toMatchObject({ type: "mcp_tool_execution_error" });
		// A call still open when the turn ends is never left "in_progress" in what a client reads later.
		expect(open.status).not.toBe("in_progress");
		expect(response.snapshot().output_text).toBe("完成");
		expect(events.filter((e) => e.type === "response.completed")).toHaveLength(1);
		expect(saved.at(-1)?.status).toBe("completed");
	});

	it("releases events for non-replayable responses while preserving early events and sequence numbers for streams", () => {
		// Non-streaming, non-replayable: keeps zero events in log and releases on terminal.
		let nonStreamReleased = 0;
		const nonStream = new LiveResponse(
			blank(),
			{ persist: async () => undefined, onReleased: () => void nonStreamReleased++ },
			"none",
		);
		nonStream.announce("in_progress");
		for (let i = 0; i < 20; i++) nonStream.appendText(`chunk-${i}`);
		nonStream.addMessage("final_answer", "done");
		nonStream.complete(usage);
		expect(nonStream.logLength).toBe(0);
		expect(nonStream.snapshot().output_text).toBe("done");
		expect(nonStreamReleased).toBe(1);

		// Foreground stream (non-replayable): buffers early events before subscribe, frees log upon subscribe,
		// preserves monotonic sequence numbers, and releases once ended.
		let streamReleased = 0;
		const stream = new LiveResponse(
			blank(),
			{ persist: async () => undefined, onReleased: () => void streamReleased++ },
			"stream",
		);
		stream.announce("in_progress");
		stream.appendText("early-");
		expect(stream.logLength).toBeGreaterThan(0);
		const seen: LoggedEvent[] = [];
		let ended = false;
		stream.subscribe(0, {
			onEvent: (event) => seen.push(event),
			onEnd: () => {
				ended = true;
			},
		});
		expect(stream.logLength).toBe(0);
		stream.appendText("live");
		stream.addMessage("final_answer", "early-live");
		stream.complete(usage);
		expect(stream.logLength).toBe(0);
		expect(ended).toBe(true);
		expect(streamReleased).toBe(1);
		// Secondary fan-out observers (`consume: false`) must replay early skeleton events without
		// draining the log or releasing before the primary caller subscribes.
		let sharedReleased = 0;
		const shared = new LiveResponse(
			blank(),
			{ persist: async () => undefined, onReleased: () => void sharedReleased++ },
			"stream",
		);
		shared.announce("in_progress");
		const observerA: LoggedEvent[] = [];
		const observerB: LoggedEvent[] = [];
		shared.subscribe(0, { onEvent: (e) => observerA.push(e), onEnd: () => undefined }, { consume: false });
		shared.subscribe(0, { onEvent: (e) => observerB.push(e), onEnd: () => undefined }, { consume: false });
		expect(shared.logLength).toBe(2);
		expect(observerA.map((e) => e.type)).toEqual(["response.created", "response.in_progress"]);
		expect(observerB.map((e) => e.type)).toEqual(["response.created", "response.in_progress"]);
		const primary: LoggedEvent[] = [];
		shared.subscribe(0, { onEvent: (e) => primary.push(e), onEnd: () => undefined });
		expect(shared.logLength).toBe(0);
		expect(primary.map((e) => e.type)).toEqual(["response.created", "response.in_progress"]);
		shared.addMessage("final_answer", "ok");
		shared.complete(usage);
		expect(sharedReleased).toBe(1);
		expect(primary.at(-1)?.type).toBe("response.completed");
		expect(observerA.at(-1)?.type).toBe("response.completed");
		expect(observerB.at(-1)?.type).toBe("response.completed");

		// Synthetic/non-primary stream responses drain and release cleanly via `markStreamConsumed()`.
		let syntheticReleased = 0;
		const synthetic = new LiveResponse(
			blank(),
			{ persist: async () => undefined, onReleased: () => void syntheticReleased++ },
			"stream",
		);
		synthetic.announce("in_progress");
		const synEvents: LoggedEvent[] = [];
		synthetic.subscribe(0, { onEvent: (e) => synEvents.push(e), onEnd: () => undefined }, { consume: false });
		synthetic.markStreamConsumed();
		expect(synthetic.logLength).toBe(0);
		synthetic.addMessage("final_answer", "wake");
		synthetic.complete(usage);
		expect(syntheticReleased).toBe(1);
		expect(synEvents.map((e) => e.type)).toContain("response.created");
		expect(synEvents.at(-1)?.type).toBe("response.completed");
	});
});
