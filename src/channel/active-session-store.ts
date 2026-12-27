import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
	migrateSessionEntries,
	parseSessionEntries,
	type SessionEntry,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { writeFileAtomically } from "../shared/atomic-file.js";
import type { ContextRef } from "./channel-context.js";

/**
 * Points a conversation at the one session file it currently considers active.
 *
 * Only the pointer is persisted here — never messages, branches, or project state. A missing ref
 * means "this conversation has never rotated sessions"; it is interpreted as `context.jsonl`
 * rather than written eagerly, so a conversation that never calls `/new` never gains an
 * `active-session.json` at all.
 */
export interface ActiveSessionRefV1 {
	version: 1;
	/** Basename only — see `isValidSessionRefBasename`. */
	file: string;
	sessionId: string;
	updatedAt: string;
}

const REF_FILENAME = "active-session.json";
const DEFAULT_SESSION_FILENAME = "context.jsonl";

export function getActiveSessionRefPath(conversationDir: string): string {
	return join(conversationDir, REF_FILENAME);
}

/**
 * The ref's `file` is opened for append under `conversationDir`, and the ref itself lives in a
 * directory a chat participant can otherwise influence the contents of. Reject anything that
 * isn't a plain, single-segment `.jsonl` name so this can never be used to open or create a file
 * outside the conversation directory.
 */
export function isValidSessionRefBasename(file: string): boolean {
	return (
		typeof file === "string" &&
		file.length > 0 &&
		file.endsWith(".jsonl") &&
		!file.includes("/") &&
		!file.includes("\\") &&
		!file.includes("\0") &&
		file !== "." &&
		file !== ".."
	);
}

function readActiveSessionRef(conversationDir: string): ActiveSessionRefV1 | undefined {
	const refPath = getActiveSessionRefPath(conversationDir);
	if (!existsSync(refPath)) {
		return undefined;
	}
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(refPath, "utf-8"));
	} catch {
		return undefined;
	}
	if (
		!raw ||
		typeof raw !== "object" ||
		(raw as { version?: unknown }).version !== 1 ||
		typeof (raw as { file?: unknown }).file !== "string" ||
		typeof (raw as { sessionId?: unknown }).sessionId !== "string" ||
		typeof (raw as { updatedAt?: unknown }).updatedAt !== "string"
	) {
		return undefined;
	}
	const ref = raw as ActiveSessionRefV1;
	return isValidSessionRefBasename(ref.file) ? ref : undefined;
}

/**
 * An existing-but-empty file makes the SDK's `SessionManager._setSessionFile()` write the header
 * and flip `flushed = true` synchronously, instead of the deferred-flush path it takes for a file
 * that doesn't exist yet. Materializing this before `SessionManager.open()` closes that flush-delay
 * window without touching SDK internals.
 */
function materializeSessionFile(conversationDir: string, file: string): void {
	const target = join(conversationDir, file);
	if (!existsSync(target)) {
		closeSync(openSync(target, "a"));
	}
}

/**
 * Resolves which session file a conversation should open (runner construction / restart), migrating a
 * conversation with no ref to `context.jsonl` and materializing that file. Never writes the ref
 * itself — a missing ref stays missing until a session-topology operation commits one.
 */
export function resolveActiveSessionFile(conversationDir: string): string {
	const ref = readActiveSessionRef(conversationDir);
	const file = ref?.file ?? DEFAULT_SESSION_FILENAME;
	materializeSessionFile(conversationDir, file);
	return file;
}

/** The session file a conversation would open, without creating anything — for read-only background work. */
export function peekActiveSessionFile(conversationDir: string): string {
	return readActiveSessionRef(conversationDir)?.file ?? DEFAULT_SESSION_FILENAME;
}

export interface SessionFileHandle {
	getSessionFile(): string | undefined;
	getSessionId(): string;
}

/**
 * Commits the active-session ref for a session a topology operation (`/new`, fork, switch) has
 * already created/opened. The SDK writes that session's durable header synchronously before
 * invoking the caller's rebuild callback, so by the time this is called the target file already
 * exists on disk; this only records the pointer. Callers must not rebind their live `AgentSession`
 * until this resolves — on throw, nothing is written and the old ref (and thus
 * the old session) remains authoritative.
 */
