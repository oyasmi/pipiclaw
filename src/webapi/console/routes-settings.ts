import type { FastifyInstance } from "fastify";
import { unavailable } from "../errors.js";
import { assertSettingsAccess, type ConsoleRouteDeps, requireConsolePort } from "./routes-context.js";

export function registerSettingsRoutes(app: FastifyInstance, deps: ConsoleRouteDeps) {
	app.register(
		(routes, _options, done) => {
			const port = () => {
				const settings = requireConsolePort(deps).settings;
				if (!settings) throw unavailable("Settings are unavailable.");
				return settings;
			};
			routes.addHook("onRequest", async (request, reply) => {
				assertSettingsAccess(request.principal);
				reply.header("cache-control", "no-store");
			});
			routes.get("/settings", async () => port().read());
			routes.patch("/settings", async (r) => port().update(r.body));
			routes.get("/settings/doctor", async () => {
				const settings = port();
				if (!settings.doctor) throw unavailable("Doctor check is unavailable.");
				return settings.doctor();
			});
			routes.post("/settings/reload-all", async () => {
				const settings = port();
				if (!settings.reloadAll) throw unavailable("Global reload is unavailable.");
				return settings.reloadAll();
			});
			routes.get("/providers", async () => port().providers());
			routes.post("/dingtalk/verify", async (r) => port().verify(r.body));
			type Entity = { Params: { id: string } };
			routes.post<Entity>("/mcp/:id/check", async (r) => port().check(r.params.id));
			for (const [path, key] of [
				["/providers/:id", "writeProvider"],
				["/providers/:id/credentials", "credentials"],
				["/mcp/:id", "writeMcp"],
			] as const) {
				routes.put<Entity>(path, async (r) => port()[key](r.params.id, r.body, false));
				routes.delete<Entity>(path, async (r) =>
					port()[key](r.params.id, { revision: r.headers["if-match"]?.replace(/^"|"$/g, "") }, true),
				);
			}
			done();
		},
		{ prefix: "/v1/console" },
	);
}
