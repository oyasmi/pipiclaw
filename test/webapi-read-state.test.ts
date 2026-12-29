import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConversationReadStateStore } from "../src/webapi/console/read-state.js";

describe("ConversationReadStateStore v2 (monotonic unread)", () => {
	const temps: string[] = [];

	afterEach(() => {
		for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("preserves unread arrivals across store reopen without bootTimeSec washing", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pipiclaw-read-v2-"));
		temps.push(dir);

		const first = await ConversationReadStateStore.open(dir);
		const catalogId = first.getCatalogId();
		const order1 = await first.noteArrival("conv_a");
		expect(order1).toBe(1);
		expect(first.isUnread("local", "conv_a")).toBe(true);

		const reopened = await ConversationReadStateStore.open(dir);
		expect(reopened.getCatalogId()).toBe(catalogId);
		expect(reopened.completionOrderOf("conv_a")).toBe(1);
		expect(reopened.isUnread("local", "conv_a")).toBe(true);
	});

	it("ignores stale catalogId and out-of-order lower throughOrder acks", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pipiclaw-read-order-"));
		temps.push(dir);

		const store = await ConversationReadStateStore.open(dir);
		const catalogId = store.getCatalogId();
		const order1 = await store.noteArrival("conv_a");
		const order2 = await store.noteArrival("conv_a");
		expect(order2).toBeGreaterThan(order1);

		// Wrong catalogId must be ignored.
		expect(await store.markRead("local", "conv_a", { catalogId: "old-epoch", throughOrder: order2 })).toBe(false);
		expect(store.isUnread("local", "conv_a")).toBe(true);

		// Stale ack for order1 leaves order2 unread.
		expect(await store.markRead("local", "conv_a", { catalogId, throughOrder: order1 })).toBe(true);
		expect(store.isUnread("local", "conv_a")).toBe(true);

		// Advancing to order2 marks read; repeating is a no-op.
		expect(await store.markRead("local", "conv_a", { catalogId, throughOrder: order2 })).toBe(true);
		expect(store.isUnread("local", "conv_a")).toBe(false);
		expect(await store.markRead("local", "conv_a", { catalogId, throughOrder: order1 })).toBe(false);
		expect(store.isUnread("local", "conv_a")).toBe(false);
	});

	it("rebuilds cleanly when encountering legacy v1 or corrupt JSON", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pipiclaw-read-rebuild-"));
		temps.push(dir);

		writeFileSync(
			join(dir, "read-state.json"),
			JSON.stringify({ version: 1, entries: { "local\0c1": { updatedAt: 1 } } }),
		);
		const rebuiltV1 = await ConversationReadStateStore.open(dir);
		expect(rebuiltV1.completionOrderOf("c1")).toBe(0);
		const persistedV2 = JSON.parse(readFileSync(join(dir, "read-state.json"), "utf8")) as {
			version: number;
			catalogId: string;
		};
		expect(persistedV2.version).toBe(2);
		expect(persistedV2.catalogId).toBe(rebuiltV1.getCatalogId());

		writeFileSync(join(dir, "read-state.json"), "{not-valid-json");
		const rebuiltCorrupt = await ConversationReadStateStore.open(dir);
		expect(rebuiltCorrupt.getCatalogId()).not.toBe(persistedV2.catalogId);
	});
});
