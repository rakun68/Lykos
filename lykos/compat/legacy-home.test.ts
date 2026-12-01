import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startFakeAnthropicServer } from "../credentials/fake-anthropic-server.js";
import { openCredentialDb } from "../credentials/db.js";
import { disableCredential, listCredentials, upsertCredential } from "../credentials/pool.js";

const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
const execute = promisify(execFile);

function fixture(t: TestContext, separateHome = false) {
  const root = mkdtempSync(join(tmpdir(), "lykos-legacy-home-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = join(root, "profile");
  const home = separateHome ? join(root, "custom-home") : join(profile, ".lykos");
  const legacy = join(home, "pi-host");
  const workspace = join(root, "project");
  mkdirSync(workspace);
  mkdirSync(legacy, { recursive: true });
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/_(?:API_KEY|TOKEN)$/i.test(name))),
    HOME: profile,
    USERPROFILE: profile,
    LYKOS_HOME_DIR: home,
    LYKOS_CREDENTIALS_DB: join(home, "credentials.db"),
    LYKOS_OFFLINE: "1",
  };
  return {
    home,
    legacy,
    workspace,
    env,
    run: (...args: string[]) => execute(process.execPath, ["--import", import.meta.resolve("tsx"), cli, ...args], {
      cwd: workspace,
      env: args[0] === "doctor"
        ? { ...Object.fromEntries(Object.entries(env).filter(([name]) => name.toLowerCase() !== "path")), PATH: home }
        : env,
      windowsHide: true,
      timeout: 120_000,
    }),
  };
}

async function doctorOutput(run: ReturnType<typeof fixture>["run"]): Promise<string> {
  const result = await run("doctor").catch((error: unknown) => {
    // Doctor can report independent host/ledger failures in an empty workspace.
    if (error && typeof error === "object" && "stdout" in error && typeof error.stdout === "string") return { stdout: error.stdout };
    throw error;
  });
  return result.stdout;
}

function write(root: string, path: string, text: string): void {
  const destination = join(root, path);
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, text);
}

function files(root: string): Record<string, Buffer> {
  const contents: Record<string, Buffer> = {};
  function visit(dir: string): void {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      const stat = lstatSync(path);
      if (stat.isDirectory()) visit(path);
      else if (stat.isFile()) contents[path.slice(root.length + 1)] = readFileSync(path);
    }
  }
  visit(root);
  return contents;
}

