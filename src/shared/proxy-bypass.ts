import { isIP } from "node:net";

function stripBrackets(host: string): string {
	return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function defaultPortForProtocol(protocol: string): string {
	return protocol === "https:" ? "443" : protocol === "http:" ? "80" : "";
}

function parseIpv4(ip: string): number | null {
	const parts = ip.split(".");
	if (parts.length !== 4) return null;
	let value = 0;
	for (const part of parts) {
		if (!/^\d+$/.test(part)) return null;
		const octet = Number.parseInt(part, 10);
		if (octet < 0 || octet > 255) return null;
		value = (value << 8) | octet;
	}
	return value >>> 0;
}

function ipv4InCidr(ip: string, cidr: string): boolean {
	const [network, prefixText] = cidr.split("/");
	const prefix = Number.parseInt(prefixText ?? "", 10);
	if (!Number.isFinite(prefix) || prefix < 0 || prefix > 32) return false;
	const ipValue = parseIpv4(ip);
	const networkValue = parseIpv4(network);
	if (ipValue === null || networkValue === null) return false;
	const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
	return (ipValue & mask) === (networkValue & mask);
}

/** Redact credentials from a proxy URL (even malformed ones containing `://user:pass@`) before logging or printing. */
export function redactProxyUrl(raw: string): string {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		if (raw.includes("@")) return raw.replace(/:\/\/[^@\s]+@/, "://***@");
		return "[unparseable]";
	}
	if (url.username || url.password) {
		url.username = "***";
		url.password = "";
	}
	return url.toString();
}

/**
 * Check whether `targetUrl` should bypass a proxy according to a comma-separated
 * `NO_PROXY` / `PIPICLAW_NO_PROXY` list (supporting `*`, exact host, domain suffix,
 * `host:port`, exact IP, and IPv4 CIDR entries).
 */
export function shouldBypassProxy(targetUrl: string, noProxyList: string | undefined): boolean {
	const raw = noProxyList?.trim();
	if (!raw) return false;

	let parsed: URL;
	try {
		parsed = new URL(targetUrl);
	} catch {
		return false;
	}
	const targetHost = stripBrackets(parsed.hostname).toLowerCase().replace(/\.$/, "");
	const targetPort = parsed.port || defaultPortForProtocol(parsed.protocol);
	const targetIpVersion = isIP(targetHost);

	for (const item of raw.split(",")) {
		const entry = item.trim().toLowerCase();
		if (!entry) continue;
		if (entry === "*") return true;

		if (entry.includes("/") && targetIpVersion === 4) {
			if (ipv4InCidr(targetHost, entry)) return true;
			continue;
		}

		// Split optional `:port` (keeping bracketed IPv6 literals intact).
		let ruleHost = entry;
		let rulePort = "";
		if (entry.startsWith("[")) {
			const close = entry.indexOf("]");
			if (close === -1) continue;
			ruleHost = entry.slice(1, close);
			if (entry[close + 1] === ":") rulePort = entry.slice(close + 2);
		} else {
			const firstColon = entry.indexOf(":");
			const lastColon = entry.lastIndexOf(":");
			if (firstColon !== -1 && firstColon === lastColon) {
				ruleHost = entry.slice(0, firstColon);
				rulePort = entry.slice(firstColon + 1);
			}
		}

		if (rulePort && rulePort !== targetPort) continue;

		const normalizedRule = ruleHost.replace(/^\*?\./, "").replace(/\.$/, "");
		if (!normalizedRule) continue;

		if (targetHost === normalizedRule) return true;
		if (targetIpVersion === 0 && targetHost.endsWith(`.${normalizedRule}`)) return true;
	}

	return false;
}

/**
 * Resolve an HTTP/HTTPS proxy URL for `requestUrl` from standard environment variables
 * (`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY`, preferring lowercase when set).
 * Reuses `shouldBypassProxy` for exact host, domain suffix, port, and IPv4 CIDR matching.
 */
export function resolveProxyFromEnv(requestUrl: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
	const parsed = URL.parse(requestUrl);
	if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
		return undefined;
	}
	const noProxy = env.no_proxy?.trim() || env.NO_PROXY?.trim();
	if (shouldBypassProxy(requestUrl, noProxy)) {
		return undefined;
	}
	const raw =
		parsed.protocol === "https:"
			? env.https_proxy?.trim() || env.HTTPS_PROXY?.trim() || env.all_proxy?.trim() || env.ALL_PROXY?.trim()
			: env.http_proxy?.trim() || env.HTTP_PROXY?.trim() || env.all_proxy?.trim() || env.ALL_PROXY?.trim();
	if (!raw) {
		return undefined;
	}
	const candidate = raw.includes("://") ? raw : `${parsed.protocol}//${raw}`;
	return URL.parse(candidate) ? candidate : undefined;
}
