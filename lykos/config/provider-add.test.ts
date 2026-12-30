import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { addModelToConfig, addProviderToConfig, runProviderAdd, type ProviderAddQuestion } from "./provider-add.js";
import { validateProviders } from "./providers.js";
import type { ProvidersConfig } from "./types.js";

const local = { id: "local", api: "openai-completions", baseUrl: "http://localhost:11434/v1", models: ["qwen3:8b", "llama4"] };

test("a provider joins the end of the providers block and leaves the rest of the file as it was", () => {
  const raw = "# mine\nproviders:\n  deepseek:\n    auth: api_key   # keep\n\nbudget:\n  per_run_usd: 0.50\n";
  const out = addProviderToConfig(raw, local);
  assert.ok(out.startsWith("# mine\nproviders:\n  deepseek:\n    auth: api_key   # keep\n  local:\n"));
  assert.ok(out.endsWith("\nbudget:\n  per_run_usd: 0.50\n"));
  const providers = (parse(out) as { providers: ProvidersConfig }).providers;
  assert.deepEqual(providers.local, { auth: "api_key", api: "openai-completions", baseUrl: "http://localhost:11434/v1", models: [{ id: "qwen3:8b" }, { id: "llama4" }] });
  assert.deepEqual(validateProviders(providers).errors, []);
});

test("a file with no providers block, or an empty one, gets one; a name already declared is refused", () => {
  assert.equal(addProviderToConfig("", local).split("\n")[0], "providers:");
  assert.ok((parse(addProviderToConfig("budget:\n  per_run_usd: 1\n", local)) as { providers: ProvidersConfig }).providers.local);
  assert.ok((parse(addProviderToConfig("providers: {}\n", local)) as { providers: ProvidersConfig }).providers.local);
  assert.throws(() => addProviderToConfig("providers:\n  local:\n    auth: api_key\n", local), /already declared/);
});

test("runProviderAdd asks each question and writes the chosen file; a bad answer is named and nothing is written", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lykos-provider-add-"));
  try {
    const target = { globalPath: join(dir, "g", "config.yaml"), projectPath: join(dir, "p", ".lykos", "config.yaml"), taken: ["openai"] };
    const run = async (answers: string[]) => {
      const asked: ProviderAddQuestion[] = [];
      const said: string[] = [];
      const result = await runProviderAdd({ ask: async (q) => (asked.push(q), answers.shift() ?? null), say: (l) => said.push(l) }, target);
      return { result, asked, said };
    };
    const ok = await run(["local", "openai-completions", "http://localhost:11434/v1", "qwen3:8b, llama4", "project"]);
    assert.deepEqual(ok.asked.map((q) => q.title), ["Provider name", "API", "Base URL", "Models", "Save to"]);
    assert.equal(ok.result?.path, target.projectPath);
    assert.match(readFileSync(target.projectPath, "utf8"), /^providers:\n {2}local:\n/);

    const taken = await run(["openai"]);
    assert.equal(taken.result, null);
    assert.match(taken.said[0]!, /already exists/);
    const badUrl = await run(["x", "openai-completions", "localhost:11434"]);
    assert.match(badUrl.said[0]!, /not an http or https URL/);
    assert.equal(badUrl.result, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a model joins its provider's declared models, in whatever form they are, and a listed one is left alone", () => {
  const models = (raw: string, id = "omniroute") => ((parse(raw) as { providers: ProvidersConfig }).providers[id]?.models ?? []).map((m) => m.id);
  const empty = addProviderToConfig("", { id: "omniroute", api: "openai-completions", baseUrl: "http://localhost:20128/v1", models: [] });
  assert.match(empty, /\n {4}models: \[\]\n/);
  const one = addModelToConfig(empty, "omniroute", "auto/best-coding");
  assert.deepEqual(models(one), ["auto/best-coding"]);
  const two = addModelToConfig(one, "omniroute", "x:y");
  assert.deepEqual(models(two), ["auto/best-coding", "x:y"]);
  assert.equal(addModelToConfig(two, "omniroute", "x:y"), two, "listed already");
  // No models key, with a provider after it; CRLF kept.
  const bare = "providers:\r\n  a:\r\n    auth: api_key\r\n  b:\r\n    auth: api_key\r\n";
  const added = addModelToConfig(bare, "a", "m1");
  assert.deepEqual([models(added, "a"), models(added, "b")], [["m1"], []]);
  assert.ok(!added.replace(/\r\n/g, "").includes("\n"), "CRLF kept");
  // Items at the key's own indent.
  const flush = "providers:\n  a:\n    models:\n    - id: m1\n      name: One\n  b:\n    auth: api_key\n";
  assert.deepEqual(models(addModelToConfig(flush, "a", "m2"), "a"), ["m1", "m2"]);
  assert.throws(() => addModelToConfig("providers:\n  a:\n    models: [{ id: m1 }]\n", "a", "m2"), /not a block list/);
  assert.throws(() => addModelToConfig("providers: { a: { auth: api_key } }\n", "a", "m2"), /not in block style/);
  assert.throws(() => addModelToConfig("providers:\n  a:\n    auth: api_key\n", "c", "m2"), /c is not declared/);
});

test("a provider and its models join a block indented by four spaces at that indent", () => {
  const raw = "providers:\n    # mine\n    deepseek:\n        auth: api_key\n        models:\n            - id: a\nbudget:\n    per_run_usd: 1\n";
  const added = addProviderToConfig(raw, { ...local, models: [] });
  const both = addModelToConfig(addModelToConfig(added, "local", "m1"), "deepseek", "b");
  const providers = (parse(addModelToConfig(both, "local", "m2")) as { providers: ProvidersConfig }).providers;
  assert.deepEqual(providers.local?.models?.map((m) => m.id), ["m1", "m2"]);
  assert.deepEqual(providers.deepseek?.models?.map((m) => m.id), ["a", "b"]);
});
