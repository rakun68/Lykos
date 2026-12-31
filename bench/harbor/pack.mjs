#!/usr/bin/env node
// Packs this checkout as one archive a benchmark container installs with `npm ci` (docs/reference/benchmark.md).
//
// The archive holds the built files, the manifests and package-lock.json, so every trial installs the same versions of
// everything. The checkout is not changed: the manifest is edited in a staging folder. The version gets the commit as a
// suffix, and `.dirty` when the tree has uncommitted changes, so a result says what it ran.
//
// Usage: node bench/harbor/pack.mjs [--out <file.tar.gz>] [--no-build]
//   --no-build packs the `dist` folders as they are. Default out: bench/harbor/out/lykos-bench.tar.gz (git-ignored).
import { execFileSync, execSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const args = process.argv.slice(2);
const outAt = args.indexOf("--out");
const out = resolve(outAt === -1 ? join(root, "bench", "harbor", "out", "lykos-bench.tar.gz") : (args[outAt + 1] ?? ""));
if (!out.endsWith(".tar.gz")) {
  process.stderr.write("usage: node bench/harbor/pack.mjs [--out <file.tar.gz>] [--no-build]\n");
  process.exit(2);
}

const git = (...a) => execFileSync("git", a, { cwd: root, encoding: "utf8" }).trim();
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);

if (!args.includes("--no-build")) execSync("npm run build", { cwd: root, stdio: "inherit" });
if (!existsSync(join(root, "dist", "cli.js"))) {
  process.stderr.write("pack: dist/cli.js is missing. Run without --no-build.\n");
  process.exit(1);
}

const stage = mkdtempSync(join(tmpdir(), "lykos-bench-pack-"));
try {
  const manifest = readJson(join(root, "package.json"));
  const version = `${manifest.version}-g${git("rev-parse", "--short=10", "HEAD")}${git("status", "--porcelain") === "" ? "" : ".dirty"}`;
  manifest.version = version;
  // The repository's postinstall fetches the terminal client and the test tools. A headless run uses neither.
  delete manifest.scripts;
  writeJson(join(stage, "package.json"), manifest);

  const lock = readJson(join(root, "package-lock.json"));
  lock.version = version;
  lock.packages[""].version = version;
  delete lock.packages[""].hasInstallScript;
  writeJson(join(stage, "package-lock.json"), lock);

  for (const file of ["LICENSE", "LICENSE-PI"]) if (existsSync(join(root, file))) cpSync(join(root, file), join(stage, file));
  const skip = /\.(?:test\.js|map|d\.ts)$/;
  const copy = (rel) => cpSync(join(root, rel), join(stage, rel), { recursive: true, filter: (from) => !skip.test(from) });
  copy("dist");
  for (const name of readdirSync(join(root, "packages"))) {
    const manifestPath = join(root, "packages", name, "package.json");
    if (!existsSync(manifestPath)) continue;
    const pkg = readJson(manifestPath);
    // Built already: an install must not run the engine's build scripts.
    delete pkg.scripts;
    mkdirSync(join(stage, "packages", name), { recursive: true });
    writeJson(join(stage, "packages", name, "package.json"), pkg);
    for (const dir of ["dist", "native", "schemas"]) if (existsSync(join(root, "packages", name, dir))) copy(join("packages", name, dir));
  }

  mkdirSync(dirname(out), { recursive: true });
  // Relative names from the staging folder: GNU tar reads `C:` as a host.
  execFileSync("tar", ["-czf", basename(out), ...readdirSync(stage)], { cwd: stage, stdio: "inherit" });
  cpSync(join(stage, basename(out)), out);
  process.stdout.write(`${JSON.stringify({ version, file: out, bytes: statSync(out).size })}\n`);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
