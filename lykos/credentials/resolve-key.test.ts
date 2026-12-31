import assert from "node:assert/strict";
import { it } from "node:test";
import { forgetCommandKey, resolveKeySource } from "./resolve-key.js";

it("a command's key is held for the environment it ran in", () => {
  const source = `!node -p "process.env.LYKOS_TEST_K"`;
  const env = (k: string): NodeJS.ProcessEnv => ({ ...process.env, LYKOS_TEST_K: k });
  assert.equal(resolveKeySource(source, env("first")), "first");
  assert.equal(resolveKeySource(source, env("second")), "second");
  assert.equal(resolveKeySource(source, env("first")), "first");
  forgetCommandKey(source);
});
