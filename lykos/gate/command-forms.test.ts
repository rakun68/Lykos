// What a command line can hide from the gate: globs, default values, shell syntax, and everyday reads that must not ask.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { decideCommandPaths } from "./bash-paths.js";
import { classifyCommandRisk } from "./command-safety.js";
import { decideForMode } from "./modes.js";
import { shippedPathRules, type PathContext } from "./path-rules.js";

const cwd = mkdtempSync(join(tmpdir(), "lykos-forms-"));
for (const f of [".env", "a.txt", "b.md", ".gitignore"]) writeFileSync(join(cwd, f), "x");
mkdirSync(join(cwd, "src"));
for (const f of [".env", "a.ts"]) writeFileSync(join(cwd, "src", f), "x");
after(() => rmSync(cwd, { recursive: true, force: true }));

const ctx: PathContext = { cwd, home: homedir(), extraDirs: [], outside: { read: "ask", write: "ask" } };
const paths = (command: string) => decideCommandPaths(command, shippedPathRules(), ctx).decision;
const manual = (command: string) => decideForMode("manual", { kind: "bash", command }, new Set()).verdict;

describe("command forms the gate must see through", () => {
  for (const command of [
    "cat .en*",
    "cat ${x:-.env}",
    "cat {a.txt,.env}",
    "cat src/.e*",
    "head .[e]nv",
    "grep x .en?",
    "cp .en* x",
    "cp {a,.env} out",
    "(cat .env)",
    "if cat .env; then ls; fi",
    "Get-Content -Path:.env",
    "(Get-Content .env)",
    "$x = Get-Content .env",
    "$x=gc .env",
    "Copy-Item .env x",
    "Select-String x .env",
    "sls -Path .env -Pattern x",
    "gc .en*",
    "gc *",
    "New-Item .git/hooks/x",
    "ni -Path .git/hooks -Name x",
    "ren x .env",
    "Rename-Item x -NewName .env",
  ]) {
    it(`the path rules stop: ${command}`, () => assert.notEqual(paths(command), "allow"));
  }
  for (const command of [
    "git branch --unset-up",
    "git branch --edit-desc",
    "set | cat",
    "set | grep KEY",
    "export -p | cat",
    "ls; echo $OPENAI_API_KEY",
    "awk '{print > \"f\"}' a",
    "awk '/\"/ {print \"x\" > \"f\"}' a",
    "awk '{print /;/ > f}' a",
    "jq env a.json",
    "jq '.a|env' a",
    "jq '\"\\(env)\"' a",
    "uniq -f 1 a b",
  ]) {
    it(`Manual asks: ${command}`, () => assert.equal(manual(command), "ask"));
  }
  for (const command of [
    "cat *.md",
    "cat *",
    "ls src/*",
    "jq .env package.json",
    "jq '.scripts.env' package.json",
    "jq '.scripts[\"env\"]' a.json",
    "awk '{print $1; if ($2>3) x++}' a",
    "awk '{print \"user@host\"}' a",
    "uniq -f 1 a.txt",
    "sed -n '\\|x|p' a",
    "sed 's/a/b/ # c' a",
    "sed --debug p a",
    "git branch -a",
    "git branch --merged",
    "git remote -v",
    "git log --oneline | head -5",
    "cat \"$f\"",
    "set -e; ls",
    "grep -rn 'env' src",
  ]) {
    it(`runs unasked: ${command}`, () => assert.deepEqual([manual(command), paths(command)], ["allow", "allow"]));
  }
  for (const command of [
    "if true; then rm -rf x; fi",
    "for f in a; do rm -rf $f; done",
    "while x; do rm -rf y; done",
    "{ rm -rf x; }",
    "(rm -rf x)",
    "( rm -rf x )",
    "! rm -rf x",
    "timeout 5 rm -rf x",
    "timeout -s KILL 5s rm -rf x",
    "timeout --signal=KILL 5 rm -rf x",
    "busybox rm -rf x",
    "rm.exe -rf x",
    "f() { rm -rf x; }; f",
    "git push origin +main",
    "git push --mirror",
    "git push origin :main",
    "git push --forc",
    "git checkout -- .",
    "git restore .",
    "git stash clear",
    "git reflog expire --all",
    "git update-ref -d refs/x",
    "git branch --delete --force x",
    "git branch -d -f x",
  ]) {
    it(`is destructive: ${command}`, () => assert.equal(classifyCommandRisk(command), "destructive"));
  }
  for (const command of [
    "git push origin main",
    "git push origin HEAD:refs/heads/x",
    "git restore --staged .",
    "git checkout -- src/a.ts",
    "git checkout main",
    "git stash",
    "git branch -d x",
    "timeout 60 npm test",
    "if true; then npm test; fi",
    "npm run build",
  ]) {
    it(`is ordinary: ${command}`, () => assert.equal(classifyCommandRisk(command), "ordinary"));
  }
});
