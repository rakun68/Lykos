// The Harbor adapter (`bench/harbor/lykos_harbor.py`) against a real headless session: the adapter writes the config and
// starts the built Lykos through bash, a local endpoint plays the model, and the report comes back as tokens and an ATIF
// trajectory. Harbor itself is a stand-in with the few names the adapter imports, as its package is not a dependency.
//
// LYKOS_BENCH_INSTALL_TEST=<archive> also runs the adapter's own install of that archive (CI's `check` job does).
// Without it the checkout's build stands in for the installed one.

import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { it } from "node:test";
import { resolveHostBash } from "../process/host-bash.js";
import { BENCH_WEB_TOOLS } from "./swe-live.js";
import type { AtifTrajectory, BenchReport } from "./report.js";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ARCHIVE = process.env.LYKOS_BENCH_INSTALL_TEST;
const TASK = "Write hello to out.txt";

/** The adapter needs Python 3.12, as Harbor does. */
const PYTHON = ["python3", "python"].find((exe) => spawnSync(exe, ["-c", "import sys; sys.exit(sys.version_info < (3, 12))"], { windowsHide: true }).status === 0);
const bash = resolveHostBash();
const built = existsSync(join(REPO, "dist", "cli.js"));
const skip = PYTHON === undefined ? "no Python 3.12" : !built ? "not built: npm run build" : !bash.ok ? bash.message : process.platform === "win32" ? "Git Bash makes no symbolic link" : false;

const STAND_IN: Record<string, string> = {
  "pydantic/__init__.py": "def Field(default=..., description=None):\n    return default\n",
  "harbor/agents/capabilities.py": "class AgentCapabilities:\n    def __init__(self, **kw): self.__dict__.update(kw)\n",
  "harbor/agents/options.py": [
    "class InstalledAgentOptions:",
    "    def __init__(self, **kw):",
    "        names = {n for c in type(self).__mro__ for n in getattr(c, '__annotations__', {})}",
    "        assert set(kw) <= names, set(kw) - names",
    "        for n in names:",
    "            value = kw.get(n, getattr(type(self), n))",
    "            assert value is not ..., n + ' is required'",
    "            setattr(self, n, value)",
    "",
  ].join("\n"),
  "harbor/agents/installed/node_install.py": "def nvm_node_install_snippet(major):\n    return 'node --version'\n",
  "harbor/agents/installed/base.py": [
    "import logging, os, subprocess, tempfile",
    "from pathlib import Path, PurePosixPath",
    "def with_prompt_template(fn): return fn",
    "class BaseInstalledAgent:",
    "    def __init__(self, logs_dir, model_name, **kw):",
    "        self.logs_dir = Path(logs_dir)",
    "        self.environment_logs_dir = PurePosixPath(self.logs_dir.as_posix())",
    "        self.model_name = model_name",
    "        self.logger = logging.getLogger('stand-in')",
    "        self.options = type(self).options_model(**kw)",
    "    def _get_env(self, key): return os.environ.get(key)",
    "    async def ensure_system_dependencies(self, environment, names): pass",
    "    async def _upload_config_text(self, environment, *, content, remote_path, filename):",
    "        with tempfile.TemporaryDirectory() as d:",
    "            p = Path(d) / filename",
    "            p.write_text(content, encoding='utf-8', newline='')",
    "            await environment.upload_file(p, remote_path)",
    "    async def exec_as_agent(self, environment, command, env=None):",
    "        r = await environment.exec('set -o pipefail; ' + command, env=env)",
    "        assert r.returncode == 0, r.stdout + r.stderr",
    "",
  ].join("\n"),
  "harbor/environments/base.py": "class BaseEnvironment: pass\n",
  "harbor/models/agent/context.py": [
    "class ModelUsage:",
    "    def __init__(self, **kw): self.__dict__.update(kw)",
    "class AgentContext: pass",
    "",
  ].join("\n"),
};

const DRIVER = `
import asyncio, json, os, shutil, subprocess, sys
from lykos_harbor import Lykos
from harbor.models.agent.context import AgentContext
a = json.loads(sys.argv[1])
class Env:
    async def exec(self, command, env=None):
        return subprocess.run([a["bash"], "-c", command], cwd=a["cwd"], env={**os.environ, "HOME": a["home"], **(env or {})}, capture_output=True, text=True, encoding="utf-8", timeout=280)
    async def upload_file(self, source, target):
        shutil.copyfile(source, target)
async def main():
    agent, env, context = Lykos(a["logs"], a["model"], **a["options"]), Env(), AgentContext()
    if a["install"]:
        await agent.install(env)
    await agent.configure(env)
    await agent.run(a["task"], env, context)
    agent.populate_context_post_run(context)
    out = dict(context.__dict__)
    out["model_usage"] = {k: v.__dict__ for k, v in out.get("model_usage", {}).items()}
    print(json.dumps(out))
asyncio.run(main())
`;

async function body(req: IncomingMessage): Promise<string> {
  let text = "";
  for await (const chunk of req) text += String(chunk);
  return text;
}

