import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PINNED_MODEL_DATA_DIR = fileURLToPath(new URL("./model-data", import.meta.url));
const MODEL_DATA_SPECIFIER = /^\.\/data\/([a-z0-9-]+|\.manifest)\.json$/;
const PROVIDER_MODULE = /\/packages\/ai\/src\/providers\/[^/]+\.ts$/;

/**
 * Path of the pinned model-data fixture for an import, or null when it is not one.
 * @param {string} specifier
 * @param {string | undefined} importer
 * @returns {string | null}
 */
export function pinnedModelDataPath(specifier, importer) {
	const match = MODEL_DATA_SPECIFIER.exec(specifier);
	if (!match || !importer) return null;
	const normalizedImporter = importer.replaceAll("\\", "/").split("?")[0];
	if (!PROVIDER_MODULE.test(normalizedImporter)) return null;
	return join(PINNED_MODEL_DATA_DIR, `${match[1]}.json`);
}
