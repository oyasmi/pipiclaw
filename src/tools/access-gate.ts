import type { AgentTool } from "@earendil-works/pi-agent-core";

/**
 * How a call orders against the other file-touching calls of the same tool set.
 *
 * The SDK runs a batch's calls concurrently. `shared` calls (`read`, `grep`, `glob`, `bash`,
 * `send_media`) overlap freely, so independent shell commands and lookups in one response cost one
 * wall-clock wait instead of their sum. `exclusive` calls (`edit`, `write`) run alone: after every
 * earlier gated call of the batch and before every later one. A whole-file rewrite therefore never
 * overlaps another write or a shell command (both would pass the pre-write fingerprint check, then
 * clobber each other), and "edit, then run the tests" keeps its order.
 *
 * Process-local: external agents are separate host processes and are not ordered by it.
 */
export type ToolAccess = "shared" | "exclusive";

export interface ToolAccessGate {
	/**
	 * Queue a call; resolves with its release once every earlier conflicting call has released.
	 * The queue position is taken synchronously, so callers must invoke it before their first await.
	 */
	acquire(access: ToolAccess, signal?: AbortSignal): Promise<() => void>;
}

interface Waiter {
	access: ToolAccess;
	grant(): void;
}

/** A strict FIFO reader/writer gate: a waiting `exclusive` call also holds back later `shared` ones. */
export function createToolAccessGate(): ToolAccessGate {
	const waiting: Waiter[] = [];
	let sharedHolders = 0;
	let exclusiveHeld = false;

	const pump = () => {
		while (waiting.length > 0 && !exclusiveHeld) {
			const next = waiting[0];
			if (next.access === "exclusive" && sharedHolders > 0) return;
			waiting.shift();
			if (next.access === "exclusive") exclusiveHeld = true;
			else sharedHolders++;
			next.grant();
		}
	};

	const releaser = (access: ToolAccess) => {
		let released = false;
		return () => {
			if (released) return;
			released = true;
			if (access === "exclusive") exclusiveHeld = false;
			else sharedHolders--;
			pump();
		};
	};

	return {
		acquire(access, signal) {
			return new Promise((resolve, reject) => {
				if (signal?.aborted) {
					reject(new Error("Operation aborted"));
					return;
				}
				// A call aborted while queued leaves the line; the calls it held back move up.
				const onAbort = () => {
					const index = waiting.indexOf(waiter);
					if (index === -1) return;
					waiting.splice(index, 1);
					reject(new Error("Operation aborted"));
					pump();
				};
				const waiter: Waiter = {
					access,
					grant: () => {
						signal?.removeEventListener("abort", onAbort);
						resolve(releaser(access));
					},
				};
				waiting.push(waiter);
				signal?.addEventListener("abort", onAbort, { once: true });
				pump();
			});
		},
	};
}

/** Hold the gate for the whole `execute`, including a failed one. */
export function withToolAccess(tool: AgentTool<any>, gate: ToolAccessGate, access: ToolAccess): AgentTool<any> {
	return {
		...tool,
		execute: async (toolCallId, params, signal, onUpdate) => {
			// Queued before the first await: the SDK starts a batch's calls in model order, and that
			// order is what the gate preserves.
			const release = await gate.acquire(access, signal);
			try {
				return await tool.execute(toolCallId, params, signal, onUpdate);
			} finally {
				release();
			}
		},
	};
}
