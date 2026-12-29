/**
 * Channel-neutral contract for `request_private_input`.
 *
 * Only non-secret metadata crosses this boundary: request ids, destination paths, purpose labels,
 * status transitions, and expiry timestamps. Secret values never enter tool results, channel
 * events, session JSONL, logs, or persistence files.
 */

export type PrivateInputStatus = "waiting" | "writing" | "saved" | "cancelled" | "expired" | "failed";

export interface PrivateInputRecord {
	id: string;
	conversationId: string;
	channelId: string;
	desk: string;
	owner: string;
	/** Canonical resolved destination path chosen when registering the request. */
	destination: string;
	purpose: string;
	status: PrivateInputStatus;
	createdAt: number;
	expiresAt: number;
	error?: string;
	notified?: boolean;
}

export interface PrivateInputRegistrationInput {
	channelId: string;
	desk: string;
	destination: string;
	purpose: string;
}

export interface PrivateInputToolMeta {
	requestId: string;
	resolvedPath: string;
	purpose: string;
	status: PrivateInputStatus;
	expiresAt: number;
}

export interface PrivateInputPort {
	registerRequest(input: PrivateInputRegistrationInput): Promise<PrivateInputRecord>;
	getRecord(requestId: string): PrivateInputRecord | undefined;
}
