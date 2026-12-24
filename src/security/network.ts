/**
 * The network guard for the web tools: URL and redirect validation, and rejection of private,
 * loopback and link-local targets (including IPv4-mapped IPv6).
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { errorMessage } from "../shared/text-utils.js";
import { GuardBlockedError } from "./block-message.js";
import type { SecurityConfig } from "./types.js";

type ValidationStage = "request" | "redirect";

export interface NetworkGuardContext {
	config: SecurityConfig;
	/**
	 * True when the request is sent via an explicit HTTP/SOCKS proxy agent.
	 * In proxy mode the proxy performs DNS resolution (and local DNS often returns
	 * fake-IPs like `198.18.0.0/15`), so local DNS lookup is skipped while protocol,
	 * blocked-host, and literal private-IP checks remain enforced.
	 */
	viaProxy?: boolean;
}

export interface ValidatedNetworkTarget {
	url: string;
	hostname: string;
	resolvedAddress?: string;
}

export class NetworkGuardError extends GuardBlockedError {
	readonly url: string;
	readonly stage: ValidationStage;
	readonly category: string;
	readonly resolvedHost?: string;
	readonly resolvedAddress?: string;

	constructor(options: {
		url: string;
		stage: ValidationStage;
		category: string;
		message: string;
		resolvedHost?: string;
		resolvedAddress?: string;
	}) {
		super(options.message, { guard: "network", category: options.category, target: options.url });
		this.name = "NetworkGuardError";
		this.url = options.url;
		this.stage = options.stage;
		this.category = options.category;
		this.resolvedHost = options.resolvedHost;
		this.resolvedAddress = options.resolvedAddress;
	}
}

const BLOCKED_HOSTS = new Set(["localhost", "metadata.google.internal", "metadata", "169.254.169.254"]);
const PRIVATE_IPV4_CIDRS = [
	"0.0.0.0/8",
	"10.0.0.0/8",
	"100.64.0.0/10",
	"127.0.0.0/8",
	"169.254.0.0/16",
	"172.16.0.0/12",
	"192.168.0.0/16",
	"198.18.0.0/15",
] as const;
const PRIVATE_IPV6_CIDRS = ["::1/128", "::/128", "fc00::/7", "fe80::/10"] as const;

function normalizeHost(host: string): string {
	// WHATWG URL.hostname keeps the brackets on an IPv6 literal (e.g. "[::1]"),
	// but isIP()/DNS resolution both expect the bare address — without stripping
	// them, every IPv6 literal URL (public or private) falls through to a DNS
	// lookup of the literal bracketed string, which fails and rejects the
	// request regardless of whether the address was actually private.
	const unbracketed = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
	return unbracketed.trim().replace(/\.$/, "").toLowerCase();
}

function parseIpv4(ip: string): number | null {
	const parts = ip.split(".");
	if (parts.length !== 4) {
		return null;
	}
	let value = 0;
	for (const part of parts) {
		if (!/^\d+$/.test(part)) {
			return null;
		}
		const octet = Number.parseInt(part, 10);
		if (octet < 0 || octet > 255) {
			return null;
		}
		value = (value << 8) | octet;
	}
	return value >>> 0;
}

function expandIpv6(ip: string): string[] | null {
	const normalized = ip.toLowerCase();
	const hasEmbeddedIpv4 = normalized.includes(".");
	let working = normalized;
	if (hasEmbeddedIpv4) {
		const lastColon = working.lastIndexOf(":");
		if (lastColon === -1) {
			return null;
		}
		const ipv4 = parseIpv4(working.slice(lastColon + 1));
		if (ipv4 === null) {
			return null;
		}
		const high = ((ipv4 >>> 16) & 0xffff).toString(16);
		const low = (ipv4 & 0xffff).toString(16);
		working = `${working.slice(0, lastColon)}:${high}:${low}`;
	}

	const pieces = working.split("::");
	if (pieces.length > 2) {
		return null;
	}
	const left = pieces[0] ? pieces[0].split(":").filter(Boolean) : [];
	const right = pieces[1] ? pieces[1].split(":").filter(Boolean) : [];
	if (left.length + right.length > 8) {
		return null;
	}
	const fill = new Array(8 - left.length - right.length).fill("0");
	const groups = pieces.length === 2 ? [...left, ...fill, ...right] : left;
	return groups.length === 8 ? groups : null;
}

