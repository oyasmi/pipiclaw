import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

const authPaths = new WeakMap<ModelRuntime, string>();
const pendingByPath = new Map<string, Map<Promise<void>, ModelRuntime>>();

/** Track work, not idle runtimes: detached maintenance must not accumulate SDK instances. */
export function registerModelRuntime(runtime: ModelRuntime, authPath: string): void {
	authPaths.set(runtime, authPath);
}

/** A cancelled caller can leave a rotated OAuth token still being saved by the SDK. */
export function trackModelWork<T>(runtime: ModelRuntime, run: () => Promise<T>): Promise<T> {
	const operation = Promise.resolve().then(run);
	const authPath = authPaths.get(runtime);
	if (authPath) {
		const pending = pendingByPath.get(authPath) ?? new Map<Promise<void>, ModelRuntime>();
		pendingByPath.set(authPath, pending);
		const settled = operation.then(
			() => runtime.settleCredentialWrites(),
			() => runtime.settleCredentialWrites(),
		);
		pending.set(settled, runtime);
		const remove = () => {
			pending.delete(settled);
			if (pending.size === 0) pendingByPath.delete(authPath);
		};
		void settled.then(remove, remove);
	}
	return operation;
}

/**
 * Retire a `ModelRuntime`: synchronously aborts its internal lifetime signal so no new
 * catalog or OAuth refresh can start, while registering its credential settlement promise
 * under `authPath` so `flushModelCredentials` still drains any in-flight write at shutdown.
 */
export function retireModelRuntime(runtime: ModelRuntime): Promise<void> {
	const settling = runtime.dispose();
	const authPath = authPaths.get(runtime);
	if (authPath) {
		const pending = pendingByPath.get(authPath) ?? new Map<Promise<void>, ModelRuntime>();
		pendingByPath.set(authPath, pending);
		pending.set(settling, runtime);
		const remove = () => {
			pending.delete(settling);
			if (pending.size === 0) pendingByPath.delete(authPath);
		};
		void settling.then(remove, remove);
	}
	return settling;
}

/** The runtime's shutdown phase supplies the deadline and retains the daemon lock on timeout. */
export async function flushModelCredentials(authPath: string): Promise<void> {
	for (;;) {
		const pending = pendingByPath.get(authPath);
		if (!pending?.size) return;
		await Promise.all([
			...pending.keys(),
			...[...new Set(pending.values())].map((runtime) => runtime.settleCredentialWrites()),
		]);
	}
}
