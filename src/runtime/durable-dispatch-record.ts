/**
 * On-disk record encoding, validation, redelivery notice formatting, and dead-letter copy for
 * `DurableDispatchService`.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { JobWakeDeliveryMeta, WakeEvent } from "../channel/channel-event.js";
import { isPlainObject } from "../shared/type-guards.js";

export type DispatchStatus = "pending" | "queued" | "running" | "exhausted";

export interface DurableDispatchRecord {
	version: 1;
	id: string;
	createdAt: string;
	status: DispatchStatus;
	event: WakeEvent;
	deliveries: number;
	leaseExpiresAt?: string;
	/** Backoff boundary set by `markRetryable` so repeatedly-failing wakes do not hot-loop. */
	nextAttemptAt?: string;
	/** Set when the record hits the poison-pill delivery limit; starts dead-letter retention. */
	exhaustedAt?: string;
}

export class CorruptDispatchError extends Error {}

/** Structured dispatch ids belonging to reactive chat orchestration and inbound triggers. */
const ORCHESTRATION_DISPATCH_ID_RE = /^(?:(?:subagent|job):.+:(?:done|update:\d+)|trigger:.+)$/;

export function isOrchestrationDispatchId(id: string | undefined): boolean {
	return typeof id === "string" && ORCHESTRATION_DISPATCH_ID_RE.test(id);
}

/**
 * Percent-encode opaque dispatch ids (which may contain `/` from channel ids) into flat,
 * reversible filenames under `state/dispatch/`.
 */
export function encodeDispatchId(id: string): string {
	return encodeURIComponent(id);
}

/** Inverse of {@link encodeDispatchId}. */
export function decodeDispatchId(encoded: string): string {
	try {
		return decodeURIComponent(encoded);
	} catch {
		return encoded;
	}
}

export function recordPath(stateDir: string, id: string): string {
	return join(stateDir, `${encodeDispatchId(id)}.json`);
}

/** Prefix a redelivered wake so the model checks for prior side effects before repeating them. */
export function withRedeliveryNotice(event: WakeEvent, deliveries: number): WakeEvent {
	if (deliveries <= 1) return event;
	return {
		...event,
		text:
			`[REDELIVERY:${deliveries}] This wake is delivery #${deliveries}; a previous delivery may have partially run. ` +
			"Before acting, check whether its side effects (files, messages, external calls) already exist, and do not repeat them.\n" +
			event.text,
	};
}

function describeWakeSource(event: WakeEvent): { label: string; nextStep?: string } {
	const tag = /^\[(SUBAGENT|JOB|EVENT|TRIGGER):([^:\]\s]+)/.exec(event.text);
	const id = tag?.[2];
	switch (tag?.[1]) {
		case "SUBAGENT":
			return { label: `委派 \`${id}\` 的完成通知`, nextStep: `用 \`/subagents show ${id}\` 查看结果` };
		case "JOB":
			return { label: `后台作业 \`${id}\` 的完成通知`, nextStep: "需要时让我查看这个作业的结果" };
		case "EVENT": {
			const name = id?.replace(/\.json$/, "");
			return { label: `定时事件 \`${name}\` 的一次触发`, nextStep: `用 \`/events history ${name}\` 查看触发记录` };
		}
		case "TRIGGER": {
			const name = id?.replace(/\.json$/, "");
			return { label: `入站触发器 \`${name}\` 的一次触发`, nextStep: `用 \`/events history ${name}\` 查看触发记录` };
		}
		default:
			return { label: "一次后台唤醒" };
	}
}

/** User-facing notice when a wake hits the poison-pill limit (`onExhausted`). */
export function renderDispatchExhaustedNotice(record: DurableDispatchRecord, stateDir: string): string {
	const source = describeWakeSource(record.event);
	const where = `排查记录在 \`${recordPath(stateDir, record.id)}\``;
	return (
		`⚠️ ${source.label}连续 ${record.deliveries} 次未能完成，已停止重试。\n` +
		(source.nextStep ? `${source.nextStep}；${where}。` : `${where}。`)
	);
}

export function dispatchId(event: WakeEvent): string {
	return createHash("sha256")
		.update(JSON.stringify([event.channelId, event.producer, event.ts, event.text]))
		.digest("hex");
}

function isValidDeliveryMeta(value: unknown): value is JobWakeDeliveryMeta {
	return (
		isPlainObject(value) &&
		value.kind === "job_completion" &&
		typeof value.desk === "string" &&
		value.desk.length > 0 &&
		typeof value.jobId === "string" &&
		value.jobId.length > 0 &&
		Number.isSafeInteger(value.byteStart) &&
		(value.byteStart as number) >= 0 &&
		Number.isSafeInteger(value.byteEnd) &&
		(value.byteEnd as number) >= (value.byteStart as number) &&
		typeof value.complete === "boolean"
	);
}

export function parseRecord(raw: string, id: string): DurableDispatchRecord {
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch (cause) {
		throw new CorruptDispatchError("Invalid dispatch JSON; have the deployer inspect the record.", { cause });
	}
	const date = (v: unknown) => typeof v === "string" && Number.isFinite(Date.parse(v));
	if (
		!isPlainObject(value) ||
		value.version !== 1 ||
		value.id !== id ||
		!date(value.createdAt) ||
		typeof value.status !== "string" ||
		!["pending", "queued", "running", "exhausted"].includes(value.status) ||
		!isPlainObject(value.event) ||
		value.event.source !== "wake" ||
		typeof value.event.channelId !== "string" ||
		!value.event.channelId ||
		typeof value.event.desk !== "string" ||
		!value.event.desk ||
		typeof value.event.ts !== "string" ||
		!value.event.ts ||
		typeof value.event.producer !== "string" ||
		!value.event.producer ||
		(value.event.presentation !== undefined && value.event.presentation !== "awaited") ||
		(value.event.deliveryMeta !== undefined && !isValidDeliveryMeta(value.event.deliveryMeta)) ||
		(value.event.images !== undefined &&
			(!Array.isArray(value.event.images) ||
				value.event.images.some(
					(image: unknown) =>
						!isPlainObject(image) ||
						typeof image.path !== "string" ||
						typeof image.mimeType !== "string" ||
						!Number.isSafeInteger(image.byteSize) ||
						(image.byteSize as number) < 0 ||
						(image.unsupportedFormat !== undefined && typeof image.unsupportedFormat !== "boolean"),
				))) ||
		typeof value.event.text !== "string" ||
		value.event.dispatchId !== id ||
		!Number.isSafeInteger(value.deliveries) ||
		(value.deliveries as number) < 0 ||
		(value.nextAttemptAt !== undefined && !date(value.nextAttemptAt)) ||
		(value.leaseExpiresAt !== undefined && !date(value.leaseExpiresAt)) ||
		(value.exhaustedAt !== undefined && !date(value.exhaustedAt))
	) {
		throw new CorruptDispatchError("Invalid dispatch structure; have the deployer inspect the record.");
	}
	return value as unknown as DurableDispatchRecord;
}