it("the first run uses migrated model settings, credentials and an installed extension package, and preserves the source", { timeout: 150_000 }, async (t) => {
  const { home, legacy, run, env } = fixture(t, true);
  const server = await startFakeAnthropicServer();
  t.after(() => server.close());
  server.script.set("fixture-migrated-key", [
    { kind: "tool", name: "migration_probe", input: {} },
    { kind: "ok", text: "migration completed" },
  ]);
  write(home, "config.yaml", [
    "# User extension declaration",
    "models:",
    "  roles:",
    '    worker: ""',
    "extensions:",
    "  - name: migration-fixture",
    "    version: 1.0.0",
    "containment:",
    "  level: off",
    "",
  ].join("\n"));
  write(legacy, "auth.json", JSON.stringify({ openrouter: { type: "api_key", key: "$FIXTURE_MIGRATED_KEY", env: { FIXTURE_MIGRATED_KEY: "fixture-migrated-key" } } }));
  write(legacy, "settings.json", JSON.stringify({ defaultProvider: "openrouter", defaultModel: "fixture-model" }));
  write(legacy, "models-store.json", JSON.stringify({
    openrouter: {
      models: [{
        id: "fixture-model", name: "Fixture model", api: "anthropic-messages", provider: "openrouter",
        baseUrl: server.baseUrl, reasoning: false, input: ["text"], contextWindow: 100_000, maxTokens: 4096,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }],
    },
  }));
  write(legacy, "bin/fixture-helper", "helper\n");
  write(legacy, "local/migration-fixture/package.json", JSON.stringify({
    name: "migration-fixture", version: "1.0.0", type: "module", pi: { extensions: ["./index.mjs"] },
  }));
  write(legacy, "local/migration-fixture/index.mjs", [
    'import { Type } from "@earendil-works/pi-ai";',
    'export default (api) => api.registerTool({ name: "migration_probe", label: "Migration probe",',
    '  description: "Check the installed package", parameters: Type.Object({}),',
    '  async execute() { return { content: [{ type: "text", text: "migrated-package-ran" }], details: {} }; },',
    '});',
  ].join("\n"));
  const packagePath = join("npm", "node_modules", "migration-fixture");
  const packageAlias = join("local", "package-alias");
  const linkKind = process.platform === "win32" ? "junction" : "dir";
  mkdirSync(dirname(join(legacy, packagePath)), { recursive: true });
  symlinkSync(join(legacy, "local", "migration-fixture"), join(legacy, packageAlias), linkKind);
  symlinkSync(process.platform === "win32" ? join(legacy, packageAlias) : "../../local/package-alias",
    join(legacy, packagePath), linkKind);
  const originalPackageLink = readlinkSync(join(legacy, packagePath));
  const originalAlias = readlinkSync(join(legacy, packageAlias));
  write(legacy, "user-note.txt", "preserve this file too\n");
  const original = files(legacy);

  const { stdout } = await run("run", "Use the migration probe.", "--yes", "--trust-workspace", "--containment", "off", "--in-place");
  assert.equal((JSON.parse(stdout) as { answer: string }).answer, "migration completed");
  assert.deepEqual(server.seen, ["fixture-migrated-key", "fixture-migrated-key"]);
  assert.match(server.bodies[0]!, /"model":"fixture-model"/);
  assert.match(server.bodies[1]!, /migrated-package-ran/);
  assert.equal(existsSync(legacy), false);
  assert.deepEqual(files(join(home, "legacy-host-backup")), original);
  assert.equal(readlinkSync(join(home, "legacy-host-backup", packagePath)), originalPackageLink);
  assert.equal(readlinkSync(join(home, "legacy-host-backup", packageAlias)), originalAlias);
  assert.equal(readFileSync(join(home, "auth.json"), "utf8"), readFileSync(join(home, "legacy-host-backup", "auth.json"), "utf8"));
  assert.deepEqual(readFileSync(join(home, "models-store.json")), original["models-store.json"]);
  assert.equal(readFileSync(join(home, "bin", "fixture-helper"), "utf8"), "helper\n");
  assert.equal(existsSync(join(home, "settings.json")), false);
  assert.match(readFileSync(join(home, "config.yaml"), "utf8"), /# User extension declaration/);
  assert.match(readFileSync(join(home, "config.yaml"), "utf8"), /default: openrouter\/fixture-model/);

  const { migrateLegacyHome } = await import("./legacy-home.js");
  const migrated = files(home);
  await migrateLegacyHome(home, env);
  assert.deepEqual(files(home), migrated);
  const doctor = await doctorOutput(run);
  assert.match(doctor, /legacy host preserved at .*legacy-host-backup/);
  assert.match(doctor, /extension migration-fixture@1\.0\.0 installed on this host/);
  for (const moved of ["auth.json → credential pool", "settings.json → config.yaml", "models-store.json", "bin", "npm"]) {
    assert.ok(doctor.includes(`legacy home migrated ${moved}`));
  }
  assert.doesNotMatch(doctor, /migration pending|fixture-migrated-key/);
});

it("doctor names each project legacy file and its destination, and reports an unmigrated home without opening the files", { timeout: 150_000 }, async (t) => {
  const { legacy, workspace, run } = fixture(t);
  write(legacy, "settings.json", "{INVALID LEGACY SETTINGS");
  write(workspace, ".pi/settings.json", "{PRIVATE CONTENT");
  write(workspace, ".pi/prompts/sample.md", "hard-coded secret\n");
  write(workspace, ".pi/skills/example/SKILL.md", "hard-coded secret\n");
  write(workspace, ".pi/SYSTEM.md", "hard-coded secret\n");
  const original = files(join(workspace, ".pi"));

  const stdout = await doctorOutput(run);
  assert.match(stdout, /pi-host.*migration pending/);
  assert.match(stdout, /\.pi\/settings\.json.*\.lykos\/config\.yaml/);
  assert.match(stdout, /\.pi\/prompts\/sample\.md.*\.lykos\/prompts\/sample\.md/);
  assert.match(stdout, /\.pi\/skills\/example\/SKILL\.md.*\.lykos\/skills\/example\/SKILL\.md/);
  assert.match(stdout, /\.pi\/SYSTEM\.md.*\.lykos\/SYSTEM\.md/);
  assert.doesNotMatch(stdout, /PRIVATE CONTENT|hard-coded secret|INVALID LEGACY SETTINGS/);
  assert.deepEqual(files(join(workspace, ".pi")), original);
  assert.equal(existsSync(legacy), true);
});

it("merges separate packages and preserves existing configuration, disabled credentials, and destination links", { timeout: 60_000 }, async (t) => {
  const { home, legacy, workspace, env } = fixture(t);
  write(home, "config.yaml", "# preserve this comment\nmodels: { default: current-model }\n");
  write(legacy, "settings.json", JSON.stringify({ defaultProvider: "anthropic", defaultModel: "old-model", retry: { enabled: false } }));
  write(home, "npm/node_modules/shared/index.mjs", "current package");
  write(legacy, "npm/node_modules/shared/index.mjs", "legacy package");
  write(legacy, "npm/node_modules/shared/old-only.mjs", "do not mix package versions");
  write(legacy, "npm/node_modules/new-package/index.mjs", "legacy package without a conflict");
  write(legacy, "npm/node_modules/shared/package.json", '{"name":"shared","bin":{"old-only":"old-only.mjs"}}');
  write(legacy, "npm/node_modules/new-package/package.json", '{"name":"new-package","bin":{"new-command":"index.mjs"}}');
  write(home, "npm/node_modules/@scope/shared-tool/index.mjs", "current scoped package");
  write(legacy, "npm/node_modules/@scope/shared-tool/package.json", '{"name":"@scope/shared-tool","bin":"legacy.mjs"}');
  write(legacy, "npm/node_modules/@scope/shared-tool/legacy.mjs", "old scoped command");
  const shimsOnDisk = {
    "old-only": 'exec node "$basedir/../shared/old-only.mjs" "$@"\n',
    "old-only.cmd": '@node "%~dp0\\..\\shared\\old-only.mjs" %*\r\n',
    "shared-tool.ps1": '& node "$basedir/../@scope/shared-tool/legacy.mjs" $args\r\n',
    "new-command.cmd": '@node "%~dp0\\..\\new-package\\index.mjs" %*\r\n',
  };
  for (const [name, contents] of Object.entries(shimsOnDisk)) {
    write(legacy, `npm/node_modules/.bin/${name}`, contents);
  }
  const shims = join("npm", "node_modules", ".bin");
  const linkKind = process.platform === "win32" ? "junction" : "dir";
  const packageTarget = join(legacy, "npm", "node_modules", "shared");
  const shim = join(shims, "shared-helper");
  symlinkSync(process.platform === "win32" ? packageTarget : "../shared", join(legacy, shim), linkKind);
  const originalShim = readlinkSync(join(legacy, shim));
  const availableShim = join(shims, "new-helper");
  const availablePackage = join("npm", "node_modules", "new-package");
  symlinkSync(process.platform === "win32" ? join(legacy, availablePackage) : "../new-package", join(legacy, availableShim), linkKind);
  write(legacy, "bin/helper", "keep in backup");
  symlinkSync(workspace, join(home, "bin"), process.platform === "win32" ? "junction" : "dir");
  write(legacy, "auth.json", JSON.stringify({
    anthropic: { type: "api_key", key: "disabled-key" },
    openrouter: { type: "oauth", access: "legacy-access", refresh: "legacy-refresh", expires: 10_000 },
  }));
  const db = openCredentialDb(env.LYKOS_CREDENTIALS_DB, { create: true })!;
  const { row } = upsertCredential(db, "anthropic", { type: "api_key", key: "disabled-key" });
  disableCredential(db, row.id, "user");
  upsertCredential(db, "openrouter", { type: "api_key", key: "active-key" });
  db.close();
  const original = files(legacy);

  const { checkLegacyHome, migrateLegacyHome } = await import("./legacy-home.js");
  await Promise.all([migrateLegacyHome(home, env), migrateLegacyHome(home, env)]);

  const yaml = readFileSync(join(home, "config.yaml"), "utf8");
  assert.match(yaml, /# preserve this comment/);
  assert.match(yaml, /default: current-model/);
  assert.match(yaml, /enabled: false/);
  assert.equal(readFileSync(join(home, "npm", "node_modules", "new-package", "index.mjs"), "utf8"), "legacy package without a conflict");
  assert.equal(readFileSync(join(home, "npm", "node_modules", "shared", "index.mjs"), "utf8"), "current package");
  assert.equal(existsSync(join(home, "npm", "node_modules", "shared", "old-only.mjs")), false);
  assert.equal(existsSync(join(home, shim)), false);
  assert.equal(readlinkSync(join(home, "legacy-host-backup", shim)), originalShim);
  assert.equal(realpathSync(join(home, availableShim)), realpathSync(join(home, availablePackage)));
  for (const name of ["old-only", "old-only.cmd", "shared-tool.ps1"]) {
    assert.equal(existsSync(join(home, shims, name)), false, name);
  }
  assert.equal(readFileSync(join(home, shims, "new-command.cmd"), "utf8"), shimsOnDisk["new-command.cmd"]);
  assert.equal(existsSync(join(workspace, "helper")), false);
  assert.deepEqual(files(join(home, "legacy-host-backup")), original);
  const migrated = openCredentialDb(env.LYKOS_CREDENTIALS_DB, { create: false })!;
  try {
    assert.deepEqual(listCredentials(migrated, "anthropic").map(({ disabledCause }) => disabledCause), ["user"]);
    assert.deepEqual(listCredentials(migrated, "openrouter").map(({ type, disabledCause }) => [type, disabledCause]), [["api_key", null]]);
  } finally {
    migrated.close();
  }
  const report = checkLegacyHome(home, workspace).filter(({ status }) => status === "warn").map(({ label }) => label).join("\n");
  assert.match(report, /retained in backup npm\/node_modules\/shared/);
  assert.match(report, /retained in backup bin/);
  assert.match(report, /retained in backup 2 legacy credential/);
  assert.match(report, /retained in backup settings\.json/);
  assert.doesNotMatch(report, /disabled-key/);
});

it("leaves the host pending without disclosing malformed credential contents or applying settings", { timeout: 60_000 }, async (t) => {
  const { home, legacy, env } = fixture(t);
  write(legacy, "auth.json", "{ private-credential-content");
  write(legacy, "settings.json", '{"defaultModel":"never-applied"}');
  const original = files(legacy);
  const { migrateLegacyHome } = await import("./legacy-home.js");
  await assert.rejects(migrateLegacyHome(home, env), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /invalid JSON.*auth\.json/);
    assert.doesNotMatch(error.message, /private-credential-content/);
    return true;
  });
  assert.deepEqual(files(legacy), original);
  assert.equal(existsSync(join(home, "config.yaml")), false);
  assert.equal(existsSync(env.LYKOS_CREDENTIALS_DB), false);
  assert.equal(existsSync(join(home, "legacy-host-backup")), false);
});
