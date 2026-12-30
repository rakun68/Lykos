import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectPathRules, containmentPathPlan, decidePath, isSecretPath, type PathContext } from "./path-rules.js";

const CTX: PathContext = { cwd: "/work/proj", home: "/home/u", extraDirs: [], outside: { read: "ask", write: "ask" } };

describe("decidePath: dot segments", () => {
  it("judges a path that climbs out of the directory by where it points", () => {
    assert.equal(decidePath("/work/proj/../../etc/passwd", "read", [], CTX).decision, "ask");
    assert.equal(decidePath("../outside.txt", "write", [], CTX).decision, "ask");
  });

  it("a deny rule still matches through dot segments", () => {
    const rules = [{ pattern: "~/.ssh/**", access: "read" as const, decision: "deny" as const, source: "global" }];
    assert.equal(decidePath("/work/proj/../../home/u/./.ssh/id_rsa", "read", rules, CTX).decision, "deny");
  });

  it("a path that climbs and comes back inside stays inside", () => {
    assert.equal(decidePath("/work/proj/src/../lib/a.ts", "read", [], CTX).decision, "allow");
  });
});

describe("T211 regressions", () => {
  it("credential store WAL/SHM/journal files are denied for read", () => {
    const rules = collectPathRules({}, false);
    const ctx: PathContext = { cwd: "/work/proj", home: "/home/u", extraDirs: ["/home/u"], outside: { read: "ask", write: "ask" } };
    for (const p of ["credentials.db-wal", "credentials.db-shm", "credentials.db-journal"]) {
      const v = decidePath(`/home/u/.lykos/${p}`, "read", rules, ctx);
      assert.equal(v.decision, "deny", `${p}: got ${v.decision}`);
    }
  });

  it("writing secrets inside a session worktree remains denied", () => {
    const rules = collectPathRules({}, false);
    const wt = "/home/u/.lykos/worktrees/proj/session1";
    const ctx: PathContext = { cwd: wt, home: "/home/u", extraDirs: [], outside: { read: "ask", write: "ask" } };
    const envRes = decidePath(`${wt}/.env`, "write", rules, ctx);
    assert.equal(envRes.decision, "deny");
    const rsaRes = decidePath(`${wt}/deploy/id_rsa`, "write", rules, ctx);
    assert.equal(rsaRes.decision, "deny");
  });

  it("Lykos memory writes do not ask", () => {
    const rules = collectPathRules({}, false);
    const ctx: PathContext = { cwd: "/work/proj", home: "/home/u", extraDirs: [], outside: { read: "ask", write: "ask" } };
    assert.equal(decidePath("/home/u/.lykos/memory/gotchas.md", "write", rules, ctx).decision, "allow");
    assert.equal(decidePath("/work/proj/.lykos/memory/gotchas.md", "write", rules, ctx).decision, "allow");
  });

  it("a user deny for .env.example reaches container shadow list without exception", () => {
    const ctx: PathContext = { cwd: "/work/proj", home: "/home/u", extraDirs: [], outside: { read: "ask", write: "ask" } };
    const rules = collectPathRules({ global: { read: { "*.env.example": "deny" } } }, true);
    assert.equal(decidePath("/work/proj/.env.example", "read", rules, ctx).decision, "deny");
    assert.ok(isSecretPath(containmentPathPlan(rules).secrets, "/work/proj/.env.example", ctx));
  });

  it("absolute user deny patterns inside workspace are included in container plan", () => {
    const ctx: PathContext = { cwd: "/work/proj", home: "/home/u", extraDirs: [], outside: { read: "ask", write: "ask" } };
    const rules = collectPathRules({ global: { read: { "/work/proj/secrets/**": "deny" } } }, true);
    assert.equal(decidePath("/work/proj/secrets/key.txt", "read", rules, ctx).decision, "deny");
    const plan = containmentPathPlan(rules);
    assert.ok(plan.secrets.length > 6);
  });

  // macOS's temp folder is /var/..., which is /private/var/...: a workspace reached through a link has two spellings.
  it("a path in the workspace's resolved spelling is inside it, and a relative deny still holds there", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "lykos-pathlink-")));
    try {
      mkdirSync(join(base, "real", "ws", "secrets"), { recursive: true });
      writeFileSync(join(base, "real", "ws", "a.txt"), "a");
      writeFileSync(join(base, "real", "ws", "secrets", "k.txt"), "k");
      symlinkSync(join(base, "real"), join(base, "link"), "junction");
      const ctx: PathContext = { cwd: join(base, "link", "ws"), home: join(base, "home"), extraDirs: [], outside: { read: "ask", write: "ask" } };
      const rules = collectPathRules({ global: { read: { "secrets/**": "deny" } } }, true);
      assert.equal(decidePath(join(base, "real", "ws", "a.txt"), "read", rules, ctx).decision, "allow");
      assert.equal(decidePath(join(base, "link", "ws", "a.txt"), "read", rules, ctx).decision, "allow");
      assert.equal(decidePath(join(base, "real", "ws", "secrets", "k.txt"), "read", rules, ctx).decision, "deny");
      assert.equal(decidePath(join(base, "real", "other.txt"), "read", rules, ctx).decision, "ask");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("containment and a user's glob deny", () => {
  const ctx: PathContext = { cwd: "/work/proj", home: "/home/u", extraDirs: [], outside: { read: "ask", write: "ask" } };
  // As the container sees it: the workspace is mounted at /work.
  const inside: PathContext = { ...ctx, cwd: "/work", home: "/home" };

  it("hides exactly what the host denies, whatever shape the user's deny has", () => {
    const files = [".env", ".env.example", "prod1.env.example", "secret.env.example", "docs/.env.example", "docs/a/x.env.example", "id_x.env.example", "src/a.ts"];
    const denies = ["*.unrelated", "*.example", "prod*.env.example", "secret*", "docs/", "docs/**", "docs/*.example", "**/docs/*.example", "*/*.example", "/work/proj/docs/*.example", "/etc/**", "~/other/**"];
    for (const deny of denies) {
      const rules = collectPathRules({ global: { read: { [deny]: "deny" } } }, true);
      const { secrets } = containmentPathPlan(rules, ctx);
      const hidden = files.filter((f) => isSecretPath(secrets, `/work/${f}`, inside));
      assert.deepEqual(hidden, files.filter((f) => decidePath(`/work/proj/${f}`, "read", rules, ctx).decision === "deny"), deny);
    }
  });

  it("keeps the shipped exception where nobody else denies the file", () => {
    const { secrets } = containmentPathPlan(collectPathRules({ global: { read: { "secret*": "deny" } } }, true), ctx);
    assert.equal(isSecretPath(secrets, "/work/.env.example", inside), false);
    assert.equal(isSecretPath(secrets, "/work/secret.env.example", inside), true);
  });
});
