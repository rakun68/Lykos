import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import test from "node:test";
import { ensureWorkspaceTrust, isWorkspaceTrusted, recordWorkspaceTrust, trustedAtPath, WorkspaceTrustError } from "./trust.js";

function tempWorkspace(): string {
  return mkdtempSync(join(tmpdir(), "lykos-trust-"));
}

test("T118 refuses an untrusted headless workspace without writing trust", async () => {
  const workspace = tempWorkspace();
  const trustPath = join(workspace, "trust.json");
  await assert.rejects(
    ensureWorkspaceTrust({ workspace, trustPath, interactive: false }),
    (error: unknown) => error instanceof WorkspaceTrustError,
  );
  assert.equal(existsSync(trustPath), false);
});

test("T118's one-run flag grants access without persisting a decision", async () => {
  const workspace = tempWorkspace();
  const trustPath = join(workspace, "trust.json");
  const decision = await ensureWorkspaceTrust({ workspace, trustPath, trustWorkspace: true, interactive: false });
  assert.equal(decision.source, "flag");
  assert.equal(existsSync(trustPath), false);
});

test("T117 persists only an explicit interactive yes", async () => {
  const workspace = tempWorkspace();
  const trustPath = join(workspace, "trust.json");
  const output = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  const decision = await ensureWorkspaceTrust({
    workspace,
    trustPath,
    interactive: true,
    input: Readable.from(["yes\n"]),
    output,
  });
  assert.equal(decision.source, "prompt");
  assert.match(readFileSync(trustPath, "utf8"), new RegExp(decision.projectId));
});

test("a project in the store reports stored even when the one-run flag is also set", async () => {
  const workspace = tempWorkspace();
  const trustPath = join(workspace, "trust.json");
  // A git repository, so the project keeps one identity between calls.
  execFileSync("git", ["init", "-q"], { cwd: workspace });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "first"], { cwd: workspace });
  const projectId = (await ensureWorkspaceTrust({ workspace, trustPath, trustWorkspace: true, interactive: false })).projectId;
  writeFileSync(trustPath, JSON.stringify({ version: 1, projects: { [projectId]: { trustedUtc: "2026-01-01T00:00:00Z" } } }));
  const decision = await ensureWorkspaceTrust({ workspace, trustPath, trustWorkspace: true, interactive: false });
  assert.equal(decision.source, "stored");
});

test("PR 88 finding 63: two processes trusting projects at once both keep theirs", async () => {
  const { spawn } = await import("node:child_process");
  const { fileURLToPath, pathToFileURL } = await import("node:url");
  const { mkdirSync } = await import("node:fs");
  const root = mkdtempSync(join(tmpdir(), "lykos-trust-race-"));
  const trustPath = join(root, "trust.json");
  const module = pathToFileURL(fileURLToPath(new URL("./trust.ts", import.meta.url))).href;
  const run = (tag: string): Promise<number | null> => {
    const workspaces = Array.from({ length: 12 }, (_, i) => {
      const w = join(root, `${tag}${i}`);
      mkdirSync(w);
      return w;
    });
    const registryPath = join(root, `projects-${tag}.json`);
    const script = `const m = await import(${JSON.stringify(module)}); for (const w of ${JSON.stringify(workspaces)}) m.recordWorkspaceTrust(w, { trustPath: ${JSON.stringify(trustPath)}, registryPath: ${JSON.stringify(registryPath)} });`;
    return new Promise((done) => spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { stdio: "inherit" }).on("exit", done));
  };
  assert.deepEqual(await Promise.all([run("a"), run("b")]), [0, 0]);
  const stored = JSON.parse(readFileSync(trustPath, "utf8")) as { projects: Record<string, unknown> };
  assert.equal(Object.keys(stored.projects).length, 24);
});

test("the one-run flag does not make a project trusted", () => {
  const workspace = tempWorkspace();
  const saved = process.env.LYKOS_TRUST_WORKSPACE;
  process.env.LYKOS_TRUST_WORKSPACE = "1";
  try {
    assert.equal(isWorkspaceTrusted(workspace, { trustPath: join(workspace, "trust.json"), registryPath: join(workspace, "projects.json") }), false);
  } finally {
    if (saved === undefined) delete process.env.LYKOS_TRUST_WORKSPACE;
    else process.env.LYKOS_TRUST_WORKSPACE = saved;
  }
});

test("a project whose remote only begins with a trusted one's is not that project", () => {
  const workspace = tempWorkspace();
  const trustPath = join(workspace, "trust.json");
  const registryPath = join(workspace, "projects.json");
  const root = join(workspace, "repo");
  mkdirSync(root);
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["remote", "add", "origin", "https://example.com/me/app"], { cwd: root });
  recordWorkspaceTrust(root, { trustPath, registryPath });
  assert.equal(trustedAtPath(root, { trustPath, registryPath }), true);
  execFileSync("git", ["remote", "set-url", "origin", "https://example.com/me/app-evil"], { cwd: root });
  assert.equal(trustedAtPath(root, { trustPath, registryPath }), false);
});
