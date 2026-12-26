import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseScheduledEventContent } from "../src/events/parse.js";
import type { SecurityConfig } from "../src/security/types.js";
import { type EventDefinitionInput, type EventManageToolOptions, manageEvent } from "../src/tools/event-manage.js";

function guard(overrides: Partial<SecurityConfig["commandGuard"]> = {}): SecurityConfig["commandGuard"] {
	return { enabled: true, additionalDenyPatterns: [], allowPatterns: [], ...overrides };
}

function futureIso(minutesFromNow: number): string {
	return new Date(Date.now() + minutesFromNow * 60_000).toISOString();
}

let workspaceDir: string;
let eventsDir: string;

function opts(overrides: Partial<EventManageToolOptions> = {}): EventManageToolOptions {
	return {
		deskDir: workspaceDir,
		channelId: "dingtalk:dm:1",
		tasksEnabled: true,
		commandGuardConfig: guard(),
		...overrides,
	};
}

async function listEventFiles(): Promise<string[]> {
	if (!existsSync(eventsDir)) return [];
	return (await readdir(eventsDir)).sort();
}

beforeEach(async () => {
	workspaceDir = await mkdtemp(join(tmpdir(), "event-manage-"));
	eventsDir = join(workspaceDir, "events");
});

afterEach(async () => {
	await rm(workspaceDir, { recursive: true, force: true });
});

const validPeriodic: EventDefinitionInput = {
	type: "periodic",
	text: "推进任务 weekly-report",
	schedule: "0 10 * * 1",
};

describe("manageEvent task templates (spec 052, D2)", () => {
	const task = { title: "周报", goal: "写周报并发给我", dod: "- [ ] 已发送", items: [{ text: "收集素材" }] };

	it("persists task templates and warns only when saving one with tasks disabled", async () => {
		const disabled = opts({ tasksEnabled: false });
		const template = {
			name: "weekly-report",
			definition: { type: "periodic", schedule: "0 9 * * 1", task: { ...task, mode: "evolve" } },
		} satisfies { name: string; definition: EventDefinitionInput };
		const created = await manageEvent(disabled, { action: "create", ...template });
		expect(created.notice).toContain("tools.tasks.enabled");
		const parsed = parseScheduledEventContent(
			await readFile(join(eventsDir, "weekly-report.json"), "utf-8"),
			"w.json",
		);
		expect(parsed.task?.title).toBe("周报");
		expect(parsed.task?.mode).toBe("evolve");
		expect(parsed.text).toBeUndefined();
		expect(parsed.channelId).toBe("dingtalk:dm:1");

		const update = { action: "update", ...template } as const;
		expect((await manageEvent(disabled, update)).notice).toContain("tools.tasks.enabled");
		expect((await manageEvent(opts(), update)).notice).not.toContain("tools.tasks.enabled");
		expect((await manageEvent(disabled, { ...update, definition: validPeriodic })).notice).not.toContain(
			"tools.tasks.enabled",
		);
	});

	it("refuses a definition that carries both `text` and `task`, or neither, without writing a file", async () => {
		await expect(
			manageEvent(opts(), {
				action: "create",
				name: "both",
				definition: { type: "periodic", schedule: "0 9 * * 1", text: "hi", task },
			}),
		).rejects.toThrow(/exactly one of/);
		await expect(
			manageEvent(opts(), {
				action: "create",
				name: "neither",
				definition: { type: "periodic", schedule: "0 9 * * 1" },
			}),
		).rejects.toThrow(/"text" or "task"/);
		expect(await listEventFiles()).toEqual([]);
	});

	it("applies task_create's contract rules to the template", async () => {
		await expect(
			manageEvent(opts(), {
				action: "create",
				name: "prose-dod",
				definition: { type: "periodic", schedule: "0 9 * * 1", task: { ...task, dod: "just do it" } },
			}),
		).rejects.toThrow(/no checklist items/);
		await expect(
			manageEvent(opts(), {
				action: "create",
				name: "bad-opt-template",
				definition: {
					type: "periodic",
					schedule: "0 9 * * 1",
					task: {
						title: "opt",
						goal: "speed up",
						mode: "optimize",
						optimize: {
							evalCommand: "node eval.js",
							direction: "min",
							immutablePaths: ["eval.js"],
							minDelta: 0,
							maxPlateau: 4,
							maxPivots: 1,
							evalTimeoutSec: 120,
						},
					},
				},
			}),
		).rejects.toThrow(/mode "optimize" is not supported in scheduled event templates/);
		expect(await listEventFiles()).toEqual([]);
	});
});

