import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
	type ActiveSessionRefV1,
	commitActiveSessionRef,
	createBranchedActiveSession,
	createFreshActiveSession,
	getActiveSessionRefPath,
	resolveActiveSessionFile,
} from "../src/channel/active-session-store.js";
import { useTempDirs } from "./helpers/fixtures.js";

const makeTempDir = useTempDirs("pipiclaw-active-session-");

function readRef(deskDir: string): ActiveSessionRefV1 {
	return JSON.parse(readFileSync(getActiveSessionRefPath(deskDir), "utf-8"));
}

describe("resolveActiveSessionFile", () => {
	it("migrates a channel with no ref to context.jsonl and materializes it", () => {
		const deskDir = makeTempDir();

		const file = resolveActiveSessionFile(deskDir);

		expect(file).toBe("context.jsonl");
		expect(existsSync(join(deskDir, "context.jsonl"))).toBe(true);
		expect(statSync(join(deskDir, "context.jsonl")).size).toBe(0);
		// Migration is interpretive, not eager: no ref file is written just from resolving.
		expect(existsSync(getActiveSessionRefPath(deskDir))).toBe(false);
	});

	it("does not truncate an existing session file", () => {
		const deskDir = makeTempDir();
		writeFileSync(join(deskDir, "context.jsonl"), '{"type":"session"}\n');

		resolveActiveSessionFile(deskDir);

		expect(readFileSync(join(deskDir, "context.jsonl"), "utf-8")).toBe('{"type":"session"}\n');
	});

	it("honors a committed ref instead of the context.jsonl default", () => {
		const deskDir = makeTempDir();
		writeFileSync(
			getActiveSessionRefPath(deskDir),
			JSON.stringify({
				version: 1,
				file: "20260101_abc.jsonl",
				sessionId: "abc",
				updatedAt: new Date().toISOString(),
			}),
		);

		const file = resolveActiveSessionFile(deskDir);

		expect(file).toBe("20260101_abc.jsonl");
		expect(existsSync(join(deskDir, "20260101_abc.jsonl"))).toBe(true);
	});

	it("falls back to context.jsonl for any unusable ref instead of throwing", () => {
		const updatedAt = new Date().toISOString();
		for (const ref of [
			// Malformed JSON...
			"not json",
			// ...and parseable refs whose file is unsafe: absolute path, parent traversal,
			// nested separator, or wrong extension.
			JSON.stringify({ version: 1, file: "/etc/passwd.jsonl", sessionId: "x", updatedAt }),
			JSON.stringify({ version: 1, file: "../outside.jsonl", sessionId: "x", updatedAt }),
			JSON.stringify({ version: 1, file: "sub/dir.jsonl", sessionId: "x", updatedAt }),
			JSON.stringify({ version: 1, file: "context.txt", sessionId: "x", updatedAt }),
		]) {
			const deskDir = makeTempDir();
			writeFileSync(getActiveSessionRefPath(deskDir), ref);
			expect(resolveActiveSessionFile(deskDir), ref).toBe("context.jsonl");
		}
	});
});

describe("commitActiveSessionRef", () => {
	it("creates a header-backed fresh session before switching the active ref", async () => {
		const deskDir = makeTempDir();

		const result = await createFreshActiveSession(deskDir, deskDir);

		const ref = readRef(deskDir);
		expect(ref).toMatchObject({ version: 1, sessionId: result.sessionId });
		expect(resolveActiveSessionFile(deskDir)).toBe(ref.file);
		const sessionFile = join(deskDir, ref.file);
		expect(existsSync(sessionFile)).toBe(true);
		const header = JSON.parse(readFileSync(sessionFile, "utf-8").split("\n")[0] as string);
		expect(header).toMatchObject({ type: "session", id: result.sessionId });
	});

	it("rejects an unusable session (outside the channel dir or with no backing file) and writes nothing", async () => {
		const deskDir = makeTempDir();
		const outsideDir = makeTempDir();
		const manager = SessionManager.open(join(outsideDir, "other.jsonl"), outsideDir);

		await expect(commitActiveSessionRef(deskDir, manager)).rejects.toThrow(/conversation directory/);

		const handle = { getSessionFile: () => undefined, getSessionId: () => "x" };
		await expect(commitActiveSessionRef(deskDir, handle)).rejects.toThrow(/no backing file/);

		expect(existsSync(getActiveSessionRefPath(deskDir))).toBe(false);
	});
});

describe("F4: durable header materialization unblocks synchronous first-message persistence", () => {
	it("lets a freshly materialized session's first user message be read back by a reopened SessionManager", () => {
		const deskDir = makeTempDir();
		mkdirSync(deskDir, { recursive: true });

		const file = resolveActiveSessionFile(deskDir);
		const manager = SessionManager.open(join(deskDir, file), deskDir);
		manager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() } as never);

		// Simulate a crash right after the user message: open a fresh SessionManager over the same
		// file, as a new process would on restart, without any explicit flush/close call.
		const reopened = SessionManager.open(join(deskDir, file), deskDir);
		const branch = reopened.getBranch();
		const userEntry = branch.find((entry) => entry.type === "message" && entry.message.role === "user");

		expect(userEntry).toBeDefined();
	});

	it("branches an existing session at an earlier leaf into a durable target session and drops later entries", async () => {
		const sourceDir = makeTempDir();
		const targetDir = makeTempDir();
		mkdirSync(sourceDir, { recursive: true });
		mkdirSync(targetDir, { recursive: true });

		const srcFile = join(sourceDir, resolveActiveSessionFile(sourceDir));
		const source = SessionManager.open(srcFile, sourceDir);
		source.appendMessage({ role: "user", content: "turn-1", timestamp: Date.now() } as never);
		const leaf1 = source.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "answer-1" }],
			timestamp: Date.now(),
		} as never);
		source.appendMessage({ role: "user", content: "turn-2", timestamp: Date.now() } as never);
		source.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "answer-2" }],
			timestamp: Date.now(),
		} as never);

		const branched = await createBranchedActiveSession(targetDir, targetDir, {
			sessionFile: srcFile,
			leafId: leaf1,
		});
		expect(branched).toBeDefined();
		expect(branched!.entryIds.has(leaf1)).toBe(true);
		const ref = readRef(targetDir);
		expect(ref.sessionId).toBe(branched!.sessionId);

		const reopened = SessionManager.open(join(targetDir, ref.file), targetDir);
		const messages = reopened.buildSessionContext().messages;
		const serialized = JSON.stringify(messages);
		expect(serialized).toContain("turn-1");
		expect(serialized).toContain("answer-1");
		expect(serialized).not.toContain("turn-2");
		expect(serialized).not.toContain("answer-2");
	});
});
