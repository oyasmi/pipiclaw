import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	applyTaskItemsPatch,
	findTaskItem,
	parseTaskItems,
	readActiveTasks,
	renderStandardTaskBody,
	renderTaskDocument,
	uncheckedTaskAcceptanceItems,
} from "../src/tasks/contract.js";
import {
	normalizeTaskFrontmatter,
	parseTaskFrontmatter,
	renderTaskFrontmatter,
	type TaskFrontmatter,
} from "../src/tasks/frontmatter.js";
import { resetTaskLogAppenders } from "../src/tasks/loop-log.js";
import { readStoredTask, writeStoredTask } from "../src/tasks/store.js";
import { useTempDirs } from "./helpers/fixtures.js";

const tempDir = useTempDirs("task-contract-");

afterEach(async () => {
	await resetTaskLogAppenders();
});

describe("task frontmatter contract (spec 064, D2)", () => {
	it("round-trips every field without loss", () => {
		const fields: TaskFrontmatter = {
			state: "waiting",
			waiting: { kind: "user", question: "merge?", since: "2026-09-05T10:00:00+08:00" },
			channel: "dingtalk:group:cidL1/dcU8u+SV7I9YuUXLeXg==",
			origin: "weekly-report",
			usage: { startedAt: "2026-09-05T09:00:00+08:00", steps: 3, usd: 1.5, usdEstimated: true, unknownCostCount: 2 },
			budget: { steps: 10, usd: 5 },
		};
		const rendered = renderTaskFrontmatter(fields);
		expect(parseTaskFrontmatter(`${rendered}\n# T\n`).fields).toEqual(fields);
	});

	it("keeps `waiting` / `paused` in lockstep with their state in both directions", () => {
		const waiting = { kind: "work" as const, since: "2026-09-05T10:00:00+08:00" };
		const paused = { by: "user" as const, reason: "hold", at: "2026-09-05T10:00:00+08:00" };
		expect(normalizeTaskFrontmatter({ state: "waiting" }).state).toBe("queued");
		expect(normalizeTaskFrontmatter({ state: "paused" }).state).toBe("queued");
		expect(normalizeTaskFrontmatter({ state: "running", waiting, paused })).toMatchObject({
			waiting: undefined,
			paused: undefined,
		});
		expect(normalizeTaskFrontmatter({ state: "paused", paused })).toMatchObject({ state: "paused", paused });
	});

	it("drops live fields from an archived document, keeping its report channel", () => {
		const fields = normalizeTaskFrontmatter({
			state: "waiting",
			waiting: { kind: "work", since: "2026-09-05T10:00:00+08:00" },
			outcome: "completed",
		});
		expect(fields).toMatchObject({ waiting: undefined, paused: undefined });
		const archived = renderTaskFrontmatter({ state: "queued", outcome: "cancelled", channel: "dingtalk:dm:1" });
		expect(archived).not.toContain("state:");
		expect(parseTaskFrontmatter(`${archived}\n# T\n`).fields.channel).toBe("dingtalk:dm:1");
	});

	it("fails open to a listed but unreadable task when the block is missing or in a retired shape", () => {
		for (const content of [
			"# no frontmatter\n",
			"---\nnot: closed\n",
			"---\nstate: parked\nticket: {}\n---\n# T\n",
		]) {
			const parsed = parseTaskFrontmatter(content);
			expect(parsed.readable, content).toBe(false);
			expect(parsed.fields.state, content).toBe("queued");
		}
	});
});

describe("the runtime never rewrites the body (INV-6)", () => {
	it("writes an over-long contract as authored, and keeps every section", async () => {
		const dir = tempDir();
		await mkdir(join(dir, "tasks"), { recursive: true });
		const path = join(dir, "tasks", "verbose.md");
		const body = `# Verbose\n\n## Goal\n${"g".repeat(6_000)}\n\n## DoD\n- [ ] done\n\n## Work Items\n- [ ] W1 thing\n`;
		await writeFile(path, renderTaskDocument({ state: "queued" }, body));

		const document = await readStoredTask(dir, "verbose");
		document!.fields.usage = {
			startedAt: "2026-09-05T09:00:00+08:00",
			steps: 1,
			usd: 0,
			usdEstimated: false,
		};
		await writeStoredTask(document!);

		const written = await readFile(path, "utf-8");
		expect(written.slice(written.indexOf("# Verbose"))).toBe(body);
	});
});

