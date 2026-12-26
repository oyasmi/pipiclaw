import { createServer, type Server } from "node:http";
import { getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLlmProxy } from "../src/app/proxy.js";
import { resolveProxyFromEnv } from "../src/shared/proxy-bypass.js";

const ENV_KEYS = [
	"PIPICLAW_PROXY",
	"PIPICLAW_NO_PROXY",
	"HTTP_PROXY",
	"http_proxy",
	"HTTPS_PROXY",
	"https_proxy",
	"NO_PROXY",
	"no_proxy",
] as const;

const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]])) as Record<
	(typeof ENV_KEYS)[number],
	string | undefined
>;

function clearProxyEnv(): void {
	for (const key of ENV_KEYS) delete process.env[key];
}

describe("installLlmProxy", () => {
	let originalDispatcher: ReturnType<typeof getGlobalDispatcher>;
	let server: Server;
	let serverUrl: string;
	let receivedUrls: string[];

	beforeEach(async () => {
		clearProxyEnv();
		receivedUrls = [];
		server = createServer((req, res) => {
			receivedUrls.push(req.url ?? "");
			res.writeHead(200, { "Content-Type": "text/plain" });
			res.end("proxied-ok");
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("expected an AddressInfo");
		serverUrl = `http://127.0.0.1:${address.port}`;
		originalDispatcher = getGlobalDispatcher();
		vi.spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(async () => {
		for (const key of ENV_KEYS) {
			const value = originalEnv[key];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		setGlobalDispatcher(originalDispatcher);
		vi.restoreAllMocks();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	it("does nothing when no proxy env var is set", () => {
		const result = installLlmProxy();
		expect(result).toEqual({ installed: false, source: "none" });
		expect(getGlobalDispatcher()).toBe(originalDispatcher);
	});

	// The "target" is a loopback port nothing listens on (65533 is outside the
	// fetch spec's forbidden-port list, unlike e.g. port 1). That is fine for a
	// through-proxy request: an HTTP proxy request only opens a TCP connection to
	// the proxy itself and sends the absolute target URI in the request line, so
	// the target never needs to be reachable.
	const unreachableTarget = "http://127.0.0.1:65533/";

	it("actually routes a plain-HTTP fetch through PIPICLAW_PROXY", async () => {
		process.env.PIPICLAW_PROXY = serverUrl;
		installLlmProxy();

		const response = await fetch(unreachableTarget);
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("proxied-ok");
		// Confirms the byte stream actually reached the proxy (rather than merely
		// asserting the global dispatcher symbol changed).
		expect(receivedUrls).toEqual([unreachableTarget]);
	});
});

describe("resolveProxyFromEnv", () => {
	it("resolves protocol-specific and ALL_PROXY env vars with lowercase precedence", () => {
		expect(
			resolveProxyFromEnv("https://example.com/a", {
				HTTPS_PROXY: "http://upper:8080",
				https_proxy: "http://lower:8080",
			}),
		).toBe("http://lower:8080");
		expect(
			resolveProxyFromEnv("https://example.com/a", {
				HTTPS_PROXY: "http://upper:8080",
			}),
		).toBe("http://upper:8080");
		expect(
			resolveProxyFromEnv("http://example.com/a", {
				HTTP_PROXY: "http://http-proxy:8080",
				HTTPS_PROXY: "http://https-proxy:8080",
			}),
		).toBe("http://http-proxy:8080");
		expect(
			resolveProxyFromEnv("https://example.com/a", {
				ALL_PROXY: "socks5://127.0.0.1:1080",
			}),
		).toBe("socks5://127.0.0.1:1080");
		expect(
			resolveProxyFromEnv("http://example.com/a", {
				all_proxy: "socks5://127.0.0.1:1081",
				ALL_PROXY: "socks5://127.0.0.1:1080",
			}),
		).toBe("socks5://127.0.0.1:1081");
	});

	it("honors NO_PROXY bypass rules including exact host, domain suffix, and IPv4 CIDR", () => {
		const env = {
			HTTPS_PROXY: "http://127.0.0.1:7890",
			NO_PROXY: "localhost, .internal.example, 10.0.0.0/8",
		};
		expect(resolveProxyFromEnv("https://localhost/health", env)).toBeUndefined();
		expect(resolveProxyFromEnv("https://api.internal.example/v1", env)).toBeUndefined();
		expect(resolveProxyFromEnv("https://10.2.3.4/status", env)).toBeUndefined();
		expect(resolveProxyFromEnv("https://example.com/page", env)).toBe("http://127.0.0.1:7890");
	});

	it("adds missing scheme from target URL and rejects non-HTTP(S) or invalid URLs", () => {
		expect(resolveProxyFromEnv("https://example.com/a", { HTTPS_PROXY: "127.0.0.1:7890" })).toBe(
			"https://127.0.0.1:7890",
		);
		expect(resolveProxyFromEnv("http://example.com/a", { HTTP_PROXY: "127.0.0.1:7890" })).toBe(
			"http://127.0.0.1:7890",
		);
		expect(resolveProxyFromEnv("ftp://example.com/file", { ALL_PROXY: "http://127.0.0.1:7890" })).toBeUndefined();
		expect(resolveProxyFromEnv("not-a-url", { HTTPS_PROXY: "http://127.0.0.1:7890" })).toBeUndefined();
		expect(resolveProxyFromEnv("https://example.com/a", { HTTPS_PROXY: "http://[::1" })).toBeUndefined();
	});
});
