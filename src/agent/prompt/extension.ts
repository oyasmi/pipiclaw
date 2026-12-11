/**
 * Final-boundary extension (spec 025 §6.11, §10.6).
 *
 * pi appends its own tail — skills, model identity, and cwd — after a custom
 * system prompt, so the last thing the model would otherwise read is
 * user-authored content. This extension runs at `before_agent_start`, the only
 * seam that sees the fully assembled prompt, and appends the runtime boundary
 * footer after it. It is a pure function of the prompt pi built: same input,
 * same bytes, so the provider-side cache prefix is unaffected.
 *
 * Pi 1.9.1 renders a `<model>` section from `systemPromptOptions.model`, which
 * `_baseSystemPromptOptions` snapshots at session build/reload rather than on
 * `setModel()`. Syncing `event.systemPromptOptions.model` from `ctx.model`
 * before reading `event.systemPrompt` keeps `/model` switches and backup-model
 * fallback from freezing the initial model's identity in `forceSystemPrompt`.
 *
 * The callback also hands the runner the prompt that is actually sent, so
 * `/context` and the debug manifest report the real thing rather than a stale
 * base prompt. Replace this with an SDK renderer seam once pi grows one.
 */

import type { BeforeAgentStartEvent, ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";

export interface PromptBoundaryExtensionOptions {
	/** The footer text; empty disables the append (the prompt is still reported). */
	getFooter: () => string;
	/** Receives the exact system prompt handed to the provider for this turn. */
	onFinalPrompt?: (systemPrompt: string) => void;
}

export function createPromptBoundaryExtension(options: PromptBoundaryExtensionOptions): ExtensionFactory {
	return (pi) => {
		pi.on("before_agent_start", (event: BeforeAgentStartEvent, ctx: ExtensionContext) => {
			if (ctx.model && event.systemPromptOptions) {
				event.systemPromptOptions.model = {
					id: ctx.model.id,
					name: ctx.model.name,
					provider: ctx.model.provider,
				};
			}
			const basePrompt = event.systemPrompt;
			const footer = options.getFooter().trim();
			const systemPrompt = footer ? `${basePrompt.trimEnd()}\n\n${footer}\n` : basePrompt;
			options.onFinalPrompt?.(systemPrompt);
			return { systemPrompt };
		});
	};
}
