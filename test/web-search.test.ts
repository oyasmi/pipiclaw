import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

const { requestMock } = vi.hoisted(() => ({ requestMock: vi.fn() }));

vi.mock("undici", async (importOriginal) => {
	const actual = await importOriginal<typeof import("undici")>();
	return { ...actual, request: requestMock };
});

import { DEFAULT_TOOLS_CONFIG, type PipiclawWebSearchConfig } from "../src/config/tools.js";
import { DEFAULT_SECURITY_CONFIG } from "../src/security/config.js";
import { createWebSearchTool } from "../src/tools/web-search.js";

const defaultWeb = DEFAULT_TOOLS_CONFIG.tools.web;
const duckDuckGoUrl = "https://html.duckduckgo.com/html/?q=example+query";
const parallelUrl = "https://api.parallel.ai/v1/search";
const tavilyUrl = "https://api.tavily.com/search";

function makeTool(search: Partial<PipiclawWebSearchConfig> = {}, timeoutMs?: number) {
	return createWebSearchTool({
		webConfig: { ...defaultWeb, search: { ...defaultWeb.search, ...search } },
		securityConfig: {
			...DEFAULT_SECURITY_CONFIG,
			networkGuard: { ...DEFAULT_SECURITY_CONFIG.networkGuard, enabled: false },
		},
		workspaceDir: "/workspace",
		...(timeoutMs !== undefined ? { timeoutMs } : {}),
	});
}

function reply(status: number, text: string, headers: Record<string, string> = {}) {
	const buf = Buffer.from(text);
	const body = Readable.from(buf.byteLength > 0 ? [buf] : []) as Readable & { dump: () => Promise<void> };
	body.dump = async () => {};
	return { statusCode: status, headers, body };
}

function abortablePending(_url: string, opts: { signal?: AbortSignal }) {
	return new Promise((_resolve, reject) => {
		if (opts.signal?.aborted) {
			reject(opts.signal.reason);
			return;
		}
		opts.signal?.addEventListener("abort", () => reject(opts.signal?.reason), { once: true });
	});
}

