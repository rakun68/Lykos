// The OS sandbox: when containment picks it, and what it stops on a machine that has it (ADR-0071).

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, describe, it } from "node:test";
import { localExecutor, type ProjectExecutor } from "../tools/executor.js";
import { startContainment, type Containment } from "./containment.js";
import type { ContainerRuntimeDriver } from "./runtime.js";
import { osSandbox, probeSandbox, reachable, unsupportedReason, type SandboxDriver, type SandboxSpec } from "./sandbox.js";

const roots: string[] = [];
function folder(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lykos-sbx-test-")));
  roots.push(dir);
  return dir;
}
after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const absent = { name: "podman", probe: async () => ({ available: false, reason: "not installed" }) } as unknown as ContainerRuntimeDriver;

function standIn(seen: SandboxSpec[]): SandboxDriver {
  return { start: async (spec) => (seen.push(spec), { version: "1", executor: localExecutor, over: (base) => base, dispose: async () => {} }) };
}

// Before the first suite: `--test-force-exit` ends the file once the suites it knows are done.
const probe = await probeSandbox(tmpdir());
// CI sets this where the sandbox must work, so that a broken one is a failure and not a skip.
if (process.env.LYKOS_REQUIRE_SANDBOX === "1" && !probe.available) throw new Error(`the OS sandbox does not work here: ${probe.reason}`);

describe("containment picks the OS sandbox", () => {
  it("under auto when no container runtime answers, and records it", async () => {
    const seen: SandboxSpec[] = [];
    const workspace = folder();
    writeFileSync(join(workspace, ".env"), "KEY=1");
    const c = await startContainment({ workspace, config: { level: "required", env_allowlist: ["KEEP"] }, hostEnv: { KEEP: "a", DROP: "b" }, drivers: [absent], sandbox: standIn(seen) });
    assert.deepEqual(c.record, { requested: "required", used: "required", runtime: "sandbox", runtimeVersion: "1", network: "open", mount: "rw" });
    assert.deepEqual(seen[0]?.env, { KEEP: "a" });
    assert.ok(seen[0]?.denyRead.includes(join(workspace, ".env")));
    await startContainment({ workspace: homedir(), config: { level: "auto" }, plan: { secrets: [], protectedDirs: [] }, drivers: [absent], sandbox: standIn(seen) });
    assert.ok(seen[1]?.denyRead.some((p) => p.replaceAll("\\", "/").endsWith("/.ssh")), "also where the workspace is the home folder");
    assert.ok(seen[0]?.denyRead.some((p) => p.replaceAll("\\", "/").endsWith("/.ssh")), JSON.stringify(seen[0]?.denyRead));
    assert.ok(seen[0]?.denyRead.some((p) => p.endsWith("seal-keys")));
    assert.ok(seen[0]?.denyWrite.includes(join(workspace, ".git")));
  });

  it("never for a named container runtime or a config with an image", async () => {
    const seen: SandboxSpec[] = [];
    await assert.rejects(startContainment({ workspace: folder(), config: { level: "required", runtime: "podman" }, drivers: [absent], sandbox: standIn(seen) }), /no container runtime or OS sandbox/);
    await assert.rejects(startContainment({ workspace: folder(), config: { level: "required", image: "x:1" }, drivers: [absent], sandbox: standIn(seen) }), /containment\.image needs a container/);
    await assert.rejects(startContainment({ workspace: folder(), config: { level: "required", global_image: "x:1" }, drivers: [absent], sandbox: standIn(seen) }), /containment\.image needs a container/);
    assert.equal(seen.length, 0);
  });

  it("falls back to this machine under auto, with the sandbox's reason in the notice", async () => {
    const sandbox: SandboxDriver = { start: async () => Promise.reject(new Error("bwrap is missing")) };
    const c = await startContainment({ workspace: folder(), config: { level: "auto" }, drivers: [absent], sandbox });
    assert.equal(c.record.used, "off");
    assert.match(c.notice ?? "", /sandbox: bwrap is missing/);
  });

  it("refuses this machine's own addresses, and no other", () => {
    for (const host of ["127.0.0.1", "127.9.9.9", "0.0.0.0", "169.254.169.254", "::1", "[::1]", "::ffff:127.0.0.1", "fe80::1"]) assert.equal(reachable(host), false, host);
    for (const host of ["1.1.1.1", "192.168.1.5", "example.com", "2606:4700::1111"]) assert.equal(reachable(host), true, host);
  });

  it("says why a platform has none", () => {
    assert.match(unsupportedReason("win32", "x64") ?? "", /WSL2/);
    assert.match(unsupportedReason("linux", "ia32") ?? "", /ia32/);
    assert.equal(unsupportedReason("linux", "x64"), undefined);
    assert.equal(unsupportedReason("darwin", "arm64"), undefined);
  });
});

