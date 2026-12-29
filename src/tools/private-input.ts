import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import type { PrivateInputPort } from "../channel/private-input.js";
import { DEFAULT_SECURITY_CONFIG } from "../security/config.js";
import { checkPathGuard } from "../security/path-guard-check.js";
import type { SecurityConfig, SecurityRuntimeContext } from "../security/types.js";
import { RecoverableToolError } from "../shared/recoverable-error.js";
import { assertPathWritableUnderLease } from "../subagents/workspace-lease.js";

const privateInputSchema = Type.Object({
	destination: Type.String({ description: "Target file path to create exclusively." }),
	purpose: Type.String({ description: "Short reason shown to the user." }),
});

export interface PrivateInputToolOptions {
	privateInput: PrivateInputPort;
	desk: string;
	deskDir: string;
	channelId: string;
	securityConfig?: SecurityConfig;
	securityContext?: SecurityRuntimeContext;
	leaseOwnerRunId?: string;
}

export function createPrivateInputTool(options: PrivateInputToolOptions): AgentTool<typeof privateInputSchema> {
	const securityConfig = options.securityConfig ?? DEFAULT_SECURITY_CONFIG;
	const securityContext = options.securityContext ?? {
		agentWorkspaceDir: options.deskDir,
		cwd: options.deskDir,
	};

	return {
		name: "request_private_input",
		label: "request_private_input",
		description:
			"Ask the user to enter a secret directly into a new file without sending it through chat history or the model.",
		parameters: privateInputSchema,
		execute: async (_toolCallId, args) => {
			const destination = args.destination.trim();
			const purpose = args.purpose.trim();
			if (!destination) {
				throw new RecoverableToolError("Provide a non-empty destination file path.");
			}
			if (!purpose) {
				throw new RecoverableToolError("Provide a concise purpose label for the user.");
			}

			const guarded = await checkPathGuard(destination, "write", securityConfig, securityContext, {
				tool: "request_private_input",
				channelId: options.channelId,
			});
			assertPathWritableUnderLease(guarded, {
				deskDir: options.deskDir,
				excludeRunId: options.leaseOwnerRunId,
			});

			const parentDir = dirname(guarded);
			const fileName = basename(guarded);
			if (!fileName || fileName === "." || fileName === "..") {
				throw new RecoverableToolError("Destination must point to a file inside an existing directory.");
			}
			let parentReal: string;
			try {
				parentReal = await realpath(parentDir);
			} catch {
				throw new RecoverableToolError(
					`Parent directory does not exist: ${parentDir}. Create it first or pick another path.`,
				);
			}
			const resolvedPath = join(parentReal, fileName);

			try {
				await lstat(resolvedPath);
				throw new RecoverableToolError(
					`Destination already exists: ${resolvedPath}. Choose a new file path (exclusive creation only).`,
				);
			} catch (err) {
				if (err instanceof RecoverableToolError) throw err;
				if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
					throw new RecoverableToolError(`Cannot inspect destination ${resolvedPath}: ${(err as Error).message}`);
				}
			}

			const record = await options.privateInput.registerRequest({
				channelId: options.channelId,
				desk: options.desk,
				destination: resolvedPath,
				purpose,
			});

			return {
				content: [
					{
						type: "text",
						text:
							`Private input request ${record.id} is waiting for the user to write ${resolvedPath}. ` +
							"Stop this turn now and wait for their confirmation; do NOT ask for the secret in chat and do NOT read that file afterwards.",
					},
				],
				details: {
					requestId: record.id,
					resolvedPath,
					purpose,
					status: record.status,
					expiresAt: record.expiresAt,
				},
			};
		},
	};
}