describe("task contract body (spec 052, §3.4)", () => {
	it("renders Goal, DoD and numbered Work Items", () => {
		const body = renderStandardTaskBody({
			title: "Weekly Report",
			goal: "Publish the report.",
			dod: "- [ ] Draft reviewed\n- [ ] Published",
			items: [{ text: "Collect material" }, { text: "Draft it" }],
		});
		expect(uncheckedTaskAcceptanceItems(body)).toEqual(["DoD: Draft reviewed", "DoD: Published"]);
		expect(parseTaskItems(body)?.items.map((item) => [item.id, item.text])).toEqual([
			["W1", "Collect material"],
			["W2", "Draft it"],
		]);
	});

	it("derives the current item and ignores dropped ones in the totals", () => {
		const items = parseTaskItems("## Work Items\n- [x] W1 a\n- [!] W2 b\n- [~] W3 c\n- [ ] W4 d\n");
		expect(items).toMatchObject({ total: 3, done: 1 });
		expect(items?.current?.id).toBe("W2");
	});

	it("accepts a converted task's P-numbered items", () => {
		const items = parseTaskItems("## Work Items\n- [ ] P1 first → dod:1\n");
		expect(items?.items[0]).toMatchObject({ id: "P1", dodRefs: [1] });
		expect(findTaskItem("## Work Items\n- [ ] P1 first\n", "p1")?.id).toBe("P1");
	});

	it("creates the section on the first patch, patches in place, and requires text for a new id", () => {
		const body = renderStandardTaskBody({ title: "T", goal: "G", dod: "- [ ] Done" });
		const created = applyTaskItemsPatch(body, [{ id: "W1", text: "Build it" }]);
		expect(created.summary).toContain("+W1");
		const done = applyTaskItemsPatch(created.body, [{ id: "W1", status: "done" }]);
		expect(parseTaskItems(done.body)).toMatchObject({ total: 1, done: 1 });
		expect(uncheckedTaskAcceptanceItems(done.body)).toEqual(["DoD: Done"]);
		expect(() => applyTaskItemsPatch(done.body, [{ id: "W9" }])).toThrow(/requires text/);
	});
});

describe("readActiveTasks", () => {
	it("lists what is happening first, then what waits on the user, then the rest — oldest project first within a state", async () => {
		const tasksDir = join(tempDir(), "tasks");
		await mkdir(tasksDir, { recursive: true });
		const since = "2026-09-05T10:00:00+08:00";
		const usage = (startedAt: string) => ({ startedAt, steps: 0, usd: 0, usdEstimated: false });
		await Promise.all([
			writeFile(
				join(tasksDir, "stopped.md"),
				renderTaskDocument({ state: "paused", paused: { by: "user", reason: "hold", at: since } }, "# Stopped"),
			),
			writeFile(
				join(tasksDir, "later.md"),
				renderTaskDocument({ state: "waiting", waiting: { kind: "time", until: since, since } }, "# Later"),
			),
			writeFile(
				join(tasksDir, "young.md"),
				renderTaskDocument({ state: "queued", usage: usage("2026-09-05T09:00:00+08:00") }, "# Young"),
			),
			writeFile(
				join(tasksDir, "old.md"),
				renderTaskDocument({ state: "queued", usage: usage("2026-09-01T09:00:00+08:00") }, "# Old"),
			),
			writeFile(
				join(tasksDir, "asks.md"),
				renderTaskDocument({ state: "waiting", waiting: { kind: "user", question: "q", since } }, "# Asks"),
			),
			writeFile(
				join(tasksDir, "results.md"),
				renderTaskDocument({ state: "waiting", waiting: { kind: "work", since } }, "# Results"),
			),
			writeFile(join(tasksDir, "now.md"), renderTaskDocument({ state: "running" }, "# Now")),
		]);

		const entries = await readActiveTasks(tasksDir);
		expect(entries.map((entry) => entry.id)).toEqual(["now", "asks", "results", "old", "young", "later", "stopped"]);
	});

	it("lists a task with unreadable frontmatter, flagged, rather than hiding it", async () => {
		const tasksDir = join(tempDir(), "tasks");
		await mkdir(tasksDir, { recursive: true });
		await writeFile(join(tasksDir, "broken.md"), "no frontmatter");
		const [entry] = await readActiveTasks(tasksDir);
		expect(entry).toMatchObject({ id: "broken", readable: false });
	});
});