afterEach(() => {
	requestMock.mockReset();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe("web search", () => {
	it("searches DuckDuckGo without credentials and returns the original result URL", async () => {
		requestMock.mockResolvedValueOnce(
			reply(
				200,
				`
			<div class="result"><h2 class="result__title"><a href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2F">Example</a></h2><p class="result__snippet">A result</p></div>
			<div class="result"><a class="result__a" href="https://example.org/">Another</a></div>`,
			),
		);
		const result = await makeTool().execute("search", { query: "example query", count: 1 });

		expect(requestMock.mock.calls[0]?.[0]).toBe(duckDuckGoUrl);
		expect(result.details).toMatchObject({
			provider: "duckduckgo",
			results: [{ title: "Example", url: "https://example.com/", snippet: "A result" }],
		});
	});

	it("switches a DuckDuckGo 202 challenge to the configured backend once", async () => {
		requestMock
			.mockResolvedValueOnce(reply(202, "<form id=challenge-form></form>"))
			.mockResolvedValueOnce(reply(200, '{"results":[]}'));

		const result = await makeTool({ fallback: { provider: "tavily", apiKey: "fallback-key", baseUrl: "" } }).execute(
			"search",
			{ query: "example query" },
		);

		expect(requestMock.mock.calls.map(([url]) => url)).toEqual([duckDuckGoUrl, tavilyUrl]);
		expect(result.details).toMatchObject({
			provider: "tavily",
			fallback: { from: "duckduckgo", reason: "challenge" },
			results: [],
		});
	});

	it("recognizes a verification page served with HTTP 200", async () => {
		requestMock.mockResolvedValueOnce(reply(200, "<div id=anomaly-modal></div>"));
		await expect(makeTool().execute("search", { query: "example query" })).rejects.toMatchObject({
			kind: "challenge",
		});
		expect(requestMock).toHaveBeenCalledOnce();
	});

	it("reports a genuine empty DuckDuckGo result without switching providers", async () => {
		requestMock.mockResolvedValueOnce(reply(200, "<div class=no-results>No results</div>"));
		const result = await makeTool({ fallback: { provider: "tavily", apiKey: "fallback-key", baseUrl: "" } }).execute(
			"search",
			{ query: "example query" },
		);
		expect(requestMock).toHaveBeenCalledOnce();
		expect(result.details).toMatchObject({ provider: "duckduckgo", results: [] });
		expect(result.details).not.toHaveProperty("fallback");
	});

	it("switches on a non-JSON rate-limit response and uses only the fallback credentials", async () => {
		requestMock
			.mockResolvedValueOnce(reply(429, "<html>Rate limited</html>"))
			.mockResolvedValueOnce(reply(200, '{"results":[]}'));
		const result = await makeTool({
			provider: "parallel",
			apiKey: "primary-key",
			fallback: { provider: "tavily", apiKey: "fallback-key", baseUrl: "" },
		}).execute("search", { query: "example query", includeDomains: ["example.org"], publishedAfter: "2026-01-01" });

		expect(requestMock.mock.calls.map(([url]) => url)).toEqual([parallelUrl, tavilyUrl]);
		const fallback = requestMock.mock.calls[1]?.[1];
		expect(fallback?.headers).toMatchObject({ Authorization: "Bearer fallback-key" });
		expect(fallback?.headers).not.toHaveProperty("x-api-key");
		expect(JSON.parse(String(fallback?.body))).toMatchObject({
			include_domains: ["example.org"],
			start_date: "2026-01-01",
			filter_by_published_date: true,
		});
		expect(result.details).toMatchObject({
			provider: "tavily",
			fallback: { from: "parallel", reason: "rate_limit" },
		});

		requestMock
			.mockResolvedValueOnce(reply(402, "Payment Required"))
			.mockResolvedValueOnce(reply(200, '{"results":[]}'))
			.mockResolvedValueOnce(reply(403, "Forbidden"))
			.mockResolvedValueOnce(reply(503, "Down"));
		const from402 = await makeTool({
			provider: "parallel",
			apiKey: "primary-key",
			fallback: { provider: "tavily", apiKey: "fallback-key", baseUrl: "" },
		}).execute("search", { query: "example query" });
		expect(from402.details).toMatchObject({
			provider: "tavily",
			fallback: { from: "parallel", reason: "rate_limit" },
		});

		await expect(
			makeTool({
				provider: "duckduckgo",
				fallback: { provider: "tavily", apiKey: "fallback-key", baseUrl: "" },
			}).execute("search", { query: "example query" }),
		).rejects.toThrow(/duckduckgo failed \(challenge:.*fallback tavily also failed \(unavailable:/);

		requestMock.mockResolvedValueOnce(reply(200, '{"results":[]}'));
		await makeTool({ provider: "searxng", baseUrl: "https://searx.example/sub/" }).execute("search", {
			query: "example query",
		});
		expect(requestMock.mock.calls.at(-1)?.[0]).toBe("https://searx.example/sub/search?q=example+query&format=json");
		await expect(
			makeTool({ provider: "searxng", baseUrl: "https://user:pass@searx.example/" }).execute("search", {
				query: "example query",
			}),
		).rejects.toMatchObject({ kind: "configuration" });

		requestMock
			.mockResolvedValueOnce(reply(302, "", { location: "http://[::1" }))
			.mockResolvedValueOnce(reply(200, '{"results":[]}'));
		const fromBadRedirect = await makeTool({
			provider: "duckduckgo",
			fallback: { provider: "tavily", apiKey: "fallback-key", baseUrl: "" },
		}).execute("search", { query: "example query" });
		expect(fromBadRedirect.details).toMatchObject({
			provider: "tavily",
			fallback: { from: "duckduckgo", reason: "invalid_response" },
		});
	});

	it("keeps an authentication failure actionable and avoids a fallback request", async () => {
		requestMock.mockResolvedValueOnce(reply(401, ""));
		await expect(
			makeTool({ provider: "parallel", apiKey: "rejected-key" }).execute("search", { query: "example query" }),
		).rejects.toMatchObject({ kind: "configuration" });
		expect(requestMock).toHaveBeenCalledOnce();

		vi.stubEnv("CUSTOM_SEARCH_TOKEN", "expanded-secret");
		vi.stubEnv("TAVILY_API_KEY", "env-tavily-secret");
		vi.stubEnv("JINA_API_KEY", "env-jina-secret");
		try {
			requestMock.mockResolvedValueOnce(reply(200, '{"results":[]}'));
			await makeTool({ provider: "tavily", apiKey: "$CUSTOM_SEARCH_TOKEN" }).execute("search", {
				query: "env expand",
			});
			expect(requestMock.mock.calls.at(-1)?.[1]?.headers).toMatchObject({
				Authorization: "Bearer expanded-secret",
			});

			requestMock.mockResolvedValueOnce(reply(200, '{"results":[]}'));
			await makeTool({ provider: "tavily", apiKey: "" }).execute("search", { query: "env fallback tavily" });
			expect(requestMock.mock.calls.at(-1)?.[1]?.headers).toMatchObject({
				Authorization: "Bearer env-tavily-secret",
			});

			requestMock.mockResolvedValueOnce(reply(200, '{"data":[]}'));
			await makeTool({ provider: "jina", apiKey: "" }).execute("search", { query: "env fallback jina" });
			expect(requestMock.mock.calls.at(-1)?.[1]?.headers).toMatchObject({
				Authorization: "Bearer env-jina-secret",
			});

			await expect(
				makeTool({ provider: "tavily", apiKey: "$UNSET_SEARCH_KEY_XYZ" }).execute("search", {
					query: "unset env",
				}),
			).rejects.toMatchObject({
				kind: "configuration",
				message: expect.stringContaining("UNSET_SEARCH_KEY_XYZ"),
			});
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("does not silently remove source constraints if the provider returns malformed results", async () => {
		requestMock.mockResolvedValueOnce(reply(200, '{"error":"unexpected payload"}'));
		await expect(
			makeTool({ provider: "parallel", apiKey: "primary-key" }).execute("search", {
				query: "example query",
				includeDomains: ["example.org"],
			}),
		).rejects.toMatchObject({ kind: "invalid_response" });
		expect(requestMock).toHaveBeenCalledOnce();
	});

	it("reserves time to switch after a primary timeout and stops at the original deadline", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		requestMock.mockImplementation(abortablePending);
		const outcome = makeTool(
			{
				fallback: { provider: "tavily", apiKey: "fallback-key", baseUrl: "" },
			},
			90,
		)
			.execute("search", { query: "example query" })
			.catch((error: unknown) => error);

		await vi.advanceTimersByTimeAsync(59);
		expect(requestMock).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(1);
		expect(requestMock.mock.calls.map(([url]) => url)).toEqual([duckDuckGoUrl, tavilyUrl]);
		expect(requestMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
		await vi.advanceTimersByTimeAsync(30);
		expect(requestMock.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
		expect(await outcome).toMatchObject({ kind: "timeout" });
		expect(requestMock).toHaveBeenCalledTimes(2);
	});

	it("cancels pending HTTP work and avoids fallback when the caller aborts", async () => {
		let arrived: (() => void) | undefined;
		const started = new Promise<void>((resolve) => {
			arrived = resolve;
		});
		requestMock.mockImplementation((url: string, opts: { signal?: AbortSignal }) => {
			arrived?.();
			return abortablePending(url, opts);
		});
		const controller = new AbortController();
		const tool = makeTool({ provider: "parallel", apiKey: "primary-key" });
		const outcome = tool.execute("search", { query: "example query" }, controller.signal);
		await started;
		const reason = new Error("caller stopped");
		controller.abort(reason);
		await expect(outcome).rejects.toBe(reason);
		expect(requestMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
		expect(requestMock).toHaveBeenCalledOnce();
	});

	it("sends a single native Parallel request with separate intent, keywords, and source policy", async () => {
		requestMock.mockResolvedValueOnce(
			reply(
				200,
				JSON.stringify({
					search_id: "search_probe",
					results: [
						{
							url: "https://example.org/report",
							title: "Report",
							publish_date: "2026-02-02",
							excerpts: ["Original statement", "Source table"],
						},
						{ url: "https://other.example.org", title: "Other", publish_date: null, excerpts: ["Other"] },
					],
				}),
			),
		);
		const result = await makeTool({ provider: "parallel", apiKey: "parallel-key", mode: "advanced" }).execute(
			"search",
			{
				query: "example query",
				count: 1,
				objective: "Find primary evidence on the stated subject.",
				queries: ["alternate terms", "example query"],
				includeDomains: ["Example.ORG"],
				excludeDomains: ["archive.example.org"],
				publishedAfter: "2026-01-01",
			},
		);

		expect(requestMock).toHaveBeenCalledOnce();
		expect(requestMock.mock.calls[0]?.[0]).toBe(parallelUrl);
		expect(requestMock.mock.calls[0]?.[1]?.headers).toMatchObject({ "x-api-key": "parallel-key" });
		expect(JSON.parse(String(requestMock.mock.calls[0]?.[1]?.body))).toMatchObject({
			objective: "Find primary evidence on the stated subject.",
			search_queries: ["example query", "alternate terms"],
			mode: "advanced",
			advanced_settings: {
				max_results: 1,
				source_policy: {
					include_domains: ["example.org"],
					exclude_domains: ["archive.example.org"],
					after_date: "2026-01-01",
				},
			},
		});
		expect(result.details).toMatchObject({
			provider: "parallel",
			searchId: "search_probe",
			results: [
				{
					url: "https://example.org/report",
					publishedDate: "2026-02-02",
					snippet: "Original statement\n\nSource table",
				},
			],
		});
		expect(result.details.results).toHaveLength(1);
		expect(result.content[0]).toMatchObject({ text: expect.stringContaining("2026-02-02") });
	});
});
