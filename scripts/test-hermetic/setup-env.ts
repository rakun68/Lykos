import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll } from "vitest";

const SECRET_ENV = /_API_KEY$|_TOKEN$|_BASE_URL$|^AWS_|^CLOUDFLARE_|^GOOGLE_APPLICATION_CREDENTIALS$|^LYKOS_RADIUS_GATEWAY$/;
const HOME_ENV = "LYKOS_TEST_HERMETIC_HOME";
const MODEL_DATA_IMPORT = `--import=${new URL("./model-data-hook.mjs", import.meta.url).href}`;

const nodeOptions = process.env.NODE_OPTIONS ?? "";
if (!nodeOptions.includes(MODEL_DATA_IMPORT)) {
	process.env.NODE_OPTIONS = nodeOptions ? `${nodeOptions} ${MODEL_DATA_IMPORT}` : MODEL_DATA_IMPORT;
}

// fd and rg from `npm install` (scripts/test-hermetic/install-tools.mjs), inside this checkout, so the
// find and grep tests do not depend on the real home folder.
const toolsDir = fileURLToPath(new URL("../../vendor/test-tools/bin", import.meta.url));
if (existsSync(toolsDir)) {
	const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
	const pathValue = process.env[pathKey] ?? "";
	if (!pathValue.split(delimiter).includes(toolsDir)) {
		process.env[pathKey] = pathValue ? `${toolsDir}${delimiter}${pathValue}` : toolsDir;
	}
}

for (const name of Object.keys(process.env)) {
	if (SECRET_ENV.test(name)) delete process.env[name];
}

const configuredHome = process.env[HOME_ENV];
const home = configuredHome ?? mkdtempSync(join(tmpdir(), "lykos-test-home-"));
process.env[HOME_ENV] = home;
process.env.HOME = home;
process.env.USERPROFILE = home;

if (!configuredHome) {
	const removeHome = () => {
		try {
			rmSync(home, { recursive: true, force: true });
		} catch {}
		delete process.env[HOME_ENV];
	};
	afterAll(removeHome);
	process.once("exit", removeHome);
}
