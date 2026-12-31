// Every provider the engine reads an API key for from the environment is one Lykos's credential checks know.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import { ENGINE_NATIVE_PROVIDERS } from "./provider-table.js";
import { PROVIDER_ENV_VARS } from "./providers.js";

it("names a variable for every engine provider that takes an API key, as the engine names it", () => {
  const source = readFileSync(new URL("../../packages/ai/src/env-api-keys.ts", import.meta.url), "utf8");
  // Signed in to, or named by project and not by key.
  const other = new Set(["github-copilot", "openai-codex", "google-vertex"]);
  for (const id of ENGINE_NATIVE_PROVIDERS) {
    if (other.has(id)) continue;
    const vars = PROVIDER_ENV_VARS[id];
    assert.ok(vars !== undefined && vars.length > 0, id);
    if (id !== "amazon-bedrock") for (const v of vars) assert.ok(source.includes(`"${v}"`), `${id}: ${v}`);
  }
  assert.equal(PROVIDER_ENV_VARS["github-copilot"], undefined);
});
