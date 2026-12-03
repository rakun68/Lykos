// P24 T310 (#74): `/codemode` and `engine.codemode` validation, against real config files in a temp dir.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { LYKOS_HOME_DIR_ENV } from "../config/home.js";
import { loadConfig } from "../config/load.js";
import { call, reply, runScriptedSession, say } from "../cli/scripted-session.js";
import { parseCodemodeArgs, resolveCodemode, runCodemodeCommand } from "./settings.js";

let root: string;
let cwd: string;
let globalDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lykos-codemode-settings-"));
  cwd = join(root, "ws");
  globalDir = join(root, "home");
  mkdirSync(join(cwd, ".lykos"), { recursive: true });
  mkdirSync(globalDir, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function project(yaml: string): void {
  writeFileSync(join(cwd, ".lykos", "config.yaml"), yaml);
}

describe("P24 T310: /codemode", () => {
  it("parses on|off|only with one optional scope and refuses the rest", () => {
    assert.equal(parseCodemodeArgs(""), undefined);
    assert.deepEqual(parseCodemodeArgs("only"), { value: "only", scope: undefined });
    assert.deepEqual(parseCodemodeArgs("off --global"), { value: "off", scope: "global" });
    assert.deepEqual(parseCodemodeArgs("--project on"), { value: "on", scope: "project" });
    for (const bad of ["maybe", "on off", "on --everywhere", "on --project --global"]) {
      assert.match(String(parseCodemodeArgs(bad)), /^usage: \/codemode/, bad);
    }
  });

  it("with no argument shows each value with its source: project turns it on, the specialist turns it off", () => {
    project("engine:\n  codemode:\n    enabled: true\n    max_background: 2\n");
    mkdirSync(join(cwd, ".lykos", "specialists"), { recursive: true });
    writeFileSync(join(cwd, ".lykos", "specialists", "plain.yaml"), "description: No scripts.\ncodemode: off\n");
    const session = resolveCodemode(loadConfig({ cwd, globalDir, specialistName: "plain" }).resolved);
    const out = runCodemodeCommand("", { cwd, globalDir, session, specialistName: "plain" });
    assert.match(out, /^Code Mode is off in this session\./);
    assert.match(out, /engine\.codemode\.enabled: false {2}\[specialist \(.*plain\.yaml\)\]/);
    assert.match(out, /engine\.codemode\.max_background: 2 {2}\[project \(.*config\.yaml\)\]/);
    assert.match(out, /engine\.codemode\.breaker_failures: 3 {2}\[defaults\]/);
  });

  it("writes the project config when there is one, else the global one, and keeps what was there", () => {
    const toGlobal = runCodemodeCommand("on", { cwd, globalDir, session: undefined, specialistName: undefined });
    assert.match(toGlobal, /in global config .* takes effect from the next session/);
    assert.match(readFileSync(join(globalDir, "config.yaml"), "utf8"), /enabled: true[\s\S]*mode: on/);

    project("# keep me\nmodel: faux/a\n");
    const toProject = runCodemodeCommand("only", { cwd, globalDir, session: undefined, specialistName: undefined });
    assert.match(toProject, /on \(mode only\) in project config/);
    const text = readFileSync(join(cwd, ".lykos", "config.yaml"), "utf8");
    assert.match(text, /# keep me/);
    assert.match(text, /model: faux\/a/);
    assert.equal(resolveCodemode(loadConfig({ cwd, globalDir }).resolved).mode, "only");
  });

  it("a write after boot says the change waits for the next session", () => {
    project("engine:\n  codemode:\n    enabled: true\n");
    const session = resolveCodemode(loadConfig({ cwd, globalDir }).resolved);
    runCodemodeCommand("off --project", { cwd, globalDir, session, specialistName: undefined });
    const out = runCodemodeCommand("", { cwd, globalDir, session, specialistName: undefined });
    assert.match(out, /^Code Mode is on in this session \(mode on\)\./);
    assert.match(out, /takes effect from the next session/);
  });

  it("`/codemode off --global` mid-session writes the global file and the session's tool list stays as it was", async () => {
    const run = await runScriptedSession({
      config: "engine:\n  codemode:\n    enabled: true\n",
      files: { "a.txt": "x\n" },
      script: [
        () => {
          const home = process.env[LYKOS_HOME_DIR_ENV]!;
          const out = runCodemodeCommand("off --global", { cwd: home, globalDir: home, session: undefined, specialistName: undefined });
          assert.match(out, /off in global config/);
          assert.match(readFileSync(join(home, "config.yaml"), "utf8"), /enabled: false/);
          return reply(call("read", { path: "a.txt" }));
        },
        reply(say("done")),
      ],
    });
    assert.equal(run.unusedSteps, 0);
    assert.deepEqual(
      run.sent[1]!.tools?.map((t) => JSON.stringify(t)),
      run.sent[0]!.tools?.map((t) => JSON.stringify(t)),
    );
    assert.ok(run.sent[1]!.tools?.some((t) => t.name === "codemode"));
  });
});

describe("P24 T310: engine.codemode validation", () => {
  for (const [yaml, message] of [
    ["mode: sometimes", /engine\.codemode\.mode must be on or only/],
    ["inline_budget: -1", /engine\.codemode\.inline_budget must be a whole number >= 0/],
    ["breaker_failures: 0", /engine\.codemode\.breaker_failures must be a whole number >= 1/],
    ["enabled: yes please", /engine\.codemode\.enabled must be true or false/],
    ["colour: blue", /unknown key "colour" in engine\.codemode/],
  ] as const) {
    it(`refuses ${yaml}, naming the file`, () => {
      project(`engine:\n  codemode:\n    ${yaml}\n`);
      assert.throws(() => loadConfig({ cwd, globalDir }), (err: Error) => message.test(err.message) && err.message.includes("config.yaml"));
    });
  }
});
