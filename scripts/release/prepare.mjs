#!/usr/bin/env node
// Readies the checkout for `npm publish` at one version (the release workflow, `.github/workflows/release.yml`).
// It rewrites package.json files in the working tree only, never committed: `lykos` and the 8 `@lykos/*` engine
// packages all get <version>, and every `@lykos/*` dependency between them names that exact version. The engine's
// own package.json files stay at Pi's version in the repository, so the upstream patch series is untouched.
//
// The root package is private in the repository, so a stray `npm publish` from a checkout fails. Here it loses
// `private`, gains a `files` list, and its postinstall keeps only the lykos-tui download: the test tools are for
// this repository's tests. Each engine package gets Pi's licence as its LICENSE.
//
// Usage: node scripts/release/prepare.mjs <version>
import { copyFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const version = process.argv[2];
if (!version || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) {
	process.stderr.write("usage: node scripts/release/prepare.mjs <version>  (e.g. 0.1.0)\n");
	process.exit(2);
}

const manifests = [join(root, "package.json")];
for (const dir of readdirSync(join(root, "packages"))) {
	const p = join(root, "packages", dir, "package.json");
	if (!existsSync(p)) continue;
	manifests.push(p);
	// Pi's MIT licence travels with each engine package.
	copyFileSync(join(root, "LICENSE-PI"), join(root, "packages", dir, "LICENSE"));
}

for (const path of manifests) {
	const pkg = JSON.parse(readFileSync(path, "utf8"));
	pkg.version = version;
	for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
		for (const name of Object.keys(pkg[field] ?? {})) if (name.startsWith("@lykos/")) pkg[field][name] = version;
	}
	if (path === manifests[0]) {
		delete pkg.private;
		pkg.files = ["dist", "!dist/**/*.test.js", "!dist/**/*.test.js.map", "scripts/tui/install.mjs", "Cargo.toml", "LICENSE-PI"];
		pkg.scripts.postinstall = "node scripts/tui/install.mjs";
		pkg.repository = { type: "git", url: "git+https://github.com/rakun68/Lykos.git" };
	}
	writeFileSync(path, `${JSON.stringify(pkg, null, "\t")}\n`);
	process.stdout.write(`${pkg.name}@${version}\n`);
}