function parseIpv6(ip: string): bigint | null {
	const groups = expandIpv6(ip);
	if (!groups) {
		return null;
	}
	let value = 0n;
	for (const group of groups) {
		if (!/^[0-9a-f]{1,4}$/i.test(group)) {
			return null;
		}
		value = (value << 16n) | BigInt(Number.parseInt(group, 16));
	}
	return value;
}

function ipInCidr(ip: string, cidr: string): boolean {
	const [network, prefixText] = cidr.split("/");
	const prefix = Number.parseInt(prefixText ?? "", 10);
	if (!Number.isFinite(prefix)) {
		return false;
	}
	const version = isIP(ip);
	if (version === 4) {
		const ipValue = parseIpv4(ip);
		const networkValue = parseIpv4(network);
		if (ipValue === null || networkValue === null || prefix < 0 || prefix > 32) {
			return false;
		}
		const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
		return (ipValue & mask) === (networkValue & mask);
	}
	if (version === 6) {
		const ipValue = parseIpv6(ip);
		const networkValue = parseIpv6(network);
		if (ipValue === null || networkValue === null || prefix < 0 || prefix > 128) {
			return false;
		}
		const shift = 128 - prefix;
		if (shift === 128) {
			return true;
		}
		return ipValue >> BigInt(shift) === networkValue >> BigInt(shift);
	}
	return false;
}

function matchesAllowedHost(hostname: string, allowedHosts: string[]): boolean {
	const normalized = normalizeHost(hostname);
	return allowedHosts.some((candidate) => normalizeHost(candidate) === normalized);
}

/**
 * An IPv4-mapped IPv6 address (`::ffff:a.b.c.d`, the `::ffff:0:0/96` range) is the same host as
 * the embedded IPv4 address — a dual-stack socket connecting to `::ffff:127.0.0.1` reaches
 * loopback exactly as `127.0.0.1` would. `isPrivateAddress`/`matchesAllowedCidr` used to check
 * such an address only against the IPv6 private ranges, which do not cover this mapped range, so
 * a mapped private/loopback address (R4) sailed through as "not private". Returns the dotted-quad
 * form when `address` is a mapped IPv4 address, else `null`.
 */
function ipv4MappedEmbeddedAddress(address: string): string | null {
	if (isIP(address) !== 6) {
		return null;
	}
	const value = parseIpv6(address);
	if (value === null) {
		return null;
	}
	if (value >> 32n !== 0xffffn) {
		return null;
	}
	const low32 = value & 0xffffffffn;
	return [24n, 16n, 8n, 0n].map((shift) => Number((low32 >> shift) & 0xffn)).join(".");
}

/** Every address form a guard check must consider for `address`: itself, plus (when it is an
 * IPv4-mapped IPv6 address) the IPv4 address it actually maps to. */
function expandForGuardCheck(address: string): Array<{ address: string; version: 4 | 6 }> {
	const version = isIP(address);
	if (version === 4) {
		return [{ address, version: 4 }];
	}
	if (version === 6) {
		const mapped = ipv4MappedEmbeddedAddress(address);
		return mapped
			? [
					{ address, version: 6 },
					{ address: mapped, version: 4 },
				]
			: [{ address, version: 6 }];
	}
	return [];
}

function matchesAllowedCidr(address: string, allowedCidrs: string[]): boolean {
	return expandForGuardCheck(address).some(({ address: candidate }) =>
		allowedCidrs.some((cidr) => ipInCidr(candidate, cidr.trim())),
	);
}

function isBlockedHost(hostname: string): boolean {
	const normalized = normalizeHost(hostname);
	return normalized.endsWith(".localhost") || BLOCKED_HOSTS.has(normalized);
}

