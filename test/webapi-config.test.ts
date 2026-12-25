import { readFileSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	ChannelConfigError,
	generateWebApiKey as generateKey,
	hashWebApiKey as hashKey,
} from "../src/channel/config.js";
import { webapiKeysPath } from "../src/paths.js";
import { parseJsoncStrict } from "../src/shared/jsonc.js";
import { authenticate } from "../src/webapi/auth.js";
import { isLoopbackHost, parseTcpAddress, parseWebApiConfig } from "../src/webapi/config.js";
import { runWebApiCommand } from "../src/webapi/key-command.js";
import { loadWebApiKeysFile, parseWebApiKeysList } from "../src/webapi/keys-store.js";
import { useTempDirs } from "./helpers/fixtures.js";
import { bootstrapPathsIn } from "./support/fake-runner.js";

const issuesOf = (section: unknown): string[] => {
	try {
		parseWebApiConfig(section);
	} catch (error) {
		if (error instanceof ChannelConfigError) return error.issues;
		throw error;
	}
	return [];
};

const goodKey = { name: "ci", sha256: hashKey("k"), desks: ["default"] };

describe("webapi config", () => {
	it("tells loopback from reachable-by-others addresses", () => {
		for (const host of ["127.0.0.1", "127.8.9.10", "::1", "[::1]", "localhost"]) {
			expect(isLoopbackHost(host), host).toBe(true);
		}
		// 127.0.0.1.evil.com and 128.x must not pass for loopback: a non-loopback bind without TLS leaks the key.
		for (const host of ["0.0.0.0", "10.0.0.5", "8.8.8.8", "128.0.0.1", "127.0.0.1.evil.com", "::", "127.0.0"]) {
			expect(isLoopbackHost(host), host).toBe(false);
		}
		expect(parseTcpAddress("[::1]:8787")).toEqual({ host: "::1", port: 8787, loopback: true });
		expect(parseTcpAddress("localhost:99999")).toBeUndefined();
	});

	it("refuses unsafe, empty, or legacy inline-keys setups, and validates key entries in keys-store", () => {
		expect(issuesOf({ socket: false })[0]).toMatch(/监听/);
		expect(issuesOf({ socket: true, tcp: null, tls: null })).toEqual([]);
		expect(issuesOf({ socket: true, tcp: "", tls: { cert: "", key: "" } })).toEqual([]);
		expect(issuesOf({ tcp: "0.0.0.0:8787" })).toEqual([]);
		expect(issuesOf({ tcp: "0.0.0.0:8787", tls: { cert: "/c.pem", key: "/k.pem" } })).toEqual([]);
		expect(issuesOf({ tls: { cert: "rel.pem", key: "/k.pem" } })[0]).toMatch(/绝对路径/);
		expect(issuesOf({ tcp: "127.0.0.1:8787", keys: [goodKey] })[0]).toContain("state/webapi/keys.json");

		const keyIssues = parseWebApiKeysList([
			goodKey,
			{ ...goodKey },
			{ name: "Bad Name", sha256: "abc", desks: [] },
			{ name: "no-desk", sha256: hashKey("x"), desks: ["UPPER"] },
			{ ...goodKey, name: "extra-field", secret: "nope" },
		]).issues;
		expect(keyIssues.join("\n")).toMatch(/重复/);
		expect(keyIssues.join("\n")).toMatch(/keys\[2\]\.name/);
		expect(keyIssues.join("\n")).toMatch(/keys\[2\]\.sha256/);
		expect(keyIssues.join("\n")).toMatch(/keys\[3\]\.desks/);
		expect(keyIssues.join("\n")).toContain("`secret`");

		// Wildcard "*" desk is accepted alongside valid desk names.
		expect(parseWebApiKeysList([{ name: "admin", sha256: hashKey("a"), desks: ["*"] }]).issues).toEqual([]);

		// Unknown keys inside webapi / tls are rejected cleanly instead of silently ignored.
		const unknownIssues = issuesOf({
			socket: true,
			port: 8787,
			tls: { cert: "/c.pem", key: "/k.pem", extra: true },
		});
		expect(unknownIssues.join("\n")).toContain("`port`");
		expect(unknownIssues.join("\n")).toContain("`extra`");
	});
});

describe("webapi keys (state/webapi/keys.json)", () => {
	const tempDir = useTempDirs();

	it("stores keys in state/webapi/keys.json (0600) without mutating config.jsonc comments, authenticates, and removes cleanly", async () => {
		const home = tempDir();
		const paths = bootstrapPathsIn(home);
		const lines: string[] = [];
		const io = {
			log: (...args: unknown[]) => void lines.push(args.join(" ")),
			error: (...args: unknown[]) => void lines.push(args.join(" ")),
		};

		await runWebApiCommand(["node", "pipiclaw", "webapi", "key", "add", "ci"], paths, io);
		const printedKeys = lines.map((line) => line.trim()).filter((line) => line.startsWith("pk_"));
		expect(printedKeys).toHaveLength(1);
		const key = printedKeys[0]!;
		expect(lines.join("\n")).toContain("channels.webapi.tcp");

		// `config.jsonc` retains its comments verbatim and has no inline `keys` field.
		const rawConfigText = readFileSync(paths.configPath, "utf-8");
		expect(rawConfigText).toContain("// 渠道接入");
		const parsedConfig = parseJsoncStrict(rawConfigText) as { channels: { webapi: Record<string, unknown> } };
		expect(parsedConfig.channels.webapi.tcp).toBeNull();
		expect(parsedConfig.channels.webapi).not.toHaveProperty("keys");

		const keysPath = webapiKeysPath(home);
		const loaded = loadWebApiKeysFile(keysPath);
		expect(loaded.issues).toEqual([]);
		expect(loaded.keys.map((entry) => entry.name)).toEqual(["ci"]);
		expect(JSON.stringify(loaded.keys)).not.toContain(key);
		expect(authenticate(`Bearer ${key}`, loaded.keys)).toMatchObject({
			name: "ci",
			desks: ["default"],
			local: false,
		});
		expect(authenticate(`Bearer ${generateKey()}`, loaded.keys)).toBeUndefined();
		expect(authenticate(`Basic ${key}`, loaded.keys)).toBeUndefined();
		expect(authenticate(undefined, loaded.keys)).toBeUndefined();
		expect(statSync(keysPath).mode & 0o777).toBe(0o600);

		await runWebApiCommand(["node", "pipiclaw", "webapi", "key", "add", "admin", "--all-desks"], paths, io);
		const allPrinted = lines.map((line) => line.trim()).filter((line) => line.startsWith("pk_"));
		expect(allPrinted).toHaveLength(2);
		const adminKey = allPrinted[1]!;
		const loadedWithAdmin = loadWebApiKeysFile(keysPath);
		expect(loadedWithAdmin.issues).toEqual([]);
		expect(authenticate(`Bearer ${adminKey}`, loadedWithAdmin.keys)).toEqual({
			name: "admin",
			desks: undefined,
			local: false,
		});

		await runWebApiCommand(["node", "pipiclaw", "webapi", "key", "remove", "admin"], paths, io);
		await runWebApiCommand(["node", "pipiclaw", "webapi", "key", "remove", "ci"], paths, io);
		expect(loadWebApiKeysFile(keysPath).keys).toEqual([]);
		// Removing a key also never touched config.jsonc.
		expect(readFileSync(paths.configPath, "utf-8")).toBe(rawConfigText);
	});
});
