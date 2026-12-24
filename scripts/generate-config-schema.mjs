#!/usr/bin/env node
/**
 * Generate (or `--check`) `schemas/config.schema.json` from the TypeBox SSOT in
 * `src/config/schema.ts`. Keeps IDE autocomplete/hover docs and runtime schemas strictly in sync.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildConfigJsonSchema } from "../src/config/schema.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCHEMA_PATH = resolve(ROOT, "schemas", "config.schema.json");
const checkOnly = process.argv.includes("--check");

const expected = `${JSON.stringify(buildConfigJsonSchema(), null, 2)}\n`;

if (checkOnly) {
	const actual = existsSync(SCHEMA_PATH) ? readFileSync(SCHEMA_PATH, "utf-8") : null;
	if (actual !== expected) {
		console.error("schemas/config.schema.json is out of date with src/config/schema.ts.");
		console.error("Run `npm run schema:generate` to regenerate it.");
		process.exit(1);
	}
	process.exit(0);
}

mkdirSync(dirname(SCHEMA_PATH), { recursive: true });
writeFileSync(SCHEMA_PATH, expected, "utf-8");
console.log(`Generated ${SCHEMA_PATH}`);