export async function commitActiveSessionRef(conversationDir: string, session: SessionFileHandle): Promise<void> {
	const sessionFile = session.getSessionFile();
	if (!sessionFile) {
		throw new Error("Cannot commit active-session ref: session has no backing file (not persisted).");
	}
	const resolvedDir = resolve(conversationDir);
	const resolvedFile = resolve(sessionFile);
	if (dirname(resolvedFile) !== resolvedDir) {
		throw new Error(`Session file must live directly under the conversation directory: ${sessionFile}`);
	}
	const file = basename(resolvedFile);
	if (!isValidSessionRefBasename(file)) {
		throw new Error(`Invalid session file name for active-session ref: ${file}`);
	}
	const ref: ActiveSessionRefV1 = {
		version: 1,
		file,
		sessionId: session.getSessionId(),
		updatedAt: new Date().toISOString(),
	};
	await writeFileAtomically(getActiveSessionRefPath(conversationDir), `${JSON.stringify(ref, null, 2)}\n`);
}

/**
 * Create a durable empty session and atomically make it active for a conversation.
 *
 * This deliberately does not touch a live AgentSession. It is the transport-level `/new`
 * primitive: a wedged provider request or compaction in the old runner cannot delay the
 * commit. Materializing and reopening the file makes the SDK write the session header before
 * the active ref points at it, preserving the same file-before-pointer ordering as normal SDK
 * topology changes.
 */
export async function createFreshActiveSession(conversationDir: string, cwd: string): Promise<{ sessionId: string }> {
	const provisional = SessionManager.create(cwd, conversationDir);
	const sessionFile = provisional.getSessionFile();
	if (!sessionFile) {
		throw new Error("Cannot create a new session: the SDK did not allocate a backing file.");
	}
	const resolvedDir = resolve(conversationDir);
	const resolvedFile = resolve(sessionFile);
	if (dirname(resolvedFile) !== resolvedDir) {
		throw new Error(`New session file must live directly under the conversation directory: ${sessionFile}`);
	}
	materializeSessionFile(conversationDir, basename(resolvedFile));
	const durable = SessionManager.open(resolvedFile, conversationDir, cwd);
	await commitActiveSessionRef(conversationDir, durable);
	return { sessionId: durable.getSessionId() };
}

/** Read-only check verifying that `ref.sessionFile` exists and contains `ref.leafId`. */
export function hasSessionEntry(ref: ContextRef): boolean {
	if (!ref.sessionFile || !ref.leafId || !existsSync(ref.sessionFile)) return false;
	try {
		const raw = readFileSync(ref.sessionFile, "utf-8");
		const entries = parseSessionEntries(raw);
		migrateSessionEntries(entries);
		return entries.some((entry): entry is SessionEntry => entry.type !== "session" && entry.id === ref.leafId);
	} catch {
		return false;
	}
}

export interface BranchedActiveSessionResult {
	sessionId: string;
	sessionFile: string;
	leafId: string;
	entryIds: ReadonlySet<string>;
}

/**
 * Materialize a new durable session file under `conversationDir` containing the root-to-`leafId`
 * branch of `ref.sessionFile`, and atomically commit `active-session.json` to point at it.
 *
 * Used by both Web Console conversation Fork (into a new conversation directory) and Rewind
 * (into the same conversation directory, ensuring daemon restarts never resurrect rewound turns).
 * Returns `undefined` when `ref` cannot be resolved.
 */
export async function createBranchedActiveSession(
	conversationDir: string,
	cwd: string,
	ref: ContextRef,
): Promise<BranchedActiveSessionResult | undefined> {
	if (!hasSessionEntry(ref)) return undefined;
	mkdirSync(conversationDir, { recursive: true });
	const manager = SessionManager.open(ref.sessionFile, conversationDir, cwd);
	const branchedFile = manager.createBranchedSession(ref.leafId);
	if (!branchedFile) return undefined;
	const resolvedDir = resolve(conversationDir);
	const resolvedFile = resolve(branchedFile);
	if (dirname(resolvedFile) !== resolvedDir) {
		throw new Error(`Branched session file must live directly under the conversation directory: ${branchedFile}`);
	}
	// If the retained branch contained no user/assistant messages, SDK defers flushing; materialize
	// and reopen so the file exists durably before committing the active pointer.
	let durable = manager;
	if (!existsSync(resolvedFile)) {
		materializeSessionFile(conversationDir, basename(resolvedFile));
		durable = SessionManager.open(resolvedFile, conversationDir, cwd);
	}
	await commitActiveSessionRef(conversationDir, durable);
	const entryIds = new Set(durable.getEntries().map((entry) => entry.id));
	return {
		sessionId: durable.getSessionId(),
		sessionFile: resolvedFile,
		leafId: durable.getLeafId() ?? ref.leafId,
		entryIds,
	};
}
