import { describe, expect, it } from "vitest";
import type {
	AppContext,
	BootstrapOptions,
	BootstrapPaths,
	BootstrapResult,
	ChannelContext,
	ChannelEvent,
	Ingress,
	PipiclawSettings,
	Transport,
} from "../src/index.js";

describe("public API surface (src/index.ts)", () => {
	it("exposes only the transport-neutral runtime embedding exports", async () => {
		const api = await import("../src/index.js");
		expect(Object.keys(api).sort()).toEqual([
			"APP_HOME_DIR",
			"APP_NAME",
			"AUTH_CONFIG_PATH",
			"CONFIG_PATH",
			"MODELS_CONFIG_PATH",
			"WORKSPACE_DIR",
			"bootstrap",
			"isBootstrapExitError",
		]);
		expect(typeof api.bootstrap).toBe("function");
		expect(typeof api.isBootstrapExitError).toBe("function");
		expect("DingTalkBot" in api).toBe(false);
	});

	it("keeps embedded transport contract types assignable", () => {
		const checkTypes = (_types?: {
			appContext: AppContext;
			bootstrapOptions: BootstrapOptions;
			bootstrapPaths: BootstrapPaths;
			bootstrapResult: BootstrapResult;
			channelContext: ChannelContext;
			channelEvent: ChannelEvent;
			ingress: Ingress;
			settings: PipiclawSettings;
			transport: Transport;
		}): boolean => _types === undefined;
		expect(checkTypes()).toBe(true);
	});
});
