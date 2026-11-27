import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  withoutHashlineEdit,
  HASHLINE_EDIT_EXTENSION,
  extensionSetKey,
  extensionSetLabel,
  hop0Extensions,
  isExactVersion,
  isPackageName,
  resolveExtensions,
  encodeSpecialistOffLimitsEnv,
  decodeSpecialistOffLimitsEnv,
  SPECIALIST_NAME_ENV,
  SPECIALIST_OFF_LIMITS_ENV,
  REGISTRY_OFF_TOOLS_ENV,
  encodeRegistryOffToolsEnv,
  decodeRegistryOffToolsEnv,
  DEFAULT_REGISTRY_OFF_TOOLS,
} from "./extensions.js";
import {
  UPSTREAM_CACHE_OPTIMIZER_PACKAGE,
  UPSTREAM_HASHLINE_EDIT_PACKAGE,
} from "../compat/pi-extensions.js";
import { REGISTRY_OFF_TOOLS } from "../tools/tool-surface.js";
import { SHIPPED_DEFAULTS } from "./defaults.js";
import { loadConfig } from "./load.js";
import { defaultExtensionVersion } from "../extensions/defaults/index.js";

function repoFile(...parts: string[]): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "..", ...parts);
}

const CACHE_OPTIMIZER = { name: UPSTREAM_CACHE_OPTIMIZER_PACKAGE, version: "2.8.6", scope: ["hop0"] };

describe("resolveExtensions — validation (06-extension-policy bar 5)", () => {
  it("resolves a well-formed declaration to its name, version and hop-0 scope", () => {
    const { extensions, errors } = resolveExtensions([CACHE_OPTIMIZER]);
    assert.deepEqual(errors, []);
    assert.equal(extensions.length, 1);
    assert.equal(extensions[0]?.name, UPSTREAM_CACHE_OPTIMIZER_PACKAGE);
    assert.equal(extensions[0]?.hop0, true);
  });

  it("defaults the scope to hop0 when it is omitted", () => {
    const { extensions } = resolveExtensions([{ name: "engine-hashline-edit", version: "0.8.3" }]);
    assert.deepEqual(extensions[0]?.scope, ["hop0"]);
    assert.equal(extensions[0]?.hop0, true);
  });

  it("rejects a floating version rather than resolving it — that is the whole point of the pin", () => {
    for (const version of ["^0.8.3", "~0.8.3", "0.8.x", "latest", ">=0.8.0", "0.8", ""]) {
      const { extensions, errors } = resolveExtensions([{ name: "engine-hashline-edit", version }]);
      assert.deepEqual(extensions, [], `accepted a floating version: ${version}`);
      assert.equal(errors.length, 1);
      assert.match(errors[0]!, /must be exact/);
    }
  });

  it("accepts an exact version with a prerelease or build tail", () => {
    assert.equal(isExactVersion("1.2.3"), true);
    assert.equal(isExactVersion("1.2.3-rc.1"), true);
    assert.equal(isExactVersion("1.2.3+build.7"), true);
    assert.equal(isExactVersion("1.2"), false);
  });

  it("rejects a name that could climb out of node_modules", () => {
    for (const name of ["../evil", "a/b/c", "engine-x; rm -rf /", "..", "@scope/../x"]) {
      assert.equal(isPackageName(name), false, `accepted ${name}`);
      const { extensions, errors } = resolveExtensions([{ name, version: "1.0.0" }]);
      assert.deepEqual(extensions, []);
      assert.equal(errors.length, 1);
    }
    assert.equal(isPackageName("@tintinweb/engine-subagents"), true);
  });

  it("rejects a duplicate name — load order would be ambiguous", () => {
    const { extensions, errors } = resolveExtensions([CACHE_OPTIMIZER, { ...CACHE_OPTIMIZER, version: "2.8.7" }]);
    assert.equal(extensions.length, 1);
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /more than once/);
  });

  it("collects rejections instead of throwing, and keeps the valid entries", () => {
    const { extensions, errors } = resolveExtensions([
      CACHE_OPTIMIZER,
      { name: "bad", version: "^1.0.0" },
      { name: UPSTREAM_HASHLINE_EDIT_PACKAGE, version: "0.8.3" },
    ]);
    assert.deepEqual(
      extensions.map((e) => e.name),
      [UPSTREAM_CACHE_OPTIMIZER_PACKAGE, UPSTREAM_HASHLINE_EDIT_PACKAGE],
    );
    assert.equal(errors.length, 1);
  });

  it("treats an absent block as no extensions, and a non-list as one error", () => {
    assert.deepEqual(resolveExtensions(undefined), { extensions: [], errors: [] });
    assert.deepEqual(resolveExtensions(null), { extensions: [], errors: [] });
    assert.equal(resolveExtensions({ name: "x" }).errors.length, 1);
  });
});

