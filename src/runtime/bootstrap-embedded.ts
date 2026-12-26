/**
 * Embedded runtime startup helper for `pipiclaw tui` when no background daemon holds the app home.
 */
import { join } from "node:path";
import { type BootstrapIO, type BootstrapPaths, bootstrapAppHome, printBootstrapSummary } from "../app/home.js";
import { prepareAppServices } from "../app/services.js";
import type { TriggerIngressPort } from "../events/types.js";
import * as log from "../log.js";
import { createRuntimeContext, type RuntimeContext, securityAudit } from "./bootstrap.js";
import { tryAcquireDaemonLock } from "./daemon-lock.js";

/** A runtime started inside the terminal process. */
export interface EmbeddedRuntime {
	/** Shut the runtime down in the daemon's order and release the app home. */
	stop(): Promise<void>;
}

/**
 * Start the runtime for `pipiclaw tui` when no daemon is running: only the Web API's local socket
 * is switched on (the terminal is its client). Returns `undefined` when another process already
 * holds the app home.
 */
export async function bootstrapEmbedded(paths: BootstrapPaths, io: BootstrapIO): Promise<EmbeddedRuntime | undefined> {
	printBootstrapSummary(bootstrapAppHome(paths), io, paths);
	const lock = await tryAcquireDaemonLock(paths.appHomeDir, "embedded");
	if (lock.kind === "held") return undefined;
	// The full-screen terminal owns stdout: the runtime logs to its file sink only.
	log.setConsoleLoggingEnabled(false);
	let runtime: RuntimeContext;
	try {
		const { settingsManager } = prepareAppServices(paths);
		const { WebApiTransport } = await import("../webapi/transport.js");
		let embeddedTriggers: TriggerIngressPort | undefined;
		runtime = await createRuntimeContext({
			paths,
			daemonLock: lock.handle,
			transports: [
				new WebApiTransport({
					config: { socket: true, keys: [] },
					stateDir: join(paths.appHomeDir, "state", "webapi"),
					audit: securityAudit(paths),
					triggerIngress: {
						lookupAuth: (desk, name) => embeddedTriggers?.lookupAuth(desk, name),
						handleTrigger: (request) =>
							embeddedTriggers
								? embeddedTriggers.handleTrigger(request)
								: Promise.resolve({ status: "not_found" }),
					},
				}),
			],
			registerSignalHandlers: false,
			startServices: true,
			settingsManager,
		});
		embeddedTriggers = runtime.triggers;
	} catch (error) {
		await lock.handle.release().catch(() => undefined);
		throw error;
	}
	return { stop: () => runtime.shutdown("manual") };
}
