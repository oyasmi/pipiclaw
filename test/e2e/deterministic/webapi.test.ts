import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import OpenAI from "openai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChannelRunner } from "../../../src/agent/channel-runner.js";
import { generateWebApiKey as generateKey, hashWebApiKey as hashKey } from "../../../src/channel/config.js";
import { createDeskRecord } from "../../../src/desk/registry.js";
import { crash, startDaemon } from "../../support/daemon-process.js";
import { startMockProvider } from "../../support/mock-provider/server.js";
import { cleanupE2ETestHome, createDeterministicHome } from "../../support/setup.js";
import {
	createWebApiHarness,
	freePort,
	readJsonl,
	reply,
	WEBAPI_DESK,
	type WebApiHarness,
} from "../../support/webapi-harness.js";

describe("E2E deterministic: Web API", () => {
	let harness: WebApiHarness;
	afterEach(async () => {
		// W6 runs its own daemon process and creates no in-process harness.
		await harness?.shutdown();
		harness = undefined as unknown as WebApiHarness;
	});

	it("W1: socket and TCP run real turns, and a disconnected background stream resumes after its cursor", async () => {
		// Mutation check: drop the item-done event in ResponseTurn and the streamed message never completes.
		harness = await createWebApiHarness();
		harness.model.script.route({ name: "t", when: (r) => r.isMainTurn, respond: [reply.text("pong")], repeat: true });

		const stream = await harness.socket.responses.create({ model: "pipiclaw", input: "ping", stream: true });
		const types: string[] = [];
		for await (const event of stream) types.push(event.type);
		expect(types[0]).toBe("response.created");
		expect(types).toContain("response.output_text.delta");
		expect(types.at(-1)).toBe("response.completed");

		// Regression: JSON responses can have CORS headers while hijacked SSE replies lose them.
		// Mutation checked 2026-10-25: replacing raw.setHeader with reply.header makes W1 fail.
		const { data: browserStream, response: browserResponse } = await harness.tcp.responses
			.create(
				{ model: "pipiclaw", input: "browser", stream: true },
				{ headers: { Origin: "https://client.example" } },
			)
			.withResponse();
		let lastType: string | undefined;
		for await (const event of browserStream) lastType = event.type;
		expect(browserResponse.headers.get("access-control-allow-origin")).toBe("*");
		expect(lastType).toBe("response.completed");

		const done = await harness.tcp.responses.create({ model: "pipiclaw", input: "again" });
		expect(done.status).toBe("completed");
		expect(done.output_text).toBe("pong");

		// A dropped background SSE connection must leave its turn running; HTTP replay must
		// resume strictly after the caller's cursor, without losing or repeating output events.
		// Mutation checked 2026-10-27: replaying starting_after itself repeats an event and fails
		// the sequence assertion; cancelling background work on disconnect loses completion.
		const gate = harness.model.script.hold({ when: (r) => r.isMainTurn && r.lastUserText === "RESUME" });
		const background = await harness.tcp.responses.create({ input: "RESUME", background: true, stream: true });
		let id = "";
		let cursor = -1;
		try {
			for await (const event of background) {
				if (event.type !== "response.created") continue;
				id = event.response.id;
				cursor = event.sequence_number;
				await gate.arrived; // Close only after the turn has actually reached the provider.
				break; // The SDK aborts the HTTP stream when its iterator is closed.
			}
			expect(id).not.toBe("");
			const { data: resumed } = await harness.tcp.responses
				.retrieve(id, { stream: true, starting_after: cursor })
				.withResponse();
			gate.release();
			const received = [];
			for await (const event of resumed) received.push(event);
			expect(received.at(-1)?.type).toBe("response.completed");
			expect(received.map((event) => event.sequence_number)).toEqual(received.map((_, index) => cursor + index + 1));
			expect(received.some((event) => event.type === "response.output_text.delta")).toBe(true);
			const replay = await harness.tcp.responses.retrieve(id, { stream: true });
			const all = [];
			for await (const event of replay) all.push(event);
			expect(received).toEqual(all.filter((event) => event.sequence_number > cursor));
			expect((await harness.tcp.responses.retrieve(id)).status).toBe("completed");
			expect(harness.mainTurnRequests().filter((request) => request.lastUserText === "RESUME")).toHaveLength(1);
		} finally {
			gate.release();
		}
	});

	/** The caller's word in each main-turn request (the prompt around it carries runtime context). */
	const mainTurnWords = () =>
		harness.mainTurnRequests().map((r) => /\[test\]: (\w+)/.exec(r.lastUserText)?.[1] ?? r.lastUserText);
	const conversation = async () => (await harness.tcp.conversations.create({})).id;
	const settled = async (id: string) => {
		for (let attempt = 0; attempt < 400; attempt++) {
			const response = await harness.tcp.responses.retrieve(id);
			if (!["queued", "in_progress"].includes(response.status ?? "")) return response;
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		throw new Error(`response ${id} did not settle`);
	};

	it("W2: two background requests on one conversation run one after the other", async () => {
		// Mutation check: set the webapi transport policy to `whenBusy: "followUp"` and the second
		// message is merged into the first turn — it never queues and gets no output of its own.
		harness = await createWebApiHarness();
		const { script } = harness.model;
		script.route({
			name: "a",
			when: (r) => r.isMainTurn && r.lastUserText.includes("FIRST"),
			respond: [reply.text("answer-A")],
			repeat: true,
		});
		script.route({
			name: "b",
			when: (r) => r.isMainTurn && r.lastUserText.includes("SECOND"),
			respond: [reply.text("answer-B")],
			repeat: true,
		});
		const gate = script.hold({ when: (r) => r.isMainTurn && r.lastUserText.includes("FIRST") });
		const conv = await conversation();

		const first = await harness.tcp.responses.create({
			conversation: conv,
			input: "FIRST",
			background: true,
			instructions: "FIRST_ONLY_DIRECTIVE",
		});
		await gate.arrived;
		// The shape a history-replaying client (SideMind) sends in conversation mode: one user message
		// as parts, with a binary file. Regression: importing it as context skipped the desk turn
		// context and memory bootstrap and inlined the PDF's bytes as text.
		const second = await harness.tcp.responses.create({
			conversation: conv,
			input: [
				{
					role: "user",
					content: [
						{ type: "input_text", text: "SECOND" },
						{
							type: "input_file",
							filename: "report.pdf",
							file_data: `data:application/pdf;base64,${Buffer.from("%PDF-1.4\n\0\xff").toString("base64")}`,
						},
					],
				},
			],
			background: true,
			instructions: "SECOND_ONLY_DIRECTIVE",
		});
		expect(second.status).toBe("queued");
		expect(harness.mainTurnRequests()).toHaveLength(1);
		// A conversation with work running or waiting cannot be deleted under it.
		await expect(harness.tcp.conversations.delete(conv)).rejects.toMatchObject({ status: 409 });
		// A cursor taken while A runs and B waits must still reach A's answer afterwards (the queued
		// input stays hidden until A settles, so nothing is ever inserted before a held cursor).
		const early = await harness.tcp.conversations.items.list(conv, { order: "asc" });
		const cursor = early.data.at(-1)?.id;
		expect(JSON.stringify(early.data)).not.toContain("SECOND");
		gate.release();

		const [a, b] = [await settled(first.id), await settled(second.id)];
		expect([a.output_text, b.output_text]).toEqual(["answer-A", "answer-B"]);
		const rest = await harness.tcp.conversations.items.list(conv, {
			order: "asc",
			...(cursor ? { after: cursor } : {}),
		});
		expect(JSON.stringify(rest.data)).toContain("answer-A");
		expect(JSON.stringify(rest.data)).toContain("answer-B");
		expect(mainTurnWords()).toEqual(["FIRST", "SECOND"]);
		const [firstRequest, secondRequest] = harness.mainTurnRequests();
		expect(JSON.stringify(firstRequest.raw)).not.toContain("SECOND_ONLY_DIRECTIVE");
		expect(JSON.stringify(secondRequest.raw)).not.toContain("FIRST_ONLY_DIRECTIVE");
		// Mutation checked 2026-10-26: importing every structured input as context fails here.
		expect(JSON.stringify(secondRequest.raw)).toContain("SECOND_ONLY_DIRECTIVE");
		expect(firstRequest.lastUserText).toContain("<runtime_turn_context>");
		expect(secondRequest.lastUserText).toContain("<user_message>");
		expect(secondRequest.lastUserText).toMatch(/report\.pdf 已保存到 \S+/);
		harness.model.script.route({
			name: "third",
			when: (r) => r.isMainTurn && r.lastUserText.includes("THIRD"),
			respond: [reply.text("third answer")],
			repeat: true,
		});
		const unstored = await harness.tcp.responses.create({ conversation: conv, input: "THIRD", store: false });
		expect(unstored.status).toBe("completed");
		await harness.waitForIdle();
		await expect(harness.tcp.responses.retrieve(unstored.id)).rejects.toMatchObject({ status: 404 });
		expect(
			(await harness.tcp.conversations.items.list(conv)).data.some(
				(item) => item.type === "message" && item.role === "user" && JSON.stringify(item).includes("THIRD"),
			),
		).toBe(true);

		// Deleting the idle conversation releases its channel for good: the binding goes (so no
		// memory pass, recovery scan or task delivery keeps visiting it) and so does its history.
		// Mutation checked 2026-10-26: skipping `closeChannel` leaves the binding and fails here.
		const bindingsPath = join(harness.workspaceDir, "desk-bindings.json");
		expect(readFileSync(bindingsPath, "utf8")).toContain(conv);
		expect(await harness.tcp.conversations.delete(conv)).toMatchObject({ id: conv, deleted: true });
		expect(readFileSync(bindingsPath, "utf8")).not.toContain(conv);
		expect(existsSync(join(harness.stateDir, "conversations", conv))).toBe(false);
		await expect(harness.tcp.conversations.retrieve(conv)).rejects.toMatchObject({ status: 404 });
		await expect(harness.tcp.responses.retrieve(first.id)).rejects.toMatchObject({ status: 404 });
		await expect(harness.tcp.responses.create({ conversation: conv, input: "AGAIN" })).rejects.toMatchObject({
			status: 404,
		});
	});

	it("W3: a steer over WebSocket ends the running response as steered and continues in a successor", async () => {
		// Mutation check: make the split a no-op (keep forwarding the steered turn on the first
		// response) and no `response.incomplete` arrives and the successor's input_items stay empty.
		harness = await createWebApiHarness();
		const { script } = harness.model;
		script.route({
			name: "steered",
			when: (r) => r.isMainTurn && r.lastUserText.includes("STEER_TEXT"),
			respond: [reply.text("steered-done")],
			repeat: true,
		});
		script.route({
			name: "start",
			when: (r) => r.isMainTurn,
			respond: [reply.toolCall("bash", { command: "echo hi" }), reply.text("unsteered-done")],
			repeat: true,
		});
		const gate = script.hold({ when: (r) => r.isMainTurn && !r.lastUserText.includes("STEER_TEXT") });

		const ws = harness.openWebSocket("tcp");
		const events: Array<{
			type: string;
			response?: {
				id: string;
				status: string;
				previous_response_id?: string | null;
				incomplete_details?: { reason: string } | null;
			};
		}> = [];
		ws.on("event", (event) => events.push(event as never));
		ws.send({ type: "response.create", model: "pipiclaw", conversation: await conversation(), input: "START" });
		await gate.arrived;
		const firstId = events.find((e) => e.type === "response.created")?.response?.id;
		expect(firstId).toBeDefined();
		await vi.waitFor(() => expect(events.some((e) => e.type === "response.in_progress")).toBe(true));
		ws.send({ type: "response.steer", previous_response_id: firstId, input: "STEER_TEXT" } as never);
		await vi.waitFor(() => expect(events.some((e) => e.type === "response.steer.accepted")).toBe(true));
		// A second steer accepted in the same window must also get its own successor.
		ws.send({ type: "response.steer", previous_response_id: firstId, input: "STEER_TEXT_B" } as never);
		await vi.waitFor(() => expect(events.filter((e) => e.type === "response.steer.accepted")).toHaveLength(2));
		gate.release();
		await vi.waitFor(() => expect(events.filter((e) => e.type === "response.completed")).toHaveLength(1), {
			timeout: 15_000,
		});
		ws.close();

		const incompletes = events.filter((e) => e.type === "response.incomplete");
		expect(incompletes[0]?.response).toMatchObject({ id: firstId, incomplete_details: { reason: "steered" } });
		expect(incompletes).toHaveLength(2);
		const middle = incompletes[1]?.response;
		expect(middle?.previous_response_id).toBe(firstId);
		const successor = events.find((e) => e.type === "response.completed")?.response;
		expect(successor?.previous_response_id).toBe(middle?.id);
		expect(successor?.id).not.toBe(firstId);
		const items = await harness.tcp.responses.inputItems.list(successor?.id as string);
		expect(JSON.stringify(items.data)).toContain("STEER_TEXT_B");
		expect(JSON.stringify(harness.mainTurnRequests().at(-1)?.messages)).toContain("STEER_TEXT_B");
		expect(JSON.stringify(harness.mainTurnRequests().at(-1)?.messages)).toContain("STEER_TEXT");
		await harness.waitForIdle();
	});

	it("W4: cancelling a queued response never reaches the model; cancelling the running one stops it", async () => {
		// Mutation check: make cancel a no-op for queued responses and the queued message runs
		// after the first one ends — the provider sees a second request.
		harness = await createWebApiHarness();
		const { script } = harness.model;
		script.route({ name: "any", when: (r) => r.isMainTurn, respond: [reply.text("fine")], repeat: true });
		const gate = script.hold({ when: (r) => r.isMainTurn && r.lastUserText.includes("RUNNING") });
		const conv = await conversation();

		const running = await harness.tcp.responses.create({ conversation: conv, input: "RUNNING", background: true });
		await gate.arrived;
		const queued = await harness.tcp.responses.create({ conversation: conv, input: "QUEUED", background: true });
		expect(queued.status).toBe("queued");
		expect((await harness.tcp.responses.cancel(queued.id)).status).toBe("cancelled");
		// Cancelling twice is not an error.
		expect((await harness.tcp.responses.cancel(queued.id)).status).toBe("cancelled");
		expect((await harness.tcp.responses.cancel(running.id)).status).toBe("cancelled");
		gate.release();
		await harness.waitForIdle();

		expect((await settled(running.id)).status).toBe("cancelled");
		expect(mainTurnWords()).toEqual(["RUNNING"]);
		// A synchronous request cannot be cancelled by id: the caller closes the connection instead.
		const sync = await harness.tcp.responses.create({ conversation: conv, input: "AFTER" });
		await expect(harness.tcp.responses.cancel(sync.id)).rejects.toMatchObject({ status: 400 });

		// A graceful restart lets a running response finish inside the grace window instead of
		// failing it the moment shutdown begins (transports used to close before turns drained).
		// Mutation check 2026-10-26: moving `transports.stopAll()` back before the wait makes this
		// response end `failed` ("服务关闭").
		const drain = script.hold({ when: (r) => r.isMainTurn && r.lastUserText.includes("DRAIN") });
		const draining = await harness.tcp.responses.create({ conversation: conv, input: "DRAIN", background: true });
		await drain.arrived;
		const restarted = harness.restart();
		// Admission closes first: a new request is refused with 503 while the held turn still runs
		// and its response can still be read. (A `/status` probe answers without a turn of its own.)
		for (;;) {
			const status = await harness.tcp.responses.create({ conversation: conv, input: "/status" }).then(
				() => 200,
				(error: { status?: number }) => {
					if (error.status === undefined) throw error;
					return error.status;
				},
			);
			if (status === 503) break;
		}
		expect((await harness.tcp.responses.retrieve(draining.id)).status).toBe("in_progress");
		drain.release();
		await restarted;
		expect((await settled(draining.id)).status).toBe("completed");
	});

	it("W5: a finished background job surfaces as a new response with no input", async () => {
		// Mutation check: make WebApiTransport.openTurn ignore turns without a ref and the wake's
		// answer is lost — the conversation never gets the second response.
		harness = await createWebApiHarness({ services: true });
		const { script } = harness.model;
		script.route({
			name: "start-job",
			when: (r) => r.isMainTurn && r.lastUserText.includes("RUN_JOB"),
			respond: [reply.toolCall("bash", { command: "echo JOB_MARK_5521", async: true }), reply.text("started")],
			repeat: true,
		});
		script.route({
			name: "saw-job",
			when: (r) => r.isMainTurn && r.lastUserText.includes("JOB_MARK_5521"),
			respond: [reply.text("the job finished")],
			repeat: true,
		});
		const conv = await conversation();

		const first = await harness.tcp.responses.create({ conversation: conv, input: "RUN_JOB" });
		expect(first.output_text).toBe("started");
		await vi.waitFor(
			async () => {
				const items = await harness.tcp.conversations.items.list(conv);
				expect(JSON.stringify(items.data)).toContain("the job finished");
			},
			{ timeout: 20_000 },
		);

		await harness.waitForIdle();
		const snapshots = readJsonl(join(harness.stateDir, "conversations", conv, "responses.jsonl")) as Array<{
			id: string;
			status: string;
			input_items: unknown[];
		}>;
		const last = new Map(snapshots.map((snapshot) => [snapshot.id, snapshot]));
		expect([...last.values()].map((r) => [r.status, r.input_items.length])).toEqual([
			["completed", 1],
			// The wake text the model saw is not shown as input: the response has none.
			["completed", 0],
		]);
	});

	it("W6: a response running when the daemon is killed is failed after restart, and not re-run", async () => {
		// Mutation check: have WebApiStore.load skip the interrupted-response sweep and the
		// restarted daemon still reports the response as in_progress.
		const model = await startMockProvider();
		const home = createDeterministicHome({ mockBaseUrl: model.baseUrl });
		createDeskRecord(home.workspaceDir, WEBAPI_DESK, new Date());
		const key = generateKey();
		const port = await freePort();
		const client = new OpenAI({ apiKey: key, baseURL: `http://127.0.0.1:${port}/v1`, maxRetries: 0 });
		let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
		try {
			model.script.route({
				name: "any",
				when: (r) => r.isMainTurn,
				respond: [reply.text("never delivered")],
				repeat: true,
			});
			const gate = model.script.hold({ when: (r) => r.isMainTurn });
			daemon = await startDaemon(home.homeDir, "./webapi-worker.mjs", [String(port), hashKey(key)]);
			const conv = await client.conversations.create({});
			const response = await client.responses.create({ conversation: conv.id, input: "RUN", background: true });
			await gate.arrived;
			await crash(daemon.child);
			gate.release();

			daemon = await startDaemon(home.homeDir, "./webapi-worker.mjs", [String(port), hashKey(key)]);
			const after = await client.responses.retrieve(response.id);
			expect(after.status).toBe("failed");
			expect(after.error?.message).toMatch(/重启/);
			// Its tools may already have had effects, so it is never run again.
			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(model.requests.filter((r) => r.isMainTurn)).toHaveLength(1);
		} finally {
			if (daemon) await crash(daemon.child);
			await model.close();
			cleanupE2ETestHome(home.homeDir);
		}
	});

	it("W10: separates internal wake injections from human steers across mixed ordering, unconsumed error handoff, and cancel", async () => {
		// Regression class: internal background wakes injected via `agent.steer` incremented
		// `userMessagesStarted`, emitting `steer.applied` and prematurely splitting Web API Responses
		// (consuming pending human steers); `takeInjectedWakeSettlement` also called `clearSteeringQueue()`
		// indiscriminately, wiping unapplied human steers.
		// Mutation check: emit `steer.applied` for wake-tagged messages -> Case 1 fails because R0 splits
		// before the human steer runs, and Case 2 emits 3 `response.incomplete` events instead of 2.
		harness = await createWebApiHarness({ services: true });
		const { script } = harness.model;
		const conv = await conversation();
		const channelId = `webapi:${conv}`;
		const jobManager = harness.runtime.jobs.get(WEBAPI_DESK);

		// Deterministic barrier observing real `WakeInjector -> ChannelRunner.injectWake` landings.
		const origInjectWake = ChannelRunner.prototype.injectWake;
		const injectWaiters: Array<(text: string) => void> = [];
		const injectSpy = vi.spyOn(ChannelRunner.prototype, "injectWake").mockImplementation(async function (
			this: ChannelRunner,
			text,
			items,
		) {
			const accepted = await origInjectWake.call(this, text, items);
			if (accepted) {
				for (const waiter of [...injectWaiters]) waiter(text);
			}
			return accepted;
		});
		const awaitInjectedWake = (marker: string): Promise<void> =>
			new Promise<void>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error(`Timed out waiting for injected wake ${marker}`)), 10_000);
				const onInject = (text: string) => {
					if (!text.includes(marker)) return;
					clearTimeout(timer);
					const idx = injectWaiters.indexOf(onInject);
					if (idx >= 0) injectWaiters.splice(idx, 1);
					resolve();
				};
				injectWaiters.push(onInject);
			});

		try {
			// --- Case 1: Job wake injected FIRST, then human steer S1 queued ---
			script.route({
				name: "w7-c1-start",
				when: (r) => r.isMainTurn && r.lastUserText.includes("W7_CASE1_START"),
				respond: [reply.text("c1-step1-commentary")],
			});
			script.route({
				name: "w7-c1-job",
				when: (r) => r.isMainTurn && r.lastUserText.includes("W7_JOB_WAKE_1"),
				respond: [reply.text("c1-saw-job")],
			});
			script.route({
				name: "w7-c1-human",
				when: (r) => r.isMainTurn && r.lastUserText.includes("W7_HUMAN_STEER_1"),
				respond: [reply.text("c1-saw-human")],
			});

			const c1Gate1 = script.hold({ when: (r) => r.isMainTurn && r.lastUserText.includes("W7_CASE1_START") });
			const c1GateJob = script.hold({ when: (r) => r.isMainTurn && r.lastUserText.includes("W7_JOB_WAKE_1") });
			const ws1 = harness.openWebSocket("tcp");
			type WsEvt = {
				type: string;
				response?: {
					id: string;
					status: string;
					previous_response_id?: string | null;
					incomplete_details?: { reason: string } | null;
					output?: Array<{ content?: Array<{ text?: string }> }>;
				};
			};
			const c1Events: WsEvt[] = [];
			ws1.on("event", (e) => c1Events.push(e as WsEvt));

			try {
				ws1.send({ type: "response.create", model: "pipiclaw", conversation: conv, input: "W7_CASE1_START" });
				await c1Gate1.arrived;
				const r0Id = c1Events.find((e) => e.type === "response.created")!.response!.id;
				await vi.waitFor(() => expect(c1Events.some((e) => e.type === "response.in_progress")).toBe(true));

				// Start a real background job whose completion flows through DurableDispatch -> WakeInjector -> injectWake.
				const injected1 = awaitInjectedWake("W7_JOB_WAKE_1");
				await jobManager.start("printf 'W7_JOB_WAKE_1\\n'", "w7-job-1", 60, { channelId, notify: true });
				await injected1;

				// Then send human steer S1 over WebSocket.
				ws1.send({ type: "response.steer", previous_response_id: r0Id, input: "W7_HUMAN_STEER_1" } as never);
				await vi.waitFor(() => expect(c1Events.some((e) => e.type === "response.steer.accepted")).toBe(true));

				// Release step 1 -> SDK drains job wake FIRST -> provider receives W7_JOB_WAKE_1 and holds!
				c1Gate1.release();
				const jobReq = await c1GateJob.arrived;
				expect(jobReq.lastUserText).toContain("W7_JOB_WAKE_1");
				expect(jobReq.lastUserText).not.toContain("W7_HUMAN_STEER_1");
				// CRITICAL: R0 must NOT have ended `incomplete` when the internal job wake ran!
				await new Promise((r) => setTimeout(r, 30));
				expect(c1Events.filter((e) => e.type === "response.incomplete")).toHaveLength(0);

				// Now release the job step -> SDK drains human steer S1 -> R0 splits ONCE -> S1 completes!
				c1GateJob.release();
				await vi.waitFor(() => expect(c1Events.some((e) => e.type === "response.completed")).toBe(true), {
					timeout: 15_000,
				});

				const c1Incompletes = c1Events.filter((e) => e.type === "response.incomplete");
				expect(c1Incompletes).toHaveLength(1);
				expect(c1Incompletes[0]!.response).toMatchObject({
					id: r0Id,
					incomplete_details: { reason: "steered" },
				});
				const c1Completed = c1Events.find((e) => e.type === "response.completed")!.response!;
				expect(c1Completed.previous_response_id).toBe(r0Id);
				expect(JSON.stringify(c1Completed.output)).toContain("c1-saw-human");
				const s1Inputs = await harness.tcp.responses.inputItems.list(c1Completed.id);
				expect(JSON.stringify(s1Inputs.data)).toContain("W7_HUMAN_STEER_1");
			} finally {
				c1Gate1.release();
				c1GateJob.release();
				ws1.close();
			}
			await harness.waitForIdle();

			// --- Case 2: Two human steers bracketing one internal wake (S_A -> jobWake -> S_B) ---
			script.route({
				name: "w7-c2-start",
				when: (r) => r.isMainTurn && r.lastUserText.includes("W7_CASE2_START"),
				respond: [reply.text("c2-start")],
			});
			script.route({
				name: "w7-c2-sa",
				when: (r) => r.isMainTurn && r.lastUserText.includes("W7_STEER_A"),
				respond: [reply.text("c2-sa")],
			});
			script.route({
				name: "w7-c2-job",
				when: (r) => r.isMainTurn && r.lastUserText.includes("W7_JOB_MID"),
				respond: [reply.text("c2-mid")],
			});
			script.route({
				name: "w7-c2-sb",
				when: (r) => r.isMainTurn && r.lastUserText.includes("W7_STEER_B"),
				respond: [reply.text("c2-sb-final")],
			});

			const c2Gate = script.hold({ when: (r) => r.isMainTurn && r.lastUserText.includes("W7_CASE2_START") });
			const ws2 = harness.openWebSocket("tcp");
			const c2Events: WsEvt[] = [];
			ws2.on("event", (e) => c2Events.push(e as WsEvt));
			try {
				ws2.send({ type: "response.create", model: "pipiclaw", conversation: conv, input: "W7_CASE2_START" });
				await c2Gate.arrived;
				const baseId = c2Events.find((e) => e.type === "response.created")!.response!.id;
				await vi.waitFor(() => expect(c2Events.some((e) => e.type === "response.in_progress")).toBe(true));

				ws2.send({ type: "response.steer", previous_response_id: baseId, input: "W7_STEER_A" } as never);
				await vi.waitFor(() =>
					expect(c2Events.filter((e) => e.type === "response.steer.accepted")).toHaveLength(1),
				);

				const injected2 = awaitInjectedWake("W7_JOB_MID");
				await jobManager.start("printf 'W7_JOB_MID\\n'", "w7-job-2", 60, { channelId, notify: true });
				await injected2;

				ws2.send({ type: "response.steer", previous_response_id: baseId, input: "W7_STEER_B" } as never);
				await vi.waitFor(() =>
					expect(c2Events.filter((e) => e.type === "response.steer.accepted")).toHaveLength(2),
				);

				c2Gate.release();
				await vi.waitFor(() => expect(c2Events.some((e) => e.type === "response.completed")).toBe(true), {
					timeout: 15_000,
				});

				// Exactly 2 splits (base -> S_A -> S_B); middle internal wake caused ZERO splits!
				const c2Incompletes = c2Events.filter((e) => e.type === "response.incomplete");
				expect(c2Incompletes).toHaveLength(2);
				expect(c2Incompletes[0]!.response!.id).toBe(baseId);
				const saId = c2Incompletes[1]!.response!.id;
				expect(c2Incompletes[1]!.response!.previous_response_id).toBe(baseId);
				const sbResp = c2Events.find((e) => e.type === "response.completed")!.response!;
				expect(sbResp.previous_response_id).toBe(saId);
				expect(JSON.stringify(sbResp.output)).toContain("c2-sb-final");
			} finally {
				c2Gate.release();
				ws2.close();
			}
			await harness.waitForIdle();

			// --- Case 3: Mid-turn error continuation with queued [jobWake, humanSteer] ---
			// When a step hits a non-retryable error while both an internal wake and a human steer are
			// queued, SDK post-run continuation drains the wake WITHOUT splitting and splits ONCE on the
			// human steer.
			const conv3 = await conversation();
			const channel3 = `webapi:${conv3}`;
			script.route({
				name: "w7-c3-handoff",
				when: (r) => r.isMainTurn && r.lastUserText.includes("W7_STEER_SURVIVES"),
				respond: [reply.text("c3-handoff-ok")],
				repeat: true,
			});
			script.route({
				name: "w7-c3-requeued-wake",
				when: (r) => r.isMainTurn && r.lastUserText.includes("W7_UNCONSUMED_WAKE"),
				respond: [reply.text("c3-wake-redelivered")],
				repeat: true,
			});
			script.route({
				name: "w7-c3-step1-tool",
				when: (r) =>
					r.isMainTurn && r.lastUserText.includes("W7_CASE3_FAIL") && !r.messages.some((m) => m.role === "tool"),
				respond: [reply.toolCall("bash", { command: "echo c3_step1" })],
			});
			script.route({
				name: "w7-c3-step2-fail",
				when: (r) =>
					r.isMainTurn && r.lastUserText.includes("W7_CASE3_FAIL") && r.messages.some((m) => m.role === "tool"),
				respond: [{ steps: [], httpStatus: 400 }],
				repeat: true,
			});
			const c3Gate = script.hold({
				when: (r) =>
					r.isMainTurn && r.lastUserText.includes("W7_CASE3_FAIL") && r.messages.some((m) => m.role === "tool"),
			});
			const ws3 = harness.openWebSocket("tcp");
			ws3.on("error", () => undefined);
			const c3Events: WsEvt[] = [];
			ws3.on("event", (e) => c3Events.push(e as WsEvt));
			try {
				ws3.send({ type: "response.create", model: "pipiclaw", conversation: conv3, input: "W7_CASE3_FAIL" });
				await c3Gate.arrived;
				const base3Id = c3Events.find((e) => e.type === "response.created")!.response!.id;
				await vi.waitFor(() => expect(c3Events.some((e) => e.type === "response.in_progress")).toBe(true));

				const injected3 = awaitInjectedWake("W7_UNCONSUMED_WAKE");
				await jobManager.start("printf 'W7_UNCONSUMED_WAKE\\n'", "w7-job-3", 60, {
					channelId: channel3,
					notify: true,
				});
				await injected3;

				ws3.send({ type: "response.steer", previous_response_id: base3Id, input: "W7_STEER_SURVIVES" } as never);
				await vi.waitFor(() => expect(c3Events.some((e) => e.type === "response.steer.accepted")).toBe(true));

				c3Gate.release();
				await vi.waitFor(() => expect(c3Events.some((e) => e.type === "response.completed")).toBe(true), {
					timeout: 15_000,
				});
				// Wake did NOT split base3Id; human steer split base3Id ONCE into successor!
				const c3Incompletes = c3Events.filter((e) => e.type === "response.incomplete");
				expect(c3Incompletes).toHaveLength(1);
				expect(c3Incompletes[0]!.response).toMatchObject({
					id: base3Id,
					incomplete_details: { reason: "steered" },
				});
				const survived = c3Events.find((e) => e.type === "response.completed")!.response!;
				expect(survived.previous_response_id).toBe(base3Id);
				expect(JSON.stringify(survived.output)).toContain("c3-handoff-ok");
			} finally {
				c3Gate.release();
				ws3.close();
			}
			await harness.waitForIdle();

			// --- Case 4: Cancel discards queued steer + clears unconsumed wake residue ---
			const conv4 = await conversation();
			const channel4 = `webapi:${conv4}`;
			script.route({
				name: "w7-c4-cancel",
				when: (r) => r.isMainTurn && r.lastUserText.includes("W7_CASE4_CANCEL"),
				respond: [reply.text("never")],
				repeat: true,
			});
			script.route({
				name: "w7-c4-wake",
				when: (r) => r.isMainTurn && r.lastUserText.includes("W7_CANCEL_WAKE"),
				respond: [reply.text("[SILENT]")],
				repeat: true,
			});
			script.route({
				name: "w7-c4-steer",
				when: (r) => r.isMainTurn && r.lastUserText.includes("W7_CANCELLED_STEER"),
				respond: [reply.text("must-not-run")],
				repeat: true,
			});
			script.route({
				name: "w7-c4-after",
				when: (r) => r.isMainTurn && r.lastUserText.includes("W7_AFTER_CANCEL"),
				respond: [reply.text("c4-clean")],
			});
			const c4Gate = script.hold({ when: (r) => r.isMainTurn && r.lastUserText.includes("W7_CASE4_CANCEL") });
			const ws4 = harness.openWebSocket("tcp");
			const c4Events: WsEvt[] = [];
			ws4.on("event", (e) => c4Events.push(e as WsEvt));
			try {
				ws4.send({ type: "response.create", model: "pipiclaw", conversation: conv4, input: "W7_CASE4_CANCEL" });
				await c4Gate.arrived;
				const cancelId = c4Events.find((e) => e.type === "response.created")!.response!.id;
				await vi.waitFor(() => expect(c4Events.some((e) => e.type === "response.in_progress")).toBe(true));

				const injected4 = awaitInjectedWake("W7_CANCEL_WAKE");
				await jobManager.start("printf 'W7_CANCEL_WAKE\\n'", "w7-job-4", 60, {
					channelId: channel4,
					notify: true,
				});
				await injected4;

				ws4.send({ type: "response.steer", previous_response_id: cancelId, input: "W7_CANCELLED_STEER" } as never);
				await vi.waitFor(() => expect(c4Events.some((e) => e.type === "response.steer.accepted")).toBe(true));

				ws4.send({ type: "response.cancel", response_id: cancelId } as never);
				await vi.waitFor(async () =>
					expect((await harness.tcp.responses.retrieve(cancelId)).status).toBe("cancelled"),
				);
				c4Gate.release();
				await harness.waitForIdle();
				expect(harness.mainTurnRequests().some((r) => r.lastUserText.includes("W7_CANCELLED_STEER"))).toBe(false);

				// Next fresh turn on conv4 sees ZERO leaked cancelled steer or stale wake residue.
				const afterResp = await harness.tcp.responses.create({ conversation: conv4, input: "W7_AFTER_CANCEL" });
				expect(afterResp.output_text).toBe("c4-clean");
				const afterReq = harness.mainTurnRequests().find((r) => r.matchedRoute === "w7-c4-after")!;
				expect(JSON.stringify(afterReq.messages)).not.toContain("W7_CANCELLED_STEER");
			} finally {
				c4Gate.release();
				ws4.close();
			}
		} finally {
			injectSpy.mockRestore();
		}
	}, 25_000);
});