describe("live OS sandbox", { skip: probe.available ? false : probe.reason, timeout: 120_000 }, () => {
  const open: Containment[] = [];
  // One process has one network setting at a time, so no test leaves a sandbox open.
  afterEach(async () => {
    for (const c of open.splice(0)) await c.dispose();
  });

  async function start(workspace: string, config: { network?: "open" | "none" } = {}, mount: "ro" | "rw" = "rw"): Promise<Containment> {
    const c = await startContainment({ workspace, mount, config: { level: "required", runtime: "sandbox", ...config } });
    open.push(c);
    return c;
  }
  async function bash(executor: ProjectExecutor, cwd: string, command: string, opts: { timeout?: number; env?: NodeJS.ProcessEnv } = {}): Promise<{ exitCode: number | null; output: string }> {
    let output = "";
    const { exitCode } = await executor.shellOperations("bash").exec(command, cwd, { onData: (d) => (output += d.toString("utf8")), ...opts });
    return { exitCode, output };
  }

  it("writes in the workspace and its own home, and nowhere else", async () => {
    const workspace = folder();
    const outside = folder();
    const c = await start(workspace);
    const run = await bash(c.executor, workspace, `echo a > in.txt && echo b > "$HOME/h" && echo c > "$TMPDIR/t" && echo ok; echo no > '${outside}/out.txt'`);
    assert.match(run.output, /^ok$/m);
    assert.notEqual(run.exitCode, 0);
    assert.equal(readFileSync(join(workspace, "in.txt"), "utf8"), "a\n");
    assert.equal(existsSync(join(outside, "out.txt")), false);
    const home = (await bash(c.executor, workspace, 'printf %s "$HOME"')).output;
    assert.notEqual(home, homedir());
    await c.dispose();
    assert.equal(existsSync(home), false, "its home goes with it");
  });

  it("hides secrets in the workspace and the person's keys, and protects .git and .lykos", async () => {
    const workspace = folder();
    writeFileSync(join(workspace, ".env"), "KEY=hidden-4471");
    writeFileSync(join(workspace, "plain"), "seen");
    mkdirSync(join(workspace, ".git"));
    writeFileSync(join(workspace, ".git", "config"), "original");
    const key = join(homedir(), ".ssh", "lykos-sandbox-test");
    const madeSsh = mkdirSync(join(homedir(), ".ssh"), { recursive: true });
    writeFileSync(key, "private-4471");
    try {
      const c = await start(workspace);
      const run = await bash(c.executor, workspace, `cat plain; cat .env '${key}'; echo x > .git/config; mkdir -p .lykos && echo x > .lykos/config.yaml; true`);
      assert.match(run.output, /seen/);
      assert.doesNotMatch(run.output, /4471/);
      assert.equal(readFileSync(join(workspace, ".git", "config"), "utf8"), "original");
      assert.equal(existsSync(join(workspace, ".lykos", "config.yaml")), false);
      await c.dispose();
      assert.equal(existsSync(join(workspace, ".lykos")), false, "nothing is left behind in the workspace");
    } finally {
      rmSync(key);
      if (madeSsh !== undefined) rmSync(madeSsh, { recursive: true });
    }
  });

  it("keeps the folders the library leaves writable for everyone read-only", async () => {
    const shared = "/tmp/claude";
    const made = mkdirSync(shared, { recursive: true });
    const workspace = folder();
    const c = await start(workspace);
    const name = `lykos-${process.pid}`;
    try {
      await bash(c.executor, workspace, `echo x > ${shared}/${name}; mkdir -p '${homedir()}/.npm/_logs' && echo x > '${homedir()}/.npm/_logs/${name}'`);
      assert.equal(existsSync(join(shared, name)), false);
      assert.equal(existsSync(join(homedir(), ".npm/_logs", name)), false);
    } finally {
      if (made !== undefined) rmSync(made, { recursive: true });
    }
  });

  it("a SIGKILL after a SIGTERM the command ignores still ends it, and nothing starts after dispose", async () => {
    const workspace = folder();
    const c = await start(workspace);
    const child = c.executor.spawn("bash", ["-c", "trap '' TERM; echo up; while :; do sleep 0.2; done"], { cwd: workspace });
    await new Promise((done) => child.stdout?.once("data", done));
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), 300);
    await new Promise((done) => child.once("close", done));
    await c.dispose();
    assert.throws(() => c.executor.spawn("true", [], { cwd: workspace }), /has ended/);
  });

  it("a read-only mount writes nothing in the workspace", async () => {
    const workspace = folder();
    const c = await start(workspace, {}, "ro");
    assert.notEqual((await bash(c.executor, workspace, "echo a > x")).exitCode, 0);
    assert.equal(existsSync(join(workspace, "x")), false);
  });

  it("network none reaches nothing, and a second sandbox that wants it open is refused meanwhile", async () => {
    const server = createServer((_req, res) => res.end("reached-4471")).listen(0, "127.0.0.1");
    await new Promise((done) => server.once("listening", done));
    const { port } = server.address() as { port: number };
    const url = `http://127.0.0.1:${port}/`;
    try {
      assert.equal(await (await fetch(url)).text(), "reached-4471");
      const workspace = folder();
      const c = await start(workspace, { network: "none" });
      const get = `for (const u of ["${url}", "https://registry.npmjs.org/"]) await fetch(u, { signal: AbortSignal.timeout(5000) }).then((r) => r.text()).then(() => console.log("REACHED"), () => console.log("blocked"))`;
      const run = await bash(c.executor, workspace, `'${process.execPath}' --input-type=module -e '${get}'`);
      assert.deepEqual(run.output.trim().split("\n"), ["blocked", "blocked"]);
      await assert.rejects(start(folder(), { network: "open" }), /already runs sandboxed commands/);
      await c.dispose();
    } finally {
      server.close();
    }
  });

  it("network open reaches the internet through the proxy", async () => {
    const workspace = folder();
    const c = await start(workspace);
    const run = await bash(c.executor, workspace, "curl -sS -o /dev/null -w '%{http_code}' https://registry.npmjs.org/");
    assert.match(run.output, /200$/);
  });

  it("network open does not reach a server of this machine", { skip: process.platform === "darwin" ? "macOS has no network namespace (ADR-0071)" : false }, async () => {
    const server = createServer((_req, res) => res.end("reached-4471")).listen(0, "127.0.0.1");
    await new Promise((done) => server.once("listening", done));
    const { port } = server.address() as { port: number };
    try {
      const workspace = folder();
      const c = await start(workspace);
      for (const noProxy of ["", "--noproxy '*'"]) {
        const run = await bash(c.executor, workspace, `NO_PROXY= no_proxy= curl -sS -m 5 ${noProxy} http://127.0.0.1:${port}/`);
        assert.doesNotMatch(run.output, /reached-4471/);
      }
    } finally {
      server.close();
    }
  });

  it("leaves SIGINT and SIGTERM to Lykos", async () => {
    const before = (["SIGINT", "SIGTERM"] as const).map((s) => process.listenerCount(s));
    await start(folder());
    assert.deepEqual((["SIGINT", "SIGTERM"] as const).map((s) => process.listenerCount(s)), before);
  });

  it("dispose ends what still runs, and a command that is only starting", async () => {
    const workspace = folder();
    const c = await start(workspace);
    const running = c.executor.spawn("bash", ["-c", "echo up; sleep 3; echo late > late.txt"], { cwd: workspace });
    await new Promise((done) => running.stdout?.once("data", done));
    const starting = c.executor.spawn("bash", ["-c", "echo late > starting.txt"], { cwd: workspace });
    const ended = Promise.all([running, starting].map((child) => new Promise((done) => child.once("close", done))));
    await c.dispose();
    await ended;
    await new Promise((done) => setTimeout(done, 3200));
    assert.equal(existsSync(join(workspace, "late.txt")), false);
    assert.equal(existsSync(join(workspace, "starting.txt")), false);
  });

  it("gives a command the allowed environment and its caller's, not this process's", async () => {
    process.env.LYKOS_SBX_SECRET = "leak-4471";
    try {
      const workspace = folder();
      const c = await start(workspace);
      const run = await bash(c.executor, workspace, "env", { env: { ...process.env, FROM_CALLER: "yes" } });
      assert.match(run.output, /^FROM_CALLER=yes$/m);
      assert.doesNotMatch(run.output, /leak-4471/);
    } finally {
      delete process.env.LYKOS_SBX_SECRET;
    }
  });

  it("keeps argument quoting, standard input and the exit code", async () => {
    const workspace = folder();
    const { executor } = await start(workspace);
    const child = executor.spawn("bash", ["-c", 'cat; printf "<%s>" "$@"; exit 7', "x", "a b", "it's $HOME", "`id`"], { cwd: workspace });
    let out = "";
    child.stdout?.on("data", (d: Buffer) => (out += d.toString()));
    child.stdin?.end("in;");
    const code = await new Promise((done) => child.once("close", done));
    assert.equal(out, "in;<a b><it's $HOME><`id`>");
    assert.equal(code, 7);
  });

  it("a timeout kills the whole tree", async () => {
    const workspace = folder();
    const { executor } = await start(workspace);
    await assert.rejects(bash(executor, workspace, "(sleep 3; echo late > late.txt) & sleep 30", { timeout: 1 }), /timeout:1/);
    await new Promise((done) => setTimeout(done, 3500));
    assert.equal(existsSync(join(workspace, "late.txt")), false);
  });

  it("runs its processes through the executor it is given", async () => {
    const workspace = folder();
    const c = await start(workspace);
    let started = 0;
    const counted: ProjectExecutor = { ...localExecutor, spawn: (...args) => (started++, localExecutor.spawn(...args)) };
    assert.equal((await bash(c.over!(counted), workspace, "exit 3")).exitCode, 3);
    assert.equal(started, 1);
  });

  it("starts again after the last one ended", async () => {
    for (const network of ["none", "open"] as const) {
      await (await osSandbox.start({ workspace: folder(), mount: "rw", network, denyRead: [], denyWrite: [], env: {} })).dispose();
    }
  });
});
