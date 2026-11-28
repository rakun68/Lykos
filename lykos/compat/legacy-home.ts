import { lstatSync, readdirSync, readFileSync, type Stats } from "node:fs";
import { chmod, cp, link, lstat, mkdtemp, readFile, readlink, realpath, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { lock } from "proper-lockfile";
import type { Credential } from "@lykos/ai";
import type { Settings } from "@lykos/coding-agent";
import { defaultCredentialDbPath, openCredentialDb } from "../credentials/db.js";
import { importLegacyCredential } from "../credentials/pool.js";
import { keySourceEnvName } from "../credentials/resolve-key.js";
import { isWithinRoot } from "../gate/within-root.js";
import { LEGACY_HOST_DIRECTORY, UPSTREAM_PI_DIR } from "../compat/pi-extensions.js";

const LEGACY_AUTH_FILE = "auth.json";
const LEGACY_SETTINGS_FILE = "settings.json";
const ARCHIVE = "legacy-host-backup";
const RECEIPT = "legacy-host-migration.json";
const NPM_MODULES = "npm/node_modules";
const NPM_SHIMS = `${NPM_MODULES}/.bin`;

interface MigrationReceipt {
  copied: string[];
  kept: string[];
}

interface MigrationCheck {
  status: "ok" | "warn";
  label: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readObject(path: string): Record<string, unknown> {
  const contents = readFileSync(path, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents.replace(/^\uFEFF/, ""));
  } catch {
    // The parser's message can include part of a credential or key source.
    throw new Error(`invalid JSON in ${path}`);
  }
  if (!record(parsed)) throw new Error(`expected a JSON object in ${path}`);
  return parsed;
}

function readReceipt(path: string): MigrationReceipt {
  const { copied, kept } = readObject(path);
  const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");
  if (!strings(copied) || !strings(kept)) throw new Error(`invalid legacy migration record in ${path}`);
  return { copied, kept };
}

function importableCredential(value: unknown): value is Credential {
  if (!record(value)) return false;
  if (value.type === "oauth") {
    return typeof value.access === "string" && typeof value.refresh === "string" &&
      typeof value.expires === "number" && Number.isFinite(value.expires);
  }
  if (value.type !== "api_key" || typeof value.key !== "string" || value.key.length === 0) return false;
  if (value.env !== undefined && (!record(value.env) || Object.values(value.env).some((item) => typeof item !== "string"))) return false;
  if (value.key.startsWith("!")) return true;
  // Preserve unsupported interpolated sources in the backup instead of treating them as literal API keys.
  if (keySourceEnvName(value.key) !== undefined) return true;
  return !/\$(?:\$|!|[A-Za-z_]|\{[A-Za-z_]\w*\})/.test(value.key);
}

function migrateCredentials(auth: Record<string, unknown>, dbPath: string, receipt: MigrationReceipt): void {
  const entries = Object.entries(auth);
  const credentials = entries.filter((entry): entry is [string, Credential] => importableCredential(entry[1]));
  let retained = entries.length - credentials.length;
  if (credentials.length > 0) {
    const db = openCredentialDb(dbPath, { create: false }) ?? openCredentialDb(dbPath, { create: true })!;
    try {
      db.transaction(() => {
        for (const [provider, credential] of credentials) {
          if (importLegacyCredential(db, provider, credential) === "retained") retained++;
        }
      }).immediate();
    } finally {
      db.close();
    }
    if (retained < entries.length) receipt.copied.push(`${LEGACY_AUTH_FILE} → credential pool`);
  }
  if (retained > 0) receipt.kept.push(`${retained} legacy credential(s) conflicted or require manual conversion`);
}

function fillMissing(target: Record<string, unknown>, legacy: Record<string, unknown>): Record<string, unknown> {
  const next = { ...target };
  for (const [key, value] of Object.entries(legacy)) {
    const current = Object.hasOwn(target, key) ? target[key] : undefined;
    if (current === undefined) Object.defineProperty(next, key, { value, enumerable: true, configurable: true, writable: true });
    else if (record(current) && record(value)) next[key] = fillMissing(current, value);
  }
  return next;
}

async function migrateSettings(raw: Record<string, unknown>, home: string, receipt: MigrationReceipt): Promise<void> {
  const { applyEngineSettingsToConfigYaml, ConfigYamlSettingsStorage, configYamlToEngineSettings } = await import("../config/engine-settings.js");
  // The retired host's generated settings never enabled package installation. Carry over installed packages,
  // but leave its obsolete declarations in the backup so migration cannot trigger an implicit install.
  const { packages: _legacyPackages, ...settings } = raw;
  const supported = configYamlToEngineSettings(applyEngineSettingsToConfigYaml({}, {}, settings as Settings));
  try {
    new ConfigYamlSettingsStorage({ cwd: home, globalDir: home }).withLock("global", (current) => {
      const previous = (current === undefined ? {} : JSON.parse(current)) as Record<string, unknown>;
      const next = fillMissing(previous, supported as Record<string, unknown>);
      // The model and its provider share a single YAML field.
      if (previous.defaultModel !== undefined && previous.defaultProvider === undefined) delete next.defaultProvider;
      const changed = !isDeepStrictEqual(next, previous);
      if (changed) receipt.copied.push(`${LEGACY_SETTINGS_FILE} → config.yaml`);
      const retained = Object.entries(raw).some(([key, value]) => key === "packages" || !isDeepStrictEqual(value, next[key]));
      if (retained) receipt.kept.push(`${LEGACY_SETTINGS_FILE} entries with no mapping or an existing YAML value`);
      return changed ? JSON.stringify(next) : undefined;
    });
  } catch (error) {
    // YAML diagnostics can include the original line, which could hold a key.
    throw new Error(`could not merge legacy settings into ${join(home, "config.yaml")}`, { cause: error });
  }
}

/** Merge only collection directories. Never splice two versions of an installed package together. */
function mergeDirectory(path: string): boolean {
  return path === "bin" || path === "npm" || path === "npm/node_modules" ||
    /^npm\/node_modules\/(?:@[^/]+|\.bin)$/.test(path);
}

function conflictsWithActiveTarget(home: string, path: string, receipt: MigrationReceipt): boolean {
  let prefix = "";
  for (const part of path.split("/")) {
    prefix = posix.join(prefix, part);
    const target = lstatSync(join(home, prefix), { throwIfNoEntry: false });
    if (!target || receipt.copied.includes(prefix)) return false;
    if (!target.isDirectory() || !mergeDirectory(prefix)) return true;
  }
  return false;
}

function shimName(name: string): string {
  return process.platform === "win32" ? name.toLowerCase() : name;
}

/** npm's regular-file wrappers have no link metadata. Identify their commands from package manifests. */
function conflictingNpmShims(source: string, home: string, receipt: MigrationReceipt): Set<string> {
  const shims = new Set<string>();
  function scan(scope: string): void {
    for (const entry of readdirSync(join(source, NPM_MODULES, scope), { withFileTypes: true })) {
      if (entry.name.startsWith(".") || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;
      const path = posix.join(NPM_MODULES, scope, entry.name);
      if (scope === "" && entry.name.startsWith("@") && entry.isDirectory()) {
        scan(entry.name);
        continue;
      }
      if (!conflictsWithActiveTarget(home, path, receipt)) continue;
      const manifestPath = join(source, path, "package.json");
      let manifest: Record<string, unknown>;
      try {
        if (!lstatSync(manifestPath, { throwIfNoEntry: false })?.isFile()) continue;
        manifest = readObject(manifestPath);
      } catch {
        receipt.kept.push(`${path}/package.json (could not identify its npm commands)`);
        continue;
      }
      const { bin, name } = manifest;
      const commands = typeof bin === "string" && bin !== "" && typeof name === "string"
        ? [name]
        : record(bin) ? Object.keys(bin).filter((command) => typeof bin[command] === "string" && bin[command] !== "") : [];
      for (const command of commands) {
        const base = posix.basename(command.replace(/[\\:]/g, "/"));
        if (base === "" || base === "." || base === "..") continue;
        for (const suffix of ["", ".cmd", ".ps1"]) shims.add(shimName(`${base}${suffix}`));
      }
    }
  }
  scan("");
  return shims;
}

/** Stage links separately because cp cannot recreate Windows npm directory junctions. */
async function stageEntry(from: string, staged: string, to: string, source: string, receipt: MigrationReceipt, skippedShims: ReadonlySet<string> | undefined): Promise<boolean> {
  const links: Array<{ path: string; stage: string }> = [];
  await cp(from, staged, {
    recursive: true,
    force: false,
    errorOnExist: true,
    async filter(path, stage) {
      const entry = await lstat(path);
      if (entry.isFile() && skippedShims?.has(shimName(basename(path))) && dirname(path) === join(source, NPM_SHIMS)) {
        receipt.kept.push(relative(source, path).split(sep).join("/"));
        return false;
      }
      if (!entry.isSymbolicLink()) return true;
      links.push({ path, stage });
      return false;
    },
  });
  if (links.length === 0) return true;
  const sourceRoot = await realpath(source);
  const home = dirname(source);
  for (const { path, stage } of links) {
    const original = await readlink(path);
    const absolute = resolve(dirname(path), original);
    let target: string;
    try {
      target = await realpath(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ELOOP") throw error;
      receipt.kept.push(relative(source, path));
      continue;
    }
    // Resolve the whole chain while the source still exists. Links internal to
    // a migrated package must follow its active copy or remain in the backup.
    let relocated = isWithinRoot(source, absolute) || isWithinRoot(sourceRoot, absolute) ? target : absolute;
    if (isWithinRoot(sourceRoot, target)) {
      const relativeTarget = relative(sourceRoot, target).split(sep).join("/");
      if (/^(?:bin|npm)(?:\/|$)/.test(relativeTarget)) {
        if (conflictsWithActiveTarget(home, relativeTarget, receipt)) {
          receipt.kept.push(relative(source, path));
          continue;
        }
        relocated = join(home, relativeTarget);
      } else {
        relocated = join(home, ARCHIVE, relativeTarget);
      }
    }
    const kind = process.platform === "win32" ? (await stat(target)).isDirectory() ? "junction" : "file" : undefined;
    const final = join(to, relative(staged, stage));
    const linkTarget = kind === "junction" || isAbsolute(original) ? relocated : relative(dirname(final), relocated);
    await symlink(linkTarget || ".", stage, kind);
  }
  return lstatSync(staged, { throwIfNoEntry: false }) !== undefined;
}

async function copyIntoHome(source: string, home: string, path: string, scratch: string, receipt: MigrationReceipt, skippedShims?: ReadonlySet<string>): Promise<void> {
  const from = join(source, path);
  const to = join(home, path);
  const entry = lstatSync(from, { throwIfNoEntry: false });
  if (!entry) return;
  if (entry.isFile() && posix.dirname(path) === NPM_SHIMS && skippedShims?.has(shimName(posix.basename(path)))) {
    receipt.kept.push(path);
    return;
  }
  const existing = lstatSync(to, { throwIfNoEntry: false });
  if (path === NPM_SHIMS && entry.isDirectory() && (!existing || existing.isDirectory())) {
    skippedShims = conflictingNpmShims(source, home, receipt);
  }
  if (entry.isDirectory() && existing?.isDirectory() && mergeDirectory(path)) {
    for (const name of readdirSync(from).sort()) await copyIntoHome(source, home, posix.join(path, name), scratch, receipt, skippedShims);
    return;
  }
  if (existing) {
    if (entry.isFile() && existing.isFile() && entry.size === existing.size && (await readFile(from)).equals(await readFile(to))) receipt.copied.push(path);
    else receipt.kept.push(path);
    return;
  }
  const staged = join(scratch, "entry");
  if (!(await stageEntry(from, staged, to, source, receipt, skippedShims))) return;
  if (path === LEGACY_AUTH_FILE) await chmod(staged, 0o600);
  // All destinations are under the home and every Lykos writer starts after this migration lock.
  try {
    if (entry.isFile()) {
      await link(staged, to);
      await unlink(staged);
    } else {
      if (lstatSync(to, { throwIfNoEntry: false })) {
        await rm(staged, { force: true, recursive: true });
        receipt.kept.push(path);
        return;
      }
      await rename(staged, to);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EEXIST" && !(code === "ENOTEMPTY" && lstatSync(to, { throwIfNoEntry: false }))) throw error;
    await rm(staged, { force: true, recursive: true });
    receipt.kept.push(path);
    return;
  }
  receipt.copied.push(path);
}

/** Move runtime inputs into the current home; the original tree stays byte-for-byte in the backup. */
export async function migrateLegacyHome(home: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const source = join(home, LEGACY_HOST_DIRECTORY);
  if (!lstatSync(source, { throwIfNoEntry: false })) return;
  const release = await lock(source, { realpath: false, retries: { retries: 30, minTimeout: 100, maxTimeout: 1000 } });
  try {
    const legacy = lstatSync(source, { throwIfNoEntry: false });
    if (!legacy) return;
    if (!legacy.isDirectory()) throw new Error(`expected a directory at ${source}`);
    const archive = join(home, ARCHIVE);
    if (lstatSync(archive, { throwIfNoEntry: false })) throw new Error(`a previous migration backup already exists at ${archive}`);
    const receiptPath = join(home, RECEIPT);
    const pendingReceipt = lstatSync(receiptPath, { throwIfNoEntry: false });
    if (pendingReceipt && !pendingReceipt.isFile()) throw new Error(`expected a regular file at ${receiptPath}`);
    const receipt = pendingReceipt ? readReceipt(receiptPath) : { copied: [], kept: [] };

    const auth = join(source, LEGACY_AUTH_FILE);
    const settings = join(source, LEGACY_SETTINGS_FILE);
    const authExists = lstatSync(auth, { throwIfNoEntry: false });
    const settingsExists = lstatSync(settings, { throwIfNoEntry: false });
    if (authExists && !authExists.isFile()) throw new Error(`expected a regular file at ${auth}`);
    if (settingsExists && !settingsExists.isFile()) throw new Error(`expected a regular file at ${settings}`);
    const legacyAuth = authExists ? readObject(auth) : undefined;
    const legacySettings = settingsExists ? readObject(settings) : undefined;

    const scratch = await mkdtemp(join(home, ".legacy-home-"));
    try {
      if (legacySettings) await migrateSettings(legacySettings, home, receipt);
      if (legacyAuth) migrateCredentials(legacyAuth, defaultCredentialDbPath(env), receipt);
      for (const path of [LEGACY_AUTH_FILE, "models-store.json", "bin", "npm"]) await copyIntoHome(source, home, path, scratch, receipt);
      const stagingReceipt = join(scratch, RECEIPT);
      await writeFile(stagingReceipt, JSON.stringify({ copied: [...new Set(receipt.copied)], kept: [...new Set(receipt.kept)] }), { flag: "wx", mode: 0o600 });
      await rename(stagingReceipt, receiptPath);
      await rename(source, archive);
    } finally {
      await rm(scratch, { force: true, recursive: true });
    }
  } finally {
    await release();
  }
}

function display(path: string): string {
  return /[\x00-\x1F\x7F-\x9F]/.test(path) ? JSON.stringify(path).replace(/[\x7F-\x9F]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`) : path;
}

function projectEquivalent(path: string): string {
  if (path === LEGACY_SETTINGS_FILE || path === "models.json") return ".lykos/config.yaml";
  if (path === "keybindings.json") return ".lykos/config.yaml (tui.keybinds)";
  if (path === "SYSTEM.md" || path === "APPEND_SYSTEM.md" || /^(?:skills|prompts|themes)\//.test(path)) return `.lykos/${path}`;
  if (path.startsWith("extensions/")) return ".lykos/config.yaml (extensions declarations)";
  return "no project equivalent";
}

function projectLegacyChecks(cwd: string, directory: string, prefix = ""): MigrationCheck[] {
  const checks: MigrationCheck[] = [];
  try {
    for (const entry of readdirSync(join(cwd, directory, prefix), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const relative = posix.join(prefix, entry.name);
      if (entry.isDirectory() && lstatSync(join(cwd, directory, relative)).isDirectory()) checks.push(...projectLegacyChecks(cwd, directory, relative));
      else checks.push({ status: "warn", label: `legacy project file ${display(`${directory}/${relative}`)} → ${display(projectEquivalent(relative))}` });
    }
  } catch {
    checks.push({ status: "warn", label: `could not list legacy project directory ${display(`${directory}/${prefix}`)}` });
  }
  return checks;
}

/** Only directory entries are read in a legacy project. Its files remain untouched. */
export function checkLegacyHome(home: string, cwd: string): MigrationCheck[] {
  const checks: MigrationCheck[] = [];
  const present = (path: string): Stats | undefined => {
    try {
      return lstatSync(path, { throwIfNoEntry: false });
    } catch {
      checks.push({ status: "warn", label: `could not inspect legacy path ${display(path)}` });
      return undefined;
    }
  };
  const source = join(home, LEGACY_HOST_DIRECTORY);
  const archive = join(home, ARCHIVE);
  if (present(source)) checks.push({ status: "warn", label: `legacy host ${display(source)} — migration pending` });
  if (present(archive)?.isDirectory()) {
    checks.push({ status: "ok", label: `legacy host preserved at ${display(archive)}` });
    try {
      const receiptPath = join(home, RECEIPT);
      if (!lstatSync(receiptPath, { throwIfNoEntry: false })?.isFile()) throw new Error("legacy migration record missing");
      const receipt = readReceipt(receiptPath);
      for (const path of receipt.copied) checks.push({ status: "ok", label: `legacy home migrated ${display(path)}` });
      for (const path of receipt.kept) checks.push({ status: "warn", label: `legacy home retained in backup ${display(path)}` });
    } catch {
      checks.push({ status: "warn", label: "could not read legacy home migration record" });
    }
  }
  const project = present(join(cwd, UPSTREAM_PI_DIR));
  if (project) {
    checks.push({ status: "warn", label: `legacy project directory ${UPSTREAM_PI_DIR}/ — Lykos uses .lykos/` });
    if (project.isDirectory()) checks.push(...projectLegacyChecks(cwd, UPSTREAM_PI_DIR));
  }
  return checks;
}
