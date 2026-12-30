import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { enqueueBoundaryReflectEntries } from "../src/memory/boundary-work.js";
import { handleMemoryCommand } from "../src/memory/commands.js";
import { appendJournalEntries } from "../src/memory/journal.js";
import { applyMemoryOps, listMemoryEntries } from "../src/memory/store.js";
import { testConversation, useTempDirs } from "./helpers/fixtures.js";

const createTempDir = useTempDirs("pipiclaw-memory-commands-");

async function run(deskDir: string, args: string, appHomeDir?: string) {
	return handleMemoryCommand({ conversation: testConversation(deskDir), appHomeDir, args });
}

describe("/memory list", () => {
	it("filters by type and rejects an unknown type", async () => {
		const deskDir = createTempDir();
		await applyMemoryOps(deskDir, [
			{ op: "add", name: "a", type: "user", description: "user fact", source: "user" },
			{ op: "add", name: "b", type: "project", description: "project fact", source: "agent" },
		]);
		const filtered = await run(deskDir, "list user");
		expect(filtered).toContain("`a`");
		expect(filtered).not.toContain("`b`");

		const bad = await run(deskDir, "list bogus");
		expect(bad).toContain("bogus");
	});
});

describe("/memory show", () => {
	it("shows full frontmatter and body, and reports a missing name", async () => {
		const deskDir = createTempDir();
		await applyMemoryOps(deskDir, [
			{ op: "add", name: "x", type: "reference", description: "a fact", source: "user", details: "extra detail" },
		]);
		const shown = await run(deskDir, "show x");
		expect(shown).toContain("`reference`");
		expect(shown).toContain("`user`");
		expect(shown).toContain("a fact");
		expect(shown).toContain("extra detail");

		const missing = await run(deskDir, "show ghost");
		expect(missing).toContain("ghost");
		expect(missing).toContain("/memory list");
		const indexBefore = await listMemoryEntries(deskDir);
		for (const action of ["show", "forget"]) {
			expect(await run(deskDir, `${action} ../../MEMORY`)).toContain("/memory list");
		}
		expect(await listMemoryEntries(deskDir)).toEqual(indexBefore);
	});
});

describe("/memory forget", () => {
	it("deletes without calling the model, tombstones it, and blocks a later identical add", async () => {
		const deskDir = createTempDir();
		await applyMemoryOps(deskDir, [{ op: "add", name: "gone", description: "obsolete fact", source: "user" }]);
		await run(deskDir, "forget gone");
		expect(await listMemoryEntries(deskDir)).toHaveLength(0);

		// The tombstone matches on the normalized description, not the exact spelling.
		const readd = await applyMemoryOps(deskDir, [{ op: "add", description: "Obsolete   fact", source: "agent" }]);
		expect(readd.added).toEqual([]);
		expect(readd.skippedTombstone).toBe(1);
		expect(await run(deskDir, "forget ghost")).toContain("ghost");
		expect(await listMemoryEntries(deskDir)).toEqual([]);
	});
});

describe("/memory journal", () => {
	it("shows today by default and an explicit date, with a hint when empty", async () => {
		const deskDir = createTempDir();
		const todayKey = "2026-09-04";
		await appendJournalEntries(deskDir, todayKey, ["01:00 today sentinel"]);
		await appendJournalEntries(deskDir, "2026-09-03", ["22:00 other-day sentinel"]);
		vi.useFakeTimers({ now: new Date("2026-09-04T12:00:00+08:00") });
		try {
			const today = await run(deskDir, "journal");
			const explicit = await run(deskDir, "journal 2026-09-03");
			expect(today).toContain("today sentinel");
			expect(today).not.toContain("other-day sentinel");
			expect(explicit).toContain("other-day sentinel");
		} finally {
			vi.useRealTimers();
		}

		const empty = await run(deskDir, "journal 2020-01-01");
		expect(empty).toContain("2026-09-04");
		expect(await run(deskDir, "journal not-a-date")).toContain("YYYY-MM-DD");
	});
});

describe("/memory status & retry", () => {
	it("shows pending and quarantined boundary queues and requeues them on retry", async () => {
		const deskDir = createTempDir();
		const conversation = testConversation(deskDir);
		expect(await run(deskDir, "retry")).toContain("没有待整理或失败");

		const failedDir = join(deskDir, ".memory-work", conversation.conversation, "failed");
		await mkdir(failedDir, { recursive: true });
		await enqueueBoundaryReflectEntries(conversation, [
			{ type: "message", id: "e1", message: { role: "user", content: "hi", timestamp: 1 } },
		] as never[]);
		const id = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
		await writeFile(
			join(failedDir, `${id}.json`),
			JSON.stringify({
				version: 1,
				id,
				createdAt: 1,
				entryIds: ["e2"],
				messages: [{ entryId: "e2", message: { role: "user", content: "fact" } }],
				attempts: 4,
				lastError: "timeout",
			}),
		);

		const status = await run(deskDir, "status");
		expect(status).toContain("待整理队列");
		expect(status).toContain("失败隔离 `1`");
		expect(status).toContain("/memory retry");

		const trigger = vi.fn();
		const reply = await handleMemoryCommand({
			conversation,
			args: "retry",
			triggerBoundaryReflect: trigger,
		});
		expect(reply).toContain("`2`");
		expect(trigger).toHaveBeenCalledOnce();
	});
});
