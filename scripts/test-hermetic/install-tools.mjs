#!/usr/bin/env node
// `npm install`'s postinstall: puts fd and rg, which the engine's find and grep tools run, in
// vendor/test-tools/bin/ inside this checkout. The test setup (setup-env.ts) puts that folder on PATH, so
// the engine tests find the same tools on every machine, even with an empty home folder.
//
// It reuses the engine's own downloader (ensureTool), pointed at this folder instead of ~/.lykos. Nothing
// is fetched outside a git checkout, when fd or rg is already on PATH, when LYKOS_OFFLINE=1, or when LYKOS_TEST_TOOLS_SKIP=1.
// A failure never fails `npm install`: it says how to get the tools.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const TEST_TOOLS_AGENT_DIR = join(root, "vendor", "test-tools");

async function main() {
	if (process.env.LYKOS_TEST_TOOLS_SKIP === "1") return;
	// Only a checkout runs the tests; an installed package has no use for them.
	if (!existsSync(join(root, ".git"))) return;
	// getBinDir() reads this when tools-manager.ts loads, so set it before the import.
	process.env.LYKOS_CODING_AGENT_DIR = TEST_TOOLS_AGENT_DIR;
	const managerPath = join(root, "packages", "coding-agent", "src", "utils", "tools-manager.ts");
	const { ensureTool } = await import(pathToFileURL(managerPath).href);
	for (const tool of ["fd", "rg"]) {
		const path = await ensureTool(tool, (status) => {
			if (status.message) process.stderr.write(`[test-tools] ${status.message}\n`);
		});
		process.stderr.write(
			path
				? `[test-tools] ${tool}: ${path}\n`
				: `[test-tools] ${tool} is missing: install it on PATH, or rerun \`node scripts/test-hermetic/install-tools.mjs\`\n`,
		);
	}
}

main().catch((error) => {
	process.stderr.write(`[test-tools] skipped: ${error instanceof Error ? error.message : String(error)}\n`);
});
