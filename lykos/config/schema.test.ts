import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./load.js";
import type { LoadedConfig } from "./load.js";

const tmp = (): string => mkdtempSync(join(tmpdir(), "lykos-config-schema-"));

/** The config a project whose `config.yaml` holds `yaml` runs on. */
function load(yaml: string, env: NodeJS.ProcessEnv = {}): LoadedConfig {
  const cwd = tmp();
  mkdirSync(join(cwd, ".lykos"));
  writeFileSync(join(cwd, ".lykos", "config.yaml"), yaml);
  return loadConfig({ cwd, globalDir: tmp(), env });
}

describe("a config file's keys", () => {
  it("refuses a misspelt key, a wrong type and an unknown value, naming the key and the file", () => {
    const bad: [string, RegExp][] = [
      ["budget:\n  per_day_usd: $5\n", /budget\.per_day_usd must be a number >= 0; got "\$5" in .*config\.yaml/],
      ["containment:\n  netwrk: none\n", /unknown key "netwrk" in containment \(allowed: .*network.*\) in .*config\.yaml/],
      ["budgets:\n  per_day_usd: 5\n", /unknown key "budgets" \(allowed: .*budget.*\)/],
      ["budget:\n  on_exceed: downgrade\n", /budget\.on_exceed must be one of stop, warn; got "downgrade"/],
      ["budget: 5\n", /budget must be a map of settings; got 5/],
      ["gate:\n  enabled: 'no'\n", /gate\.enabled must be true or false; got "no"/],
      ["gate:\n  finish_check: 'no'\n", /gate\.finish_check must be true or false/],
      ["compaction:\n  model_overrides:\n    a/b:\n      reserve: 5\n", /compaction\.model_overrides must be/],
    ];
    for (const [yaml, error] of bad) assert.throws(() => load(yaml), error, yaml);
  });

  it("reads a key left empty as the key left out, and still loads one an older Lykos had", () => {
    assert.equal(load("budget:\n  per_day_usd:\n").resolved.budget.per_day_usd, load("{}\n").resolved.budget.per_day_usd);
    load("web:\nflags:\n  prompt_diet: true\ncompaction:\n  snip_after_turns: 3\n");
  });

  it("names the file a YAML mistake is in", () => {
    assert.throws(() => load("budget: [\n"), /config\.yaml/);
  });

  it("refuses an environment value it cannot read instead of taking it for false or zero", () => {
    assert.throws(() => load("{}\n", { LYKOS_BUDGET_PER_DAY_USD: "five" }), /LYKOS_BUDGET_PER_DAY_USD/);
    assert.equal(load("{}\n", { LYKOS_BUDGET_PER_DAY_USD: "5" }).resolved.budget.per_day_usd, 5);
  });

  it("the documented sample loads", () => {
    const doc = readFileSync(fileURLToPath(new URL("../../docs/reference/cli-and-config.md", import.meta.url)), "utf8");
    const samples = [...doc.matchAll(/```yaml\r?\n([\s\S]*?)```/g)].map((m) => m[1]!).filter((y) => /^(models|budget|version):/m.test(y));
    assert.ok(samples.length > 0);
    for (const yaml of samples) load(yaml);
  });
});
