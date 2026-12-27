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
import { resetSearchRuntimeState } from "../src/web/search-runtime.js";

const defaultWeb = DEFAULT_TOOLS_CONFIG.tools.web;
const bingHomeUrl = "https://www.bing.com/";
const bingSearchUrl = "https://www.bing.com/search?q=example+query&mkt=en-US&setlang=en";
const duckDuckGoUrl = "https://html.duckduckgo.com/html/";
const parallelUrl = "https://api.parallel.ai/v1/search";
const exaUrl = "https://api.exa.ai/search";
const tavilyUrl = "https://api.tavily.com/search";

function makeTool(search: Partial<PipiclawWebSearchConfig> = {}, timeoutMs?: number) {
	return createWebSearchTool({
		webConfig: {
			...defaultWeb,
			search: {
				provider: "duckduckgo",
				apiKey: "",
				baseUrl: "",
				fallbacks: [],
				...search,
			},
		},
		securityConfig: {
			...DEFAULT_SECURITY_CONFIG,
			networkGuard: { ...DEFAULT_SECURITY_CONFIG.networkGuard, enabled: false },
		},
		workspaceDir: "/workspace",
		...(timeoutMs !== undefined ? { timeoutMs } : {}),
	});
}

function reply(status: number, text: string, headers: Record<string, string | string[]> = {}) {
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

function encodeBingUrl(target: string): string {
	return `https://www.bing.com/ck/a?u=a1${Buffer.from(target).toString("base64url")}&ntb=1`;
}

afterEach(() => {
	requestMock.mockReset();
	resetSearchRuntimeState();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe("web search", () => {
	it("searches DuckDuckGo via POST with browser form headers, filters ads, and strips tracking params", async () => {
		requestMock.mockResolvedValueOnce(
			reply(
				200,
				`
			<div class="result result--ad"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fad.example%2F">Ad class</a></div>
			<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fduckduckgo.com%2Fy.js%3Ffoo%3D1">Ad redirect</a></div>
			<div class="result"><h2 class="result__title"><a href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fpost%3Futm_source%3Dddg%26page%3D2">Example</a></h2><p class="result__snippet">A result</p></div>
			<div class="result"><a class="result__a" href="https://example.org/story.js">Story</a></div>`,
			),
		);
		const result = await makeTool().execute("search", { query: "example query", count: 2 });

		expect(requestMock.mock.calls[0]?.[0]).toBe(duckDuckGoUrl);
		expect(requestMock.mock.calls[0]?.[1]).toMatchObject({
			method: "POST",
			body: "q=example+query&b=",
			headers: {
				Origin: "https://html.duckduckgo.com",
				Referer: duckDuckGoUrl,
				"Sec-Fetch-Site": "same-origin",
				"Content-Type": "application/x-www-form-urlencoded",
			},
		});
		expect(requestMock.mock.calls[0]?.[1]?.headers?.["User-Agent"]).not.toContain("Pipiclaw/");
		expect(result.details).toMatchObject({
			provider: "duckduckgo",
			results: [
				{ title: "Example", url: "https://example.com/post?page=2", snippet: "A result" },
				{ title: "Story", url: "https://example.org/story.js", snippet: "" },
			],
		});
	});

	it("searches Bing with cookie bootstrap, redirect unwrap, stale-cookie retry, and challenge/empty detection", async () => {
		const target = "https://docs.example.com/guide?utm_medium=cpc&id=42";
		requestMock
			.mockResolvedValueOnce(
				reply(200, "<html></html>", {
					"set-cookie": ["MUID=abc123; Expires=Wed, 21 Oct 2027 07:28:00 GMT; Path=/", "SRCHUSR=1; Path=/"],
				}),
			)
			.mockResolvedValueOnce(
				reply(
					200,
					`<ol>
						<li class="b_algo"><h2><a href="${encodeBingUrl(target)}">Docs Guide</a></h2><div class="b_caption"><p>Helpful guide snippet</p></div></li>
						<li class="b_algo"><h2><a href="${encodeBingUrl("https://docs.example.com/guide?id=42#top")}">Duplicate</a></h2><p>Dup</p></li>
						<div class="b_ad"><ol><li class="b_algo"><h2><a href="https://ad.example.com/">Ad</a></h2></li></ol></div>
					</ol>`,
				),
			);

		const result = await makeTool({ provider: "bing" }).execute("search", { query: "example query", count: 5 });
		expect(requestMock.mock.calls.map(([url]) => url)).toEqual([bingHomeUrl, bingSearchUrl]);
		expect(requestMock.mock.calls[1]?.[1]?.headers?.Cookie).toBe("MUID=abc123; SRCHUSR=1");
		expect(result.details).toMatchObject({
			provider: "bing",
			results: [
				{ title: "Docs Guide", url: "https://docs.example.com/guide?id=42", snippet: "Helpful guide snippet" },
			],
		});

		// Empty non-b_no page triggers one fresh cookie bootstrap + retry.
		requestMock
			.mockResolvedValueOnce(reply(200, "<html><p>degraded</p></html>"))
			.mockResolvedValueOnce(reply(200, "", { "set-cookie": "MUID=fresh; Path=/" }))
			.mockResolvedValueOnce(
				reply(
					200,
					`<li class="b_algo"><h2><a href="${encodeBingUrl("https://fresh.example/")}">Fresh</a></h2></li>`,
				),
			);
		const retried = await makeTool({ provider: "bing" }).execute("search", { query: "another query" });
		expect(retried.details.results).toEqual([{ title: "Fresh", url: "https://fresh.example/", snippet: "" }]);

		// Genuine empty result returns [] without switching providers.
		requestMock.mockResolvedValueOnce(reply(200, '<li class="b_no">There are no results</li>'));
		const empty = await makeTool({
			provider: "bing",
			fallbacks: [{ provider: "duckduckgo", apiKey: "", baseUrl: "" }],
		}).execute("search", { query: "totally empty query" });
		expect(empty.details).toMatchObject({ provider: "bing", results: [] });
		expect(empty.details).not.toHaveProperty("fallback");

		// Captcha challenge classifies as challenge.
		requestMock.mockResolvedValueOnce(reply(200, '<div id="b_captcha">verify</div>'));
		await expect(makeTool({ provider: "bing" }).execute("search", { query: "captcha query" })).rejects.toMatchObject({
			kind: "challenge",
		});
	});

	it("switches a DuckDuckGo 202 challenge to the configured backend once", async () => {
		requestMock
			.mockResolvedValueOnce(reply(202, "<form id=challenge-form></form>"))
			.mockResolvedValueOnce(reply(200, '{"results":[]}'));

		const result = await makeTool({
			fallbacks: [{ provider: "tavily", apiKey: "fallback-key", baseUrl: "" }],
		}).execute("search", { query: "example query" });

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
		const result = await makeTool({
			fallbacks: [{ provider: "tavily", apiKey: "fallback-key", baseUrl: "" }],
		}).execute("search", { query: "example query" });
		expect(requestMock).toHaveBeenCalledOnce();
		expect(result.details).toMatchObject({ provider: "duckduckgo", results: [] });
		expect(result.details).not.toHaveProperty("fallback");
	});

	it("walks ordered fallback chains, cools down failing primaries, caches non-empty results, and retries 429 Retry-After on the last candidate", async () => {
		// 1. Ordered chain: exa (429) -> bing (challenge) -> duckduckgo (ok)
		requestMock
			.mockResolvedValueOnce(reply(429, "rate limited"))
			.mockResolvedValueOnce(reply(200, "", { "set-cookie": "MUID=1; Path=/" }))
			.mockResolvedValueOnce(reply(200, '<div id="b_captcha"></div>'))
			.mockResolvedValueOnce(
				reply(
					200,
					'<div class="result"><a class="result__a" href="https://ok.example/">Recovered</a><p class="result__snippet">ok</p></div>',
				),
			);

		const tool = makeTool({
			provider: "exa",
			apiKey: "exa-key",
			fallbacks: [
				{ provider: "bing", apiKey: "", baseUrl: "" },
				{ provider: "duckduckgo", apiKey: "", baseUrl: "" },
			],
		});
		const first = await tool.execute("s1", { query: "chain query" });
		expect(first.details).toMatchObject({
			provider: "duckduckgo",
			fallback: { from: "exa", reason: "challenge" },
			results: [{ title: "Recovered", url: "https://ok.example/", snippet: "ok" }],
		});

		// 2. Identical query hits short-TTL cache with 0 extra HTTP requests.
		const cached = await tool.execute("s2", { query: "chain query" });
		expect(cached.details).toMatchObject({ provider: "duckduckgo", cached: true, durationMs: 0 });
		expect(requestMock).toHaveBeenCalledTimes(4);

		// 3. Different query skips both cooled-down exa and bing and hits healthy duckduckgo directly.
		requestMock.mockResolvedValueOnce(
			reply(200, '<div class="result"><a class="result__a" href="https://direct.example/">Direct</a></div>'),
		);
		const afterCooldown = await tool.execute("s3", { query: "second query" });
		expect(afterCooldown.details.provider).toBe("duckduckgo");
		expect(requestMock.mock.calls.at(-1)?.[0]).toBe(duckDuckGoUrl);

		// 4. Last candidate with 429 Retry-After waits once and retries.
		requestMock.mockReset();
		resetSearchRuntimeState();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		requestMock
			.mockResolvedValueOnce(reply(429, "slow down", { "retry-after": "1" }))
			.mockResolvedValueOnce(reply(200, '{"results":[{"title":"OK","url":"https://ok.example/","content":"yes"}]}'));
		const retryPromise = makeTool({ provider: "tavily", apiKey: "tv-key", mode: "advanced" }, 10_000).execute("s4", {
			query: "retry after query",
		});
		await vi.advanceTimersByTimeAsync(1_000);
		const retried = await retryPromise;
		expect(retried.details.provider).toBe("tavily");
		expect(JSON.parse(String(requestMock.mock.calls[0]?.[1]?.body))).toMatchObject({ search_depth: "advanced" });
		expect(requestMock).toHaveBeenCalledTimes(2);
	});

	it("supports Exa search, SearXNG custom headers with publishedDate, and multi-query merge/dedupe", async () => {
		vi.stubEnv("SEARX_TOKEN", "sx-secret");
		try {
			requestMock.mockResolvedValueOnce(
				reply(
					200,
					JSON.stringify({
						requestId: "exa_req_1",
						results: [
							{
								title: "Paper",
								url: "https://arxiv.org/abs/1234.5678",
								publishedDate: "2026-05-01T00:00:00.000Z",
								highlights: ["First highlight", "Second highlight"],
							},
						],
					}),
				),
			);
			const exa = await makeTool({ provider: "exa", apiKey: "exa-key", mode: "advanced" }).execute("exa", {
				query: "agent search",
				includeDomains: ["arxiv.org"],
				publishedAfter: "2026-01-01",
			});
			expect(requestMock.mock.calls[0]?.[0]).toBe(exaUrl);
			expect(requestMock.mock.calls[0]?.[1]?.headers).toMatchObject({ "x-api-key": "exa-key" });
			expect(JSON.parse(String(requestMock.mock.calls[0]?.[1]?.body))).toMatchObject({
				type: "deep",
				includeDomains: ["arxiv.org"],
				startPublishedDate: "2026-01-01T00:00:00.000Z",
			});
			expect(exa.details).toMatchObject({
				provider: "exa",
				searchId: "exa_req_1",
				results: [
					{
						title: "Paper",
						url: "https://arxiv.org/abs/1234.5678",
						publishedDate: "2026-05-01",
						snippet: "First highlight\n\nSecond highlight",
					},
				],
			});

			requestMock.mockResolvedValueOnce(
				reply(
					200,
					JSON.stringify({
						results: [
							{
								title: "SX",
								url: "https://sx.example/doc",
								content: "snippet",
								publishedDate: "2026-06-10T12:00:00Z",
							},
						],
					}),
				),
			);
			const sx = await makeTool({
				provider: "searxng",
				baseUrl: "https://searx.example/sub/",
				headers: { Authorization: "Bearer $SEARX_TOKEN" },
			}).execute("sx", { query: "self hosted" });
			expect(requestMock.mock.calls.at(-1)?.[0]).toBe("https://searx.example/sub/search?q=self+hosted&format=json");
			expect(requestMock.mock.calls.at(-1)?.[1]?.headers).toMatchObject({ Authorization: "Bearer sx-secret" });
			expect(sx.details.results[0]).toMatchObject({ publishedDate: "2026-06-10" });

			// Multi-query merge & dedupe for non-Parallel providers.
			requestMock
				.mockResolvedValueOnce(
					reply(
						200,
						JSON.stringify({
							results: [
								{ title: "A1", url: "https://a.example/1", content: "one" },
								{ title: "Shared", url: "https://shared.example/#top", content: "s1" },
							],
						}),
					),
				)
				.mockResolvedValueOnce(
					reply(
						200,
						JSON.stringify({
							results: [
								{ title: "SharedDup", url: "https://shared.example/", content: "s2" },
								{ title: "B1", url: "https://b.example/1", content: "two" },
							],
						}),
					),
				);
			const merged = await makeTool({ provider: "tavily", apiKey: "tv-key" }).execute("mq", {
				query: "first q",
				queries: ["second q"],
				count: 3,
			});
			expect(merged.details.results.map((r) => r.url)).toEqual([
				"https://a.example/1",
				"https://shared.example/",
				"https://b.example/1",
			]);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("switches on a non-JSON rate-limit response and uses only the fallback credentials", async () => {
		requestMock
			.mockResolvedValueOnce(reply(429, "<html>Rate limited</html>"))
			.mockResolvedValueOnce(reply(200, '{"results":[]}'));
		const result = await makeTool({
			provider: "parallel",
			apiKey: "primary-key",
			fallbacks: [{ provider: "tavily", apiKey: "fallback-key", baseUrl: "" }],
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

		resetSearchRuntimeState();
		requestMock
			.mockResolvedValueOnce(reply(402, "Payment Required"))
			.mockResolvedValueOnce(reply(200, '{"results":[]}'))
			.mockResolvedValueOnce(reply(403, "Forbidden"))
			.mockResolvedValueOnce(reply(503, "Down"));
		const from402 = await makeTool({
			provider: "parallel",
			apiKey: "primary-key",
			fallbacks: [{ provider: "tavily", apiKey: "fallback-key", baseUrl: "" }],
		}).execute("search", { query: "example query" });
		expect(from402.details).toMatchObject({
			provider: "tavily",
			fallback: { from: "parallel", reason: "rate_limit" },
		});

		await expect(
			makeTool({
				provider: "duckduckgo",
				fallbacks: [{ provider: "tavily", apiKey: "fallback-key", baseUrl: "" }],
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

		resetSearchRuntimeState();
		requestMock
			.mockResolvedValueOnce(reply(302, "", { location: "http://[::1" }))
			.mockResolvedValueOnce(reply(200, '{"results":[]}'));
		const fromBadRedirect = await makeTool({
			provider: "duckduckgo",
			fallbacks: [{ provider: "tavily", apiKey: "fallback-key", baseUrl: "" }],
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
				"X-Retain-Images": "none",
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
				fallbacks: [{ provider: "tavily", apiKey: "fallback-key", baseUrl: "" }],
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