describe("resolveExtensions — order is load order", () => {
  it("preserves declaration order rather than sorting", () => {
    const { extensions } = resolveExtensions([
      { name: "b-ext", version: "1.0.0" },
      { name: "a-ext", version: "1.0.0" },
    ]);
    assert.deepEqual(
      extensions.map((e) => e.name),
      ["b-ext", "a-ext"],
    );
  });

  it("gives two orderings of the same members different set keys", () => {
    const one = resolveExtensions([{ name: "a-ext", version: "1.0.0" }, { name: "b-ext", version: "1.0.0" }]).extensions;
    const two = resolveExtensions([{ name: "b-ext", version: "1.0.0" }, { name: "a-ext", version: "1.0.0" }]).extensions;
    assert.notEqual(extensionSetKey(one), extensionSetKey(two));
  });

  it("hop0Extensions keeps only the hop-0 declarations, in order", () => {
    const { extensions } = resolveExtensions([
      { name: "a-ext", version: "1.0.0", scope: ["refactorer"] },
      { name: "b-ext", version: "1.0.0", scope: ["hop0"] },
    ]);
    assert.deepEqual(
      hop0Extensions(extensions).map((e) => e.name),
      ["b-ext"],
    );
  });
});

describe("extensionSetKey / label", () => {
  it("returns the literal `none` for an empty set, so the control group has a name", () => {
    assert.equal(extensionSetKey([]), "none");
    assert.equal(extensionSetLabel([]), "(none)");
  });

  it("is stable for the same set and changes when a version changes", () => {
    const a = resolveExtensions([CACHE_OPTIMIZER]).extensions;
    const b = resolveExtensions([CACHE_OPTIMIZER]).extensions;
    const c = resolveExtensions([{ ...CACHE_OPTIMIZER, version: "2.8.7" }]).extensions;
    assert.equal(extensionSetKey(a), extensionSetKey(b));
    assert.notEqual(extensionSetKey(a), extensionSetKey(c));
    assert.equal(extensionSetLabel(a), `${UPSTREAM_CACHE_OPTIMIZER_PACKAGE}@2.8.6`);
  });
});

describe("specialist off-limits env helpers (D2)", () => {
  it("round-trips a list of off-limit tool names", () => {
    const tools = ["write", "edit", "bash"];
    const encoded = encodeSpecialistOffLimitsEnv(tools);
    assert.deepEqual(decodeSpecialistOffLimitsEnv(encoded), tools);
  });

  it("returns null on undefined, empty, or malformed input", () => {
    assert.equal(decodeSpecialistOffLimitsEnv(undefined), null);
    assert.equal(decodeSpecialistOffLimitsEnv(""), null);
    assert.equal(decodeSpecialistOffLimitsEnv("not-json"), null);
    assert.equal(decodeSpecialistOffLimitsEnv('{"tool":"write"}'), null);
    assert.equal(decodeSpecialistOffLimitsEnv("[123]"), null);
  });

  it("exports the agreed environment variable names", () => {
    assert.equal(SPECIALIST_NAME_ENV, "LYKOS_SPECIALIST_NAME");
    assert.equal(SPECIALIST_OFF_LIMITS_ENV, "LYKOS_SPECIALIST_OFF_LIMITS");
  });
});