describe("manageEvent create", () => {
	it("writes valid periodic and one-shot events that the watcher parser can load back, binding the channel itself", async () => {
		const result = await manageEvent(opts(), {
			action: "create",
			name: "task.dm1.weekly-report.schedule",
			definition: validPeriodic,
		});
		expect(result.eventType).toBe("periodic");
		expect(await listEventFiles()).toEqual(["task.dm1.weekly-report.schedule.json"]);
		const onDisk = await readFile(join(eventsDir, "task.dm1.weekly-report.schedule.json"), "utf-8");
		expect(onDisk).not.toContain("timezone");
		const parsed = parseScheduledEventContent(onDisk, "x.json");
		expect(parsed.type).toBe("periodic");
		expect(parsed.channelId).toBe("dingtalk:dm:1"); // bound by the tool, not supplied by the model

		const oneShot = await manageEvent(opts(), {
			action: "create",
			name: "task.dm1.weekly-report.checkin",
			definition: { type: "one-shot", text: "回访", at: futureIso(30) },
		});
		expect(oneShot.eventType).toBe("one-shot");
		expect(oneShot.channelId).toBe("dingtalk:dm:1");
	});

	it("normalizes .json suffix (foo === foo.json)", async () => {
		await manageEvent(opts(), {
			action: "create",
			name: "foo",
			definition: { type: "one-shot", text: "x", at: futureIso(30) },
		});
		await expect(
			manageEvent(opts(), {
				action: "create",
				name: "foo.json",
				definition: { type: "one-shot", text: "y", at: futureIso(30) },
			}),
		).rejects.toThrow(/already exists/);
	});

	it("turns a missing discriminated field into a recoverable error without writing a file (batch 3.6)", async () => {
		await expect(
			manageEvent(opts(), { action: "create", name: "bad", definition: { type: "one-shot", text: "x" } }),
		).rejects.toThrow(/needs "at"/);
		await expect(
			manageEvent(opts(), { action: "create", name: "bad", definition: { type: "periodic", text: "x" } }),
		).rejects.toThrow(/needs "schedule"/);
		await expect(
			manageEvent(opts(), { action: "create", name: "bad", definition: { type: "immediate", text: "x" } }),
		).rejects.toMatchObject({ name: "RecoverableToolError", message: expect.stringMatching(/current turn/) });
		expect(await listEventFiles()).toEqual([]);
	});

	it("delegates create-time rejection of each validator boundary to the shared validator", async () => {
		const boundaries: Array<[string, EventDefinitionInput, RegExp]> = [
			["a one-shot sooner than 2 minutes out", { type: "one-shot", text: "x", at: futureIso(1) }, /2 minutes/],
			[
				"a one-shot beyond the Node timer limit",
				{ type: "one-shot", text: "x", at: futureIso(36_000) },
				/24\.8 days/,
			],
			[
				"a periodic cron firing more often than every 30 minutes",
				{ type: "periodic", text: "x", schedule: "* * * * *" },
				/30 minutes/,
			],
			["an invalid cron schedule", { type: "periodic", text: "x", schedule: "not a cron" }, /cron/i],
		];
		for (const [label, definition, expectedError] of boundaries) {
			await expect(manageEvent(opts(), { action: "create", name: "rejected", definition }), label).rejects.toThrow(
				expectedError,
			);
			expect(await listEventFiles()).toEqual([]);
		}
	});

	it("allows a sub-30-minute periodic cron when it carries a preAction gate", async () => {
		const result = await manageEvent(opts(), {
			action: "create",
			name: "task.dm1.demo.sensor",
			definition: {
				type: "periodic",
				text: "x",
				schedule: "*/10 * * * *",
				preAction: { type: "bash", command: "echo hi" },
			},
		});
		expect(result.eventType).toBe("periodic");
		expect(await listEventFiles()).toEqual(["task.dm1.demo.sensor.json"]);
	});

	it("maps the schema's timeoutMs onto the on-disk preAction.timeout (ms) and round-trips through show -> update", async () => {
		await manageEvent(opts(), {
			action: "create",
			name: "task.dm1.demo.gated",
			definition: {
				type: "one-shot",
				text: "x",
				at: futureIso(30),
				preAction: { type: "bash", command: "echo hi", timeoutMs: 4000 },
			},
		});
		const onDisk = JSON.parse(await readFile(join(eventsDir, "task.dm1.demo.gated.json"), "utf-8"));
		expect(onDisk.preAction).toMatchObject({ type: "bash", command: "echo hi", timeout: 4000 });

		// `show` projects `timeoutMs` so feeding its JSON back into `update` preserves the custom timeout.
		const shown = JSON.parse(
			(await manageEvent(opts(), { action: "show", name: "task.dm1.demo.gated" })).notice,
		) as Record<string, unknown>;
		expect(shown.preAction).toMatchObject({ type: "bash", command: "echo hi", timeoutMs: 4000 });
		expect(shown.preAction).not.toHaveProperty("timeout");
		const { channelId: _ignored, ...roundTripDef } = shown;
		await manageEvent(opts(), {
			action: "update",
			name: "task.dm1.demo.gated",
			definition: roundTripDef as EventDefinitionInput,
		});
		const updatedOnDisk = JSON.parse(await readFile(join(eventsDir, "task.dm1.demo.gated.json"), "utf-8"));
		expect(updatedOnDisk.preAction).toMatchObject({ type: "bash", command: "echo hi", timeout: 4000 });

		await manageEvent(opts(), {
			action: "update",
			name: "task.dm1.demo.gated",
			definition: {
				type: "one-shot",
				text: "x",
				at: futureIso(30),
				preAction: { type: "bash", command: "echo hi", timeout: 5000 },
			},
		});
		expect(
			parseScheduledEventContent(
				await readFile(join(eventsDir, "task.dm1.demo.gated.json"), "utf-8"),
				"task.dm1.demo.gated.json",
			).preAction?.timeout,
		).toBe(5000);

		// Hand-edited files using `timeoutMs` directly are accepted by the parser; conflicting values are rejected.
		expect(
			parseScheduledEventContent(
				JSON.stringify({
					type: "periodic",
					channelId: "dingtalk:dm:1",
					text: "x",
					schedule: "*/10 * * * *",
					preAction: { type: "bash", command: "true", timeoutMs: 5000 },
				}),
				"hand.json",
			).preAction?.timeout,
		).toBe(5000);
		expect(() =>
			parseScheduledEventContent(
				JSON.stringify({
					type: "periodic",
					channelId: "dingtalk:dm:1",
					text: "x",
					schedule: "*/10 * * * *",
					preAction: { type: "bash", command: "true", timeout: 3000, timeoutMs: 5000 },
				}),
				"conflict.json",
			),
		).toThrow(/Conflicting/);
	});

	it("rejects a preAction-gated periodic below the 5-minute hard sub-floor", async () => {
		await expect(
			manageEvent(opts(), {
				action: "create",
				name: "toofast-gated",
				definition: {
					type: "periodic",
					text: "x",
					schedule: "*/4 * * * *",
					preAction: { type: "bash", command: "echo hi" },
				},
			}),
		).rejects.toThrow(/5 minutes/);
	});

	it("rejects when a preAction command is blocked by the guard", async () => {
		await expect(
			manageEvent(opts({ commandGuardConfig: guard({ additionalDenyPatterns: ["blockme"] }) }), {
				action: "create",
				name: "guarded",
				definition: {
					type: "one-shot",
					text: "x",
					at: futureIso(30),
					preAction: { type: "bash", command: "echo blockme" },
				},
			}),
		).rejects.toThrow(/guard/i);
		expect(await listEventFiles()).toEqual([]);
	});

	it("rejects a traversal name", async () => {
		await expect(
			manageEvent(opts(), { action: "create", name: "../../escape", definition: validPeriodic }),
		).rejects.toThrow(/Invalid event name/);
	});

	it("rejects unknown event types", async () => {
		await expect(
			manageEvent(opts(), {
				action: "create",
				name: "bad-type",
				definition: { type: "unknown", channelId: "dingtalk:dm:1", text: "x" } as never,
			}),
		).rejects.toThrow();
	});

	it("rejects create when >= 50 event files already exist", async () => {
		const { mkdir } = await import("node:fs/promises");
		await mkdir(eventsDir, { recursive: true });
		await Promise.all(Array.from({ length: 50 }, (_, i) => writeFile(join(eventsDir, `filler-${i}.json`), "{}")));
		await expect(
			manageEvent(opts(), { action: "create", name: "one-too-many", definition: validPeriodic }),
		).rejects.toThrow(/Too many/);
	});
});

