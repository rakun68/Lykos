// P24 T311 (#75): a Code Mode script reaches mounted tools through the dispatcher `tool_call` uses, and every
// nested call meets the same guards a direct call meets.
//
// Real path only (rule: a guard that is never given anything to guard is decorative): each case is a real
// standalone session against the engine's faux model, each script runs in the real QuickJS sandbox, and each
// refusal comes from the real gate, specialist guard, spec check or seal.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { createAgentSession, type AgentSession } from "@lykos/coding-agent";
import { encodeFrame, PROTOCOL_VERSION, type SessionRequest } from "../delegate/session-protocol.js";
import {
  ReadOnlyGate,
  TerminalApprovalGate,
  type ApprovalDecision,
  type ApprovalGate,
  type ApprovalRequest,
} from "../gate/approval.js";
import { runStandaloneTask } from "../session/session.js";
import { standInRuntime } from "./scripted-container.js";
import { call, lastToolResult, reply, runScriptedSession, say, SCRIPTED_MODEL, scriptedWorld } from "./scripted-session.js";
import { runSessionChild } from "./session-child.js";

const ENABLED = "engine:\n  codemode:\n    enabled: true\n";
const cliPath = join(import.meta.dirname, "..", "cli.ts");
const tsxImport = import.meta.resolve("tsx");

function script(code: string) {
  return reply(call("codemode", { code }));
}

const LSP_RENAME_STUB = `
const { pathToFileURL } = require("node:url");
const path = require("node:path");
function send(msg) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...msg }), "utf8");
  process.stdout.write("Content-Length: " + body.length + "\\r\\n\\r\\n");
  process.stdout.write(body);
}
let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const head = buf.indexOf("\\r\\n\\r\\n");
    if (head < 0) return;
    const len = Number(/Content-Length: *(\\d+)/i.exec(buf.subarray(0, head).toString())[1]);
    if (buf.length < head + 4 + len) return;
    const msg = JSON.parse(buf.subarray(head + 4, head + 4 + len).toString());
    buf = buf.subarray(head + 4 + len);
    if (msg.method === "exit") process.exit(0);
    if (msg.method === "textDocument/didOpen") {
      send({ method: "textDocument/publishDiagnostics", params: { uri: msg.params.textDocument.uri, diagnostics: [] } });
    }
    if (msg.id === undefined) continue;
    if (msg.method === "initialize") {
      send({ id: msg.id, result: { capabilities: { definitionProvider: true, renameProvider: true } } });
    } else if (msg.method === "textDocument/rename") {
      const uri = msg.params.textDocument.uri;
      send({
        id: msg.id,
        result: {
          changes: {
            [uri]: [
              {
                range: { start: { line: 0, character: 16 }, end: { line: 0, character: 21 } },
                newText: msg.params.newName,
              },
            ],
          },
        },
      });
    } else {
      send({ id: msg.id, result: null });
    }
  }
});
`;

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    LYKOS_TRUST_WORKSPACE: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
    NODE_TEST_CONTEXT: undefined,
  };
}

function sh(cwd: string, cmd: string, ...args: string[]): string {
  return execFileSync(cmd, args, { cwd, encoding: "utf8", env: gitEnv() }).trim();
}

function lykosCli(cwd: string, ...args: string[]): void {
  const res = spawnSync(process.execPath, ["--import", tsxImport, cliPath, ...args], {
    cwd,
    env: gitEnv(),
    encoding: "utf8",
    timeout: 120_000,
  });
  assert.equal(res.status, 0, `lykos ${args.join(" ")}:\n${res.stdout}\n${res.stderr}`);
}