function isPrivateAddress(address: string): boolean {
	return expandForGuardCheck(address).some(({ address: candidate, version }) =>
		version === 4
			? PRIVATE_IPV4_CIDRS.some((cidr) => ipInCidr(candidate, cidr))
			: PRIVATE_IPV6_CIDRS.some((cidr) => ipInCidr(candidate, cidr)),
	);
}

async function validateUrlTarget(
	rawUrl: string,
	context: NetworkGuardContext,
	stage: ValidationStage,
): Promise<ValidatedNetworkTarget> {
	const url: URL = (() => {
		try {
			return new URL(rawUrl);
		} catch {
			throw new NetworkGuardError({
				url: rawUrl,
				stage,
				category: "invalid-url",
				message: `Invalid URL: ${rawUrl}`,
			});
		}
	})();

	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new NetworkGuardError({
			url: rawUrl,
			stage,
			category: "unsupported-scheme",
			message: `Only http/https URLs are allowed, got ${url.protocol || "unknown"}`,
		});
	}

	const hostname = normalizeHost(url.hostname);
	if (!hostname) {
		throw new NetworkGuardError({
			url: rawUrl,
			stage,
			category: "missing-host",
			message: `URL is missing a hostname: ${rawUrl}`,
		});
	}

	const { networkGuard } = context.config;
	if (!context.config.enabled || !networkGuard.enabled) {
		return { url: url.toString(), hostname };
	}

	if (matchesAllowedHost(hostname, networkGuard.allowedHosts)) {
		return { url: url.toString(), hostname };
	}

	if (isBlockedHost(hostname)) {
		throw new NetworkGuardError({
			url: rawUrl,
			stage,
			category: "blocked-host",
			message: `Blocked host: ${hostname}`,
			resolvedHost: hostname,
		});
	}

	if (isIP(hostname)) {
		if (!matchesAllowedCidr(hostname, networkGuard.allowedCidrs) && isPrivateAddress(hostname)) {
			throw new NetworkGuardError({
				url: rawUrl,
				stage,
				category: "private-address",
				message: `Blocked private network address: ${hostname}`,
				resolvedHost: hostname,
				resolvedAddress: hostname,
			});
		}
		return { url: url.toString(), hostname, resolvedAddress: hostname };
	}

	if (context.viaProxy) {
		return { url: url.toString(), hostname };
	}

	let records: Array<{ address: string; family: number }>;
	try {
		records = (await lookup(hostname, { all: true, verbatim: true })) as Array<{ address: string; family: number }>;
	} catch (error) {
		throw new NetworkGuardError({
			url: rawUrl,
			stage,
			category: "dns-failure",
			message: `Failed to resolve host ${hostname}: ${errorMessage(error)}`,
			resolvedHost: hostname,
		});
	}

	if (records.length === 0) {
		throw new NetworkGuardError({
			url: rawUrl,
			stage,
			category: "dns-failure",
			message: `Failed to resolve host ${hostname}`,
			resolvedHost: hostname,
		});
	}

	for (const record of records) {
		if (matchesAllowedCidr(record.address, networkGuard.allowedCidrs)) {
			return { url: url.toString(), hostname, resolvedAddress: record.address };
		}
		if (isPrivateAddress(record.address)) {
			throw new NetworkGuardError({
				url: rawUrl,
				stage,
				category: "private-address",
				message: `Blocked private network address resolved from ${hostname}: ${record.address}`,
				resolvedHost: hostname,
				resolvedAddress: record.address,
			});
		}
	}

	return { url: url.toString(), hostname, resolvedAddress: records[0]?.address };
}

export async function validateNetworkTarget(
	url: string,
	context: NetworkGuardContext,
): Promise<ValidatedNetworkTarget> {
	return validateUrlTarget(url, context, "request");
}

export async function validateRedirectTarget(
	url: string,
	context: NetworkGuardContext,
): Promise<ValidatedNetworkTarget> {
	return validateUrlTarget(url, context, "redirect");
}