describe("manageEvent show / update", () => {
	async function seed(name: string, definition: EventDefinitionInput): Promise<void> {
		await manageEvent(opts(), { action: "create", name, definition });
	}

	it("show returns the full stored definition for a safe update (batch 3.6)", async () => {
		await seed("upd", validPeriodic);
		const shown = await manageEvent(opts(), { action: "show", name: "upd" });
		expect(shown.action).toBe("show");
		const parsed = JSON.parse(shown.notice);
		expect(parsed).toMatchObject({ type: "periodic", channelId: "dingtalk:dm:1", schedule: "0 10 * * 1" });
	});

	it("show throws recoverably for a missing event", async () => {
		await expect(manageEvent(opts(), { action: "show", name: "ghost" })).rejects.toThrow(/does not exist/);
	});

	it("replaces an existing event and re-validates", async () => {
		await seed("upd", validPeriodic);
		const result = await manageEvent(opts(), {
			action: "update",
			name: "upd",
			definition: { type: "periodic", text: "changed", schedule: "0 9 * * 1" },
		});
		expect(result.action).toBe("update");
		const onDisk = parseScheduledEventContent(await readFile(join(eventsDir, "upd.json"), "utf-8"), "x.json");
		expect(onDisk.text).toBe("changed");
	});

	it("rejects update of a non-existent event", async () => {
		await expect(manageEvent(opts(), { action: "update", name: "ghost", definition: validPeriodic })).rejects.toThrow(
			/does not exist/,
		);
	});

	it("rejects rewriting an existing immediate event (re-arming guard)", async () => {
		const { mkdir } = await import("node:fs/promises");
		await mkdir(eventsDir, { recursive: true });
		await writeFile(
			join(eventsDir, "imm.json"),
			JSON.stringify({ type: "immediate", channelId: "dingtalk:dm:1", text: "x" }),
		);
		await expect(
			manageEvent(opts(), {
				action: "update",
				name: "imm",
				definition: { type: "one-shot", text: "x", at: futureIso(30) },
			}),
		).rejects.toThrow(/could not be parsed/);
	});

	it("lets another channel of the desk update an event and keeps its delivery channel", async () => {
		const { mkdir } = await import("node:fs/promises");
		await mkdir(eventsDir, { recursive: true });
		await writeFile(
			join(eventsDir, "other.json"),
			JSON.stringify({ type: "periodic", channelId: "dingtalk:dm:other", text: "x", schedule: "0 10 * * 1" }),
		);
		const result = await manageEvent(opts(), { action: "update", name: "other", definition: validPeriodic });
		expect(result.channelId).toBe("dingtalk:dm:other");
		const onDisk = parseScheduledEventContent(await readFile(join(eventsDir, "other.json"), "utf-8"), "x.json");
		expect(onDisk.text).toBe(validPeriodic.text);
		expect(onDisk.channelId).toBe("dingtalk:dm:other");
	});
});

