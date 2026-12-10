import * as log from "../../log.js";
import { errorMessage } from "../../shared/text-utils.js";

/**
 * Serializes session-resource reloads against prompts.
 *
 * A refresh requested mid-prompt is deferred, then started once the prompt
 * settles — but deliberately *not* awaited by that prompt. A reload reloads
 * settings, skills, sub-agents and the SDK session; `/new` in particular defers
 * a full reload into the prompt's epilogue, and awaiting it there kept the turn
 * (and the channel's busy state) open for as long as the slowest step took. The
 * next prompt still waits on `reloadChain`, so no turn ever runs against
 * half-reloaded resources.
 */
export class SessionResourceGate {
	private activePromptCount = 0;
	private refreshPending = false;
	private reloadChain: Promise<void> = Promise.resolve();

	constructor(
		private readonly reloadSessionResources: () => Promise<void>,
		private readonly isBusy: () => boolean = () => false,
	) {}

	private get blocked(): boolean {
		return this.activePromptCount > 0 || this.isBusy();
	}

	async runPrompt<T>(operation: () => Promise<T>): Promise<T> {
		for (;;) {
			if (this.refreshPending && !this.blocked) {
				await this.flushPendingRefresh();
			}
			const chain = this.reloadChain;
			await chain;
			if (this.reloadChain === chain && (!this.refreshPending || this.blocked)) {
				break;
			}
		}
		this.activePromptCount++;
		try {
			return await operation();
		} finally {
			this.activePromptCount--;
			// Detached: `flushPendingRefresh` has already published the new
			// `reloadChain` by the time it first yields, so the next `runPrompt`
			// orders behind this reload without this turn waiting for it.
			void this.flushPendingRefresh();
		}
	}

	/**
	 * Request a reload. Resolves once the reload has run when the gate is idle;
	 * while a prompt, stream, or compaction is active it only records the request
	 * and defers execution until the session returns to idle.
	 */
	async requestRefresh(): Promise<void> {
		this.refreshPending = true;
		if (this.blocked) {
			return;
		}
		await this.flushPendingRefresh();
	}

	/** Re-mark a refresh as pending when a reload discovers the session became busy mid-flight. */
	deferRefresh(): void {
		this.refreshPending = true;
	}

	/** Flush a deferred refresh once external busy state (streaming/compaction) clears. */
	async flushIfIdle(): Promise<void> {
		await this.flushPendingRefresh();
	}

	/** Await any reload currently in flight (shutdown/tests). Never rejects. */
	async whenSettled(): Promise<void> {
		await this.reloadChain;
	}

	private async flushPendingRefresh(): Promise<void> {
		if (!this.refreshPending || this.blocked) {
			return;
		}

		this.refreshPending = false;
		const runReload = async (): Promise<void> => {
			if (this.blocked) {
				this.refreshPending = true;
				return;
			}
			try {
				await this.reloadSessionResources();
			} catch (error) {
				// The chain is awaited by the next prompt and by detached callers, so a
				// failed reload must never reject it: log and carry the previous resources.
				log.logWarn("agent.session.resources_reload_failed", "Session resource reload failed", {
					reason: errorMessage(error),
				});
			}
		};

		this.reloadChain = this.reloadChain.then(runReload, runReload);
		await this.reloadChain;

		if (this.refreshPending && !this.blocked) {
			await this.flushPendingRefresh();
		}
	}
}
