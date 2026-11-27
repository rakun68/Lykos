import { readFileSync } from "node:fs";
import { stripBom } from "../utils/text.ts";

export interface LykosManifest {
	extensions?: string[];
	skills?: string[];
	prompts?: string[];
	themes?: string[];
	changelogPath?: string;
}

const RESOURCE_FIELDS = ["extensions", "skills", "prompts", "themes"] as const;
const extraManifestKeys: string[] = [];

/** Register additional package.json manifest keys to check alongside `"lykos"`. */
export function registerExtraManifestKeys(keys: readonly string[]): void {
	for (const key of keys) {
		if (key && key !== "lykos" && !extraManifestKeys.includes(key)) {
			extraManifestKeys.push(key);
		}
	}
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readLykosManifest(packageJsonPath: string): LykosManifest | null {
	try {
		const pkg: unknown = JSON.parse(stripBom(readFileSync(packageJsonPath, "utf-8")));
		if (!isObject(pkg)) {
			return null;
		}
		let section: Record<string, unknown> | undefined;
		if (isObject(pkg.lykos)) {
			section = pkg.lykos;
		} else {
			for (const key of extraManifestKeys) {
				if (isObject(pkg[key])) {
					section = pkg[key];
					break;
				}
			}
		}
		if (!section) {
			return null;
		}

		const manifest: LykosManifest = {};
		for (const field of RESOURCE_FIELDS) {
			const entries = section[field];
			if (Array.isArray(entries) && entries.every((entry) => typeof entry === "string")) {
				manifest[field] = entries;
			}
		}

		const changelogPath = section.changelogPath;
		if (typeof changelogPath === "string") {
			manifest.changelogPath = changelogPath;
		}

		return manifest;
	} catch {
		return null;
	}
}