describe("config layer", () => {
  it("ships the cache optimizer, lykos-continuation, lykos-self-compact and lykos-prune as the default declarations, not special cases", () => {
    const { resolved } = loadConfig({ cwd: repoFile("does", "not", "exist"), globalDir: repoFile("nope"), env: {} });
    // Declaration ORDER is load order, and the cache optimizer mutates the
    // prompt, so it stays first. T148: the repo map, the first default
    // extension, is declared the same way and appends last.
    // T150: lykos-continuation never touches the prompt, so its place is free.
    // T151: nor does lykos-self-compact; its guidance rides the message stream.
    // T158 (ADR-0028): lykos-repo-map ships off — listed by a project, not here.
    // T168 (ADR-0031): the hashline editor is no longer shipped; there is one editor.
    assert.deepEqual(
      resolved.extensions.map((e) => e.name),
      [UPSTREAM_CACHE_OPTIMIZER_PACKAGE, "lykos-continuation", "lykos-self-compact", "lykos-prune"],
    );
  });

  it("T168: boot drops a declared hashline edit extension and says so in one line naming ADR-0031", () => {
    const { extensions } = resolveExtensions([
      CACHE_OPTIMIZER,
      { name: HASHLINE_EDIT_EXTENSION, version: "0.8.3" },
    ]);
    const r = withoutHashlineEdit(extensions);
    assert.deepEqual(
      r.extensions.map((e) => e.name),
      [UPSTREAM_CACHE_OPTIMIZER_PACKAGE],
      "it registers its own read and edit, which would shadow Lykos's two",
    );
    assert.match(r.notice ?? "", new RegExp(`^lykos: ${UPSTREAM_HASHLINE_EDIT_PACKAGE} was not loaded: .*\\(ADR-0031\\)\\.`));
    assert.equal((r.notice ?? "").includes("\n"), false, "one line");
  });

  it("T168: a list without it is returned as it was, with no notice", () => {
    const { extensions } = resolveExtensions([CACHE_OPTIMIZER]);
    const r = withoutHashlineEdit(extensions);
    assert.deepEqual(r.extensions, extensions);
    assert.equal(r.notice, undefined);
  });

  it("T168: the filter is applied at boot, not in the file: config still reads what the human wrote", () => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-t168-"));
    mkdirSync(join(dir, ".lykos"), { recursive: true });
    writeFileSync(
      join(dir, ".lykos", "config.yaml"),
      `extensions:\n  - { name: ${UPSTREAM_CACHE_OPTIMIZER_PACKAGE}, version: 2.8.6 }\n  - { name: ${UPSTREAM_HASHLINE_EDIT_PACKAGE}, version: 0.8.3 }\n`,
    );
    const { resolved } = loadConfig({ cwd: dir, globalDir: repoFile("nope"), env: {} });
    assert.ok(resolved.extensions.some((e) => e.name === HASHLINE_EDIT_EXTENSION));
  });

  it("a layer REPLACES the list rather than merging into it", () => {
    const { resolved } = loadConfig({
      cwd: repoFile("does", "not", "exist"),
      globalDir: repoFile("nope"),
      env: {},
      flags: { extensions: [] },
    });
    assert.deepEqual(resolved.extensions, [], "`extensions: []` must mean load none, with no residue");
  });
});

describe("registry off tools env encoding / decoding", () => {
  it("round-trips tool name lists", () => {
    const tools = ["subagent_workflow", "eval"];
    const encoded = encodeRegistryOffToolsEnv(tools);
    assert.deepEqual(decodeRegistryOffToolsEnv(encoded), tools);
  });

  it("returns null for absent, empty, or invalid env values", () => {
    assert.equal(decodeRegistryOffToolsEnv(undefined), null);
    assert.equal(decodeRegistryOffToolsEnv(""), null);
    assert.equal(decodeRegistryOffToolsEnv("not json"), null);
  });

  it("DEFAULT_REGISTRY_OFF_TOOLS is the registry off set, not a second list", () => {
    assert.deepEqual([...DEFAULT_REGISTRY_OFF_TOOLS], [...REGISTRY_OFF_TOOLS]);
  });
});

describe("a default extension may omit its version (the build shipped with this Lykos)", () => {
  it("resolves an omitted version to Lykos's own, and only for a default extension", () => {
    const r = resolveExtensions([{ name: "lykos-repo-map" }, { name: "engine-cache-optimizer" }]);
    assert.deepEqual(
      r.extensions.map((e) => [e.name, e.version]),
      [["lykos-repo-map", defaultExtensionVersion()]],
    );
    assert.equal(r.errors.length, 1);
    assert.match(r.errors[0]!, /engine-cache-optimizer\): version must be exact, got "undefined"/);
  });

  it("the scaffolded config keeps the shipped defaults loaded, and the repo map off", async () => {
    const { parse } = await import("yaml");
    const { CONFIG_YAML } = await import("./scaffold.js");
    const names = resolveExtensions((parse(CONFIG_YAML) as { extensions: unknown }).extensions).extensions.map((e) => e.name);
    assert.deepEqual(names, ["engine-cache-optimizer", "lykos-continuation", "lykos-self-compact", "lykos-prune"]);
  });
});
