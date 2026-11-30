#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkModelDataHealth, readModelDataStructure, validateModelDataDirectory } from "./model-data.ts";

function readDefaultModelPerProvider(packageRoot: string): Record<string, string> {
	const path = join(packageRoot, "..", "coding-agent", "src", "core", "model-resolver.ts");
	const source = readFileSync(path, "utf8");
	const declaration = "export const defaultModelPerProvider";
	const start = source.indexOf(declaration);
	const open = start >= 0 ? source.indexOf("{", start) : -1;
	if (start < 0 || open < 0) throw new Error(`Cannot find defaultModelPerProvider in ${path}`);

	const closing = /\n\s*\}\s*;/g;
	closing.lastIndex = open;
	const end = closing.exec(source)?.index ?? source.indexOf("};", open);
	if (end < 0) throw new Error(`Cannot find the end of defaultModelPerProvider in ${path}`);

	const defaults: Record<string, string> = {};
	const entry =
		/^\s*(?:"([^"]+)"|([A-Za-z0-9_-]+))\s*:\s*"([^"]+)"\s*,?\s*(?:(?:\/\/.*)|(?:\/\*.*\*\/))?\s*$/;
	for (const line of source.slice(open + 1, end).split("\n")) {
		const match = line.match(entry);
		if (match) defaults[match[1] ?? match[2]] = match[3];
	}
	if (Object.keys(defaults).length === 0) throw new Error(`Cannot parse any default models from ${path}`);
	return defaults;
}

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = join(packageRoot, "src", "providers", "data");
const strictHealth = process.argv.includes("--strict-health");
const defaultModels = readDefaultModelPerProvider(packageRoot);

try {
	const structure = readModelDataStructure(packageRoot);
	const problems = checkModelDataHealth(structure, dataDir, defaultModels);
	if (problems.length > 0) {
		if (strictHealth) {
			console.error(
				`Model catalog health check failed:\n${problems.map((problem) => `  - ${problem}`).join("\n")}`,
			);
			process.exitCode = 1;
		} else {
			for (const problem of problems) console.warn(`Warning: ${problem}`);
		}
	}
	validateModelDataDirectory(structure, dataDir);
	if (process.exitCode !== 1) console.log("Generated model data is valid.");
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	console.error("\nModel data is missing or stale. Run `npm run hydrate:model-data` from the repository root.");
	process.exitCode = 1;
}