it("the Harbor adapter configures and runs Lykos, and reports its tokens and trajectory", { skip, timeout: 300_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "lykos-harbor-"));
  const dir = (name: string): string => {
    const path = join(root, name);
    mkdirSync(path, { recursive: true });
    return path.replaceAll("\\", "/");
  };
  for (const [file, text] of Object.entries(STAND_IN)) {
    mkdirSync(dirname(join(root, "py", file)), { recursive: true });
    writeFileSync(join(root, "py", file), text);
  }
  writeFileSync(join(root, "driver.py"), DRIVER);
  const home = dir("home");
  const cwd = dir("task");
  const logs = dir("logs");
  if (ARCHIVE === undefined) symlinkSync(REPO, join(home, ".lykos-agent"), "junction");

  const requests: { auth: string | undefined; body: Record<string, unknown> }[] = [];
  const replies: Record<string, unknown>[] = [
    { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "echo hello > out.txt" }) } }] },
    { content: "Done." },
    { tool_calls: [{ index: 0, id: "c2", type: "function", function: { name: "tool_call", arguments: JSON.stringify({ name: "github", arguments: { op: "search_code", query: "answer" } }) } }] },
    { content: "Checked: out.txt holds hello." },
  ];
  const server = createServer((req, res) => {
    void body(req).then((text) => {
      requests.push({ auth: req.headers.authorization, body: JSON.parse(text) as Record<string, unknown> });
      const delta = replies[requests.length - 1] ?? { content: "Nothing more." };
      const chunk = (choice: Record<string, unknown>, extra = {}): string =>
        `data: ${JSON.stringify({ id: "r", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, ...choice }], ...extra })}\n\n`;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(chunk({ delta: { role: "assistant", ...delta }, finish_reason: null }));
      res.write(chunk({ delta: {}, finish_reason: "tool_calls" in delta ? "tool_calls" : "stop" }, { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_tokens_details: { cached_tokens: 40 } } }));
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;

  const env: NodeJS.ProcessEnv = { ...process.env, PYTHONPATH: [join(root, "py"), join(REPO, "bench", "harbor")].join(process.platform === "win32" ? ";" : ":"), PYTHONDONTWRITEBYTECODE: "1", LYKOS_BENCH_API_KEY: "test-key" };
  // The adapter's config decides.
  delete env.LYKOS_FINISH_CHECK;
  let stdout: string;
  try {
    ({ stdout } = await promisify(execFile)(
      PYTHON!,
      [
        join(root, "driver.py"),
        JSON.stringify({ bash: bash.ok ? bash.resolved.shell : "", home, cwd, logs, task: TASK, model: "gateway/vendor/m", install: ARCHIVE !== undefined, options: { endpoint, context_window: 1_000_000, ...(ARCHIVE !== undefined ? { package: ARCHIVE } : {}) } }),
      ],
      { env, windowsHide: true, maxBuffer: 1 << 26 },
    ));
  } finally {
    server.close();
  }

  assert.equal(readFileSync(join(cwd, "out.txt"), "utf8").trim(), "hello");
  // What the model was asked with: Lykos's own limit and effort, and the key that is in no file.
  const first = requests[0]!;
  assert.equal(first.auth, "Bearer test-key");
  assert.equal(first.body.model, "vendor/m");
  assert.equal(first.body.max_completion_tokens ?? first.body.max_tokens, 131_072);
  assert.equal(first.body.reasoning_effort, "max");
  assert.doesNotMatch(readFileSync(join(logs, "lykos", "config.yaml"), "utf8"), /test-key/);
  for (const name of BENCH_WEB_TOOLS) assert.match(readFileSync(join(logs, "lykos", "config.yaml"), "utf8"), new RegExp(`"${name}"`));
  // The finish check was sent, and `github` was refused through the transport.
  assert.equal(requests.length, 4);
  assert.match(JSON.stringify(requests[2]!.body.messages), /Before you finish, test your work against the task/);
  assert.match(JSON.stringify(requests[3]!.body.messages), /does not allow github/);

  const context = JSON.parse(stdout) as Record<string, unknown>;
  assert.equal(context.n_input_tokens, 400);
  assert.equal(context.n_cache_tokens, 160);
  assert.equal(context.n_output_tokens, 40);
  assert.equal(context.cost_usd, null, "a model with no known price has no cost");
  assert.deepEqual(Object.keys(context.model_usage as object), ["gateway/vendor/m"]);
  assert.deepEqual(context.metadata, { ended: true, subagents: 0, unpriced_calls: 4, network: { web_tool: 1 } });

  const report = JSON.parse(readFileSync(join(logs, "report.json"), "utf8")) as BenchReport;
  assert.equal(report.network[0]?.state, "error");
  const trajectory = JSON.parse(readFileSync(join(logs, "trajectory.json"), "utf8")) as AtifTrajectory;
  assert.deepEqual(trajectory.steps.map((s) => s.source), ["user", "agent", "agent", "user", "agent", "agent"]);
  assert.deepEqual(readdirSync(cwd), ["out.txt"], "a grader finds nothing of Lykos's in the task's folder");
});