function putFile(ws: string, rel: string, text: string): void {
  mkdirSync(dirname(join(ws, rel)), { recursive: true });
  writeFileSync(join(ws, rel), text);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

describe("P24 T311: mounted tools from scripts", () => {
  it("a script reads a file and returns its line count, and reaches a mounted tool", async () => {
    const run = await runScriptedSession({
      config: ENABLED,
      files: { "a.txt": "l1\nl2\nl3\nl4\nl5\nl6\nl7\n", "b.txt": "x\n" },
      script: [
        script('const t = await tools.read({ path: "a.txt" }); return "lines=" + t.split("\\n").filter((l) => /l\\d/.test(l)).length'),
        (ctx) => {
          assert.match(lastToolResult(ctx).text, /lines=7/);
          return script('return await tools.ls({ path: "." })');
        },
        (ctx) => {
          assert.match(lastToolResult(ctx).text, /b\.txt/, "ls is mounted, not declared, and a script reaches it");
          return reply(say("done"));
        },
      ],
    });
    assert.equal(run.unusedSteps, 0);
    assert.equal(
      (run.sent[0]!.tools ?? []).some((t) => t.name === "ls"),
      false,
      "the mounted tool is not declared",
    );
    assert.doesNotMatch(String((run.sent[0]!.tools ?? []).find((t) => t.name === "codemode")?.description), /### `ls`/);
  });

  it("an off-limits tool, by name and through tools.tool_call, is refused once each as specialist_restricted", async () => {
    const run = await runScriptedSession({
      config: ENABLED,
      files: {
        "a.txt": "x\n",
        ".lykos/specialists/narrow.yaml": "description: Reads only.\ntools_mode: override\ntools: [read, grep, tool_call]\ncodemode: on\n",
      },
      extra: { specialist: "narrow" },
      script: [
        script(
          [
            "const out = [];",
            'try { await tools.write({ path: "b.txt", content: "nope" }); out.push("write ran"); } catch (e) { out.push("A:" + e.message); }',
            'try { await tools.tool_call({ name: "write", arguments: { path: "b.txt", content: "nope" } }); out.push("tool_call ran"); } catch (e) { out.push("B:" + e.message); }',
            'return out.join("\\n");',
          ].join("\n"),
        ),
        (ctx) => {
          const text = lastToolResult(ctx).text;
          assert.match(text, /A:.*narrow/);
          assert.match(text, /B:.*narrow/);
          assert.doesNotMatch(text, /ran/);
          return reply(say("done"));
        },
      ],
    });
    assert.equal(run.unusedSteps, 0);
    assert.equal(run.session().human_interventions, 2, "one refusal recorded per call");
  });

  it("an overriding tool list has Code Mode only where the specialist asks for it", async () => {
    for (const [codemode, expected] of [["", false], ["codemode: on\n", true]] as const) {
      const run = await runScriptedSession({
        files: {
          "a.txt": "x\n",
          ".lykos/specialists/narrow.yaml": `description: Reads only.\ntools_mode: override\ntools: [read, grep]\n${codemode}`,
        },
        extra: { specialist: "narrow" },
        script: [reply(say("done"))],
      });
      const names = (run.sent[0]!.tools ?? []).map((t) => t.name);
      const listed = names.filter((n) => n !== "context_usage" && n !== "self_compact");
      assert.deepEqual(listed, expected ? ["read", "grep", "codemode"] : ["read", "grep"]);
    }
  });

  it("LSP rename from a script in a read-only specialist is refused by the gate, and the script catches and continues", async () => {
    const lspConfig = [
      "engine:",
      "  codemode:",
      "    enabled: true",
      "lsp:",
      "  servers:",
      "    stub:",
      `      command: ${JSON.stringify(process.execPath)}`,
      '      args: ["lsp-stub.cjs"]',
      '      extensions: [".ts"]',
      "",
    ].join("\n");
    const run = await runScriptedSession({
      config: lspConfig,
      files: {
        "a.ts": "export function greet() { return 1; }\n",
        "lsp-stub.cjs": LSP_RENAME_STUB,
        ".lykos/specialists/reader.yaml": "description: Read-only reviewer with codemode.\ncodemode: on\n",
      },
      // Interactive read-only specialists enforce read-only through the gate posture without stripping codemode.
      extra: { specialist: "reader", trustSource: "stored", approvalGate: new ReadOnlyGate() },
      script: [
        script(
          [
            "let errMsg = '';",
            'try { await tools.lsp({ action: "rename", file: "a.ts", line: 1, symbol: "greet", new_name: "salute" }); errMsg = "RAN"; }',
            "catch (e) { errMsg = e.message; }",
            'const after = await tools.read({ path: "a.ts" });',
            'return JSON.stringify({ errMsg, after });',
          ].join("\n"),
        ),
        (ctx) => {
          const text = lastToolResult(ctx).text;
          assert.doesNotMatch(text, /"errMsg":"RAN"/);
          assert.match(text, /read-only|declined|denied|refused/i);
          assert.match(text, /function greet/, "the script caught the error and kept running");
          return reply(say("done"));
        },
      ],
    });
    assert.equal(run.unusedSteps, 0);
    assert.equal(run.file("a.ts"), "export function greet() { return 1; }\n", "nothing was written");
  });

  it("a writable delegated session before spec_checked refuses a script's edit with the spec-check reason", async () => {
    const config = `${ENABLED}feedback:\n  enabled: false\ngate:\n  enabled: false\n`;
    const world = await scriptedWorld({
      config,
      files: { "a.txt": "one\n" },
      script: [
        script(
          [
            "const out = {};",
            'try { await tools.edit({ path: "a.txt", edits: [{ oldText: "one", newText: "two" }] }); out.before = "RAN"; }',
            "catch (e) { out.before = e.message; }",
            'await tools.spec_checked({ undecided: [] });',
            'out.after = await tools.edit({ path: "a.txt", edits: [{ oldText: "one", newText: "two" }] });',
            "return JSON.stringify(out);",
          ].join("\n"),
        ),
        (ctx) => {
          const text = lastToolResult(ctx).text;
          assert.match(text, /spec check/i);
          assert.match(text, /spec_checked/);
          assert.match(text, /Successfully replaced/);
          return reply(say("done"));
        },
      ],
    });
    const sessionId = `t311-spec-${process.pid}`;
    const request: SessionRequest = {
      version: PROTOCOL_VERSION,
      tool: "lykos_implement",
      workspace: world.workspace,
      prompt: "edit a.txt",
      label: "lykos_implement",
      containment: "off",
      model: SCRIPTED_MODEL,
      newSessionId: sessionId,
    };
    const input = new PassThrough();
    const frames: Array<Record<string, unknown>> = [];
    input.write(encodeFrame(request));
    await runSessionChild({
      input,
      write: (text) => {
        for (const line of text.split("\n")) {
          if (line.trim().length === 0) continue;
          try {
            frames.push(JSON.parse(line) as Record<string, unknown>);
          } catch {
            // ignore non-json lines
          }
        }
      },
      env: { LYKOS_TRUST_WORKSPACE: "1", LYKOS_TRUST_SOURCE: "flag" },
      trustPath: join(mkdtempSync(join(tmpdir(), "lykos-t311-store-")), "trust.json"),
      worktreesRoot: mkdtempSync(join(tmpdir(), "lykos-t311-wt-")),
      runTask: (task) => runStandaloneTask(task),
      sessionExtras: { nativeProviders: [world.provider], ledgerPath: world.ledgerPath },
    });
    input.end();
    world.check();
    assert.equal(world.unusedSteps(), 0);
    const last = frames.at(-1) as { type?: string } | undefined;
    assert.equal(last?.type, "result");
  });

  it("a script editing a sealed file is refused by the seal", async () => {
    const SEALED = "test/add.test.mjs";
    const STUB = "export function add(a, b) { return 0; }\n";
    const RED_TEST =
      'import { describe, it } from "node:test";\n' +
      'import assert from "node:assert/strict";\n' +
      'import { add } from "../src/add.mjs";\n' +
      'describe("math", () => { it("adds", () => { assert.equal(add(1, 2), 3); }); });\n';
    const sealConfig = [
      "engine:",
      "  codemode:",
      "    enabled: true",
      "seal:",
      "  base: main",
      '  test_command: "node --test {files}"',
      "containment:",
      "  level: off",
      "feedback:",
      "  enabled: false",
      "gate:",
      '  command: "node -e 0"',
      "",
    ].join("\n");
    const run = await runScriptedSession({
      env: { NODE_TEST_CONTEXT: undefined },
      config: sealConfig,
      extra: { specialist: "build" },
      setup: (ws) => {
        writeFileSync(join(ws, ".gitignore"), ".lykos/*\n!.lykos/config.yaml\n!.lykos/seals/\n");
        sh(ws, "git", "add", "-A");
        sh(ws, "git", "commit", "-q", "-m", "track config");
        lykosCli(ws, "seal", "key", "init");
        sh(ws, "git", "checkout", "-q", "-b", "feat");
        putFile(ws, "src/add.mjs", STUB);
        putFile(ws, SEALED, RED_TEST);
        sh(ws, "git", "add", "-A");
        sh(ws, "git", "commit", "-q", "-m", "red: add");
        lykosCli(ws, "seal", "create");
      },
      script: [
        script(
          [
            `try { await tools.edit({ path: "${SEALED}", edits: [{ oldText: "adds", newText: "broken" }] }); return "RAN"; }`,
            'catch (e) { return "SEAL:" + e.message; }',
          ].join("\n"),
        ),
        (ctx) => {
          const text = lastToolResult(ctx).text;
          assert.match(text, /SEAL:.*dispute_test/);
          return reply(say("done"));
        },
      ],
    });
    assert.equal(run.unusedSteps, 0);
    assert.equal(run.file(SEALED)?.replace(/\r\n/g, "\n"), RED_TEST, "the sealed file did not change");
    const kinds = run.query<{ kind: string }>("SELECT kind FROM seal_events WHERE session_id = ?", run.sessionId).map((r) => r.kind);
    assert.equal(kinds.filter((k) => k === "vetoed").length, 1);
  });

  it("D8: a nested write in default mode asks through the approval gate and the script waits until answered", async () => {
    let wsPath = "";
    const asked: ApprovalRequest[] = [];
    let existedWhileWaiting = true;
    const gate = new TerminalApprovalGate(
      async () => {
        // Prove the script is waiting on the approval: the file is not written before we answer.
        await new Promise((r) => setTimeout(r, 40));
        existedWhileWaiting = existsSync(join(wsPath, "asked.txt"));
        return "y";
      },
      { write: () => {} },
      (req) => {
        asked.push(req);
      },
    );
    const run = await runScriptedSession({
      config: ENABLED,
      files: { "a.txt": "x\n" },
      setup: (ws) => {
        wsPath = ws;
      },
      autoApprove: false,
      extra: { approvalGate: gate },
      script: [
        script('await tools.write({ path: "asked.txt", content: "approved\\n" }); return "wrote"'),
        (ctx) => {
          assert.match(lastToolResult(ctx).text, /wrote/);
          return reply(say("done"));
        },
      ],
    });
    assert.equal(run.unusedSteps, 0);
    assert.equal(asked.length, 1);
    assert.equal(asked[0]!.kind, "write");
    assert.equal(existedWhileWaiting, false, "the script waited for the approval before writing");
    assert.equal(run.file("asked.txt"), "approved\n");
  });

  it("D8: a nested write with no human channel is refused and the script gets an Error", async () => {
    const run = await runScriptedSession({
      config: ENABLED,
      files: { "a.txt": "before\n" },
      autoApprove: false,
      script: [
        script(
          [
            'try { await tools.write({ path: "a.txt", content: "after\\n" }); return "WROTE"; }',
            'catch (e) { return "REFUSED:" + e.message; }',
          ].join("\n"),
        ),
        (ctx) => {
          const text = lastToolResult(ctx).text;
          assert.match(text, /REFUSED:.*human declined/i);
          return reply(say("done"));
        },
      ],
    });
    assert.equal(run.unusedSteps, 0);
    assert.equal(run.file("a.txt"), "before\n");
  });

  it("Esc during a nested bash kills the child process tree, reports aborted, and keeps completed edits", async () => {
    let wsPath = "";
    let liveSession: AgentSession | undefined;
    let childPid: number | undefined;
    let stopPolling = false;

    const pollAndAbort = async (): Promise<void> => {
      const pidFile = join(wsPath, "child.pid");
      const deadline = Date.now() + 30_000;
      while (!stopPolling && Date.now() < deadline) {
        if (existsSync(pidFile)) {
          const raw = readFileSync(pidFile, "utf8").trim();
          if (/^\d+$/.test(raw)) {
            childPid = Number(raw);
            await liveSession?.abort();
            return;
          }
        }
        await new Promise((r) => setTimeout(r, 30));
      }
    };

    let poller: Promise<void> | undefined;
    const run = await runScriptedSession({
      config: ENABLED,
      files: { "a.txt": "start\n" },
      setup: (ws) => {
        wsPath = ws;
        poller = pollAndAbort();
      },
      extra: {
        bootDeps: {
          createSession: async (opts) => {
            const created = await createAgentSession(opts);
            liveSession = created.session;
            return created;
          },
        },
      },
      script: [
        script(
          [
            'await tools.write({ path: "kept.txt", content: "stayed\\n" });',
            `await tools.bash({ command: 'node -e "require(\\'fs\\').writeFileSync(\\'child.pid\\', String(process.pid)); setInterval(() => {}, 1000)"' });`,
            'return "should-not-finish";',
          ].join("\n"),
        ),
        reply(say("after-abort")),
      ],
    });
    stopPolling = true;
    await poller;

    assert.ok(childPid !== undefined, "the nested bash child wrote its pid before abort");
    // Give the OS a moment to reap the killed child process.
    const reapDeadline = Date.now() + 3_000;
    while (isProcessAlive(childPid) && Date.now() < reapDeadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(isProcessAlive(childPid), false, `child pid ${childPid} was killed`);
    assert.equal(run.file("kept.txt"), "stayed\n", "completed edits before abort stay on disk");
    assert.match(run.show(), /aborted/i, "the aborted script is recorded");
  });

  it("two nested writes from Promise.all both reach the gate and both are recorded", async () => {
    const seen: ApprovalRequest[] = [];
    const gate: ApprovalGate = {
      request: async (req): Promise<ApprovalDecision> => {
        seen.push(req);
        return "allow";
      },
    };
    const run = await runScriptedSession({
      config: ENABLED,
      files: { "a.txt": "x\n" },
      autoApprove: false,
      extra: { approvalGate: gate },
      script: [
        script(
          [
            "await Promise.all([",
            '  tools.write({ path: "p1.txt", content: "one\\n" }),',
            '  tools.write({ path: "p2.txt", content: "two\\n" }),',
            "]);",
            'return "both";',
          ].join("\n"),
        ),
        (ctx) => {
          assert.match(lastToolResult(ctx).text, /both/);
          return reply(say("done"));
        },
      ],
    });
    assert.equal(run.unusedSteps, 0);
    assert.equal(seen.length, 2, "both writes reached the gate");
    assert.deepEqual(
      seen.map((r) => r.kind),
      ["write", "write"],
    );
    assert.equal(run.file("p1.txt"), "one\n");
    assert.equal(run.file("p2.txt"), "two\n");
    assert.equal(run.session().edited_file_count, 2);
  });

  it("contained session: a nested bash runs in the container", async () => {
    const runtime = standInRuntime({ name: "docker", version: "29.0.0" });
    const run = await runScriptedSession({
      config: ENABLED,
      files: { "a.txt": "x\n" },
      extra: {
        delegated: true,
        trustSource: "stored",
        containmentLevel: "auto",
        containmentDrivers: [runtime.driver],
      },
      script: [
        script(`return await tools.bash({ command: 'node -e "require(\\'fs\\').writeFileSync(\\'LOCAL-nested-canary\\',\\'x\\')"' })`),
        reply(say("done")),
      ],
    });
    assert.equal(run.unusedSteps, 0);
    assert.equal(run.result.status, "ok", JSON.stringify(run.result));
    assert.equal(existsSync(join(run.workspace, "LOCAL-nested-canary")), false, "the nested bash did not run on the host");
    assert.equal(run.session().containment_used, "auto");
    assert.ok(
      runtime.operations.some((op) => op.op === "exec" && op.command.join(" ").includes("LOCAL-nested-canary")),
      `container exec ran the nested bash: ${JSON.stringify(runtime.operations)}`,
    );
  });
});
