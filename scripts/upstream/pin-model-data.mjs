#!/usr/bin/env node
// Pins the model data from one upstream Pi `@earendil-works/pi-ai` release into scripts/test-hermetic/model-data/.
// Usage: node scripts/upstream/pin-model-data.mjs <version>

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const version = process.argv[2];
if (!version) {
	console.error("usage: node scripts/upstream/pin-model-data.mjs <version>");
	process.exit(1);
}

const scriptDir = dirname(fileURLToPath(import.meta.url));
const targetDir = join(scriptDir, "..", "test-hermetic", "model-data");
const tempDir = mkdtempSync(join(tmpdir(), "lykos-pin-model-data-"));
const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";

try {
	execFileSync(npmCmd, ["pack", `@earendil-works/pi-ai@${version}`, "--pack-destination", tempDir], {
		stdio: "inherit",
	});
	const tarball = readdirSync(tempDir).find((name) => name.endsWith(".tgz"));
	if (!tarball) throw new Error("npm pack produced no tarball");
	execFileSync("tar", ["-xzf", join(tempDir, tarball), "-C", tempDir]);

	const sourceDir = join(tempDir, "package", "dist", "providers", "data");
	if (!existsSync(sourceDir)) throw new Error(`no model data at ${sourceDir}`);
	const files = readdirSync(sourceDir).filter((name) => name.endsWith(".json"));

	mkdirSync(targetDir, { recursive: true });
	for (const name of readdirSync(targetDir)) {
		if (name.endsWith(".json")) rmSync(join(targetDir, name));
	}
	for (const name of files) copyFileSync(join(sourceDir, name), join(targetDir, name));
	writeFileSync(join(targetDir, "radius.json"), "{}\n");
	console.log(`[pin-model-data] copied ${files.length} files from @earendil-works/pi-ai@${version}`);
} finally {
	rmSync(tempDir, { recursive: true, force: true });
}