describe("manageEvent delete", () => {
	it("deletes an owned event, removes any .error.txt sidecar, and is a no-op for a non-existent one", async () => {
		await manageEvent(opts(), { action: "create", name: "gone", definition: validPeriodic });
		await writeFile(join(eventsDir, "gone.json.error.txt"), "load error");
		const result = await manageEvent(opts(), { action: "delete", name: "gone" });
		expect(result.deleted).toBe(true);
		expect(await listEventFiles()).toEqual([]);
		expect((await manageEvent(opts(), { action: "delete", name: "never" })).deleted).toBe(false);
	});

	it("deletes an event that delivers to another channel of the desk", async () => {
		const { mkdir } = await import("node:fs/promises");
		await mkdir(eventsDir, { recursive: true });
		await writeFile(
			join(eventsDir, "foreign.json"),
			JSON.stringify({ type: "periodic", channelId: "dingtalk:dm:other", text: "x", schedule: "0 10 * * 1" }),
		);
		expect((await manageEvent(opts(), { action: "delete", name: "foreign" })).deleted).toBe(true);
		expect(await listEventFiles()).toEqual([]);
	});

	describe("action: list", () => {
		it("lists every event of this desk, one line each, naming the channel of those that deliver elsewhere", async () => {
			await manageEvent(opts(), { action: "create", name: "mine-periodic", definition: validPeriodic });
			await manageEvent(opts(), {
				action: "create",
				name: "mine-oneshot",
				definition: { type: "one-shot", text: "回访", at: futureIso(60) },
			});
			const { mkdir } = await import("node:fs/promises");
			await mkdir(eventsDir, { recursive: true });
			await writeFile(
				join(eventsDir, "foreign.json"),
				JSON.stringify({ type: "periodic", channelId: "dingtalk:dm:other", text: "x", schedule: "0 10 * * 1" }),
			);

			// Spec 058, D14: events belong to the desk, so another channel's event is listed too, with
			// its delivery channel named.
			const result = await manageEvent(opts(), { action: "list" });
			expect(result.count).toBe(3);
			expect(result.names?.sort()).toEqual(["foreign", "mine-oneshot", "mine-periodic"]);
			expect(result.notice).toContain("mine-periodic [periodic]");
			expect(result.notice).toContain("mine-oneshot [one-shot]");
			expect(result.notice).toMatch(/foreign .*delivers to dingtalk:dm:other/);
		});

		it("lists an unparseable file and flags it instead of failing the whole call", async () => {
			const { mkdir } = await import("node:fs/promises");
			await mkdir(eventsDir, { recursive: true });
			await writeFile(join(eventsDir, "broken.json"), "{ not json");
			await manageEvent(opts(), { action: "create", name: "ok-one", definition: validPeriodic });

			const result = await manageEvent(opts(), { action: "list" });
			expect(result.notice).toContain("broken ⚠ 无法解析");
			expect(result.notice).toContain("ok-one [periodic]");
			expect(result.names).toContain("broken");
		});
	});
});
