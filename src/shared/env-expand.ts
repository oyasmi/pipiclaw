const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_VAR_NAME_PREFIX_RE = /^[A-Za-z_][A-Za-z0-9_]*/;

export type EnvExpandResult =
	| { ok: true; value: string; referencedEnvVars: string[] }
	| { ok: false; missingEnvVars: string[] };

/**
 * Expand `"$ENV_VAR"` and `"${ENV_VAR}"` references in a config string using the same syntax as
 * `auth.json` and `models.json` (`$$` escapes a literal `$`; `$!` escapes a literal `!`; bare
 * strings without `$` pass through unchanged). Missing or blank env vars fail explicitly so
 * callers never send an unresolved `"$VAR"` literal as a credential.
 */
export function expandEnvTemplate(raw: string, env: NodeJS.ProcessEnv = process.env): EnvExpandResult {
	const referencedEnvVars: string[] = [];
	const missingEnvVars: string[] = [];
	let resolved = "";
	let index = 0;

	const recordRef = (name: string): void => {
		if (!referencedEnvVars.includes(name)) referencedEnvVars.push(name);
		const value = env[name]?.trim();
		if (!value) {
			if (!missingEnvVars.includes(name)) missingEnvVars.push(name);
			return;
		}
		resolved += value;
	};

	while (index < raw.length) {
		const dollarIndex = raw.indexOf("$", index);
		if (dollarIndex < 0) {
			resolved += raw.slice(index);
			break;
		}
		resolved += raw.slice(index, dollarIndex);
		const nextChar = raw[dollarIndex + 1];
		if (nextChar === "$" || nextChar === "!") {
			resolved += nextChar;
			index = dollarIndex + 2;
			continue;
		}
		if (nextChar === "{") {
			const endIndex = raw.indexOf("}", dollarIndex + 2);
			if (endIndex < 0) {
				resolved += "$";
				index = dollarIndex + 1;
				continue;
			}
			const name = raw.slice(dollarIndex + 2, endIndex);
			if (ENV_VAR_NAME_RE.test(name)) {
				recordRef(name);
			} else {
				resolved += raw.slice(dollarIndex, endIndex + 1);
			}
			index = endIndex + 1;
			continue;
		}
		const match = raw.slice(dollarIndex + 1).match(ENV_VAR_NAME_PREFIX_RE);
		if (match) {
			recordRef(match[0]);
			index = dollarIndex + 1 + match[0].length;
			continue;
		}
		resolved += "$";
		index = dollarIndex + 1;
	}

	if (missingEnvVars.length > 0) {
		return { ok: false, missingEnvVars };
	}
	return { ok: true, value: resolved, referencedEnvVars };
}
