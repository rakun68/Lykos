import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectPathRules, containmentPathPlan, decidePath, type PathContext } from "./path-rules.js";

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
    const plan = containmentPathPlan(rules);
    assert.ok(plan.secretPatterns.includes("*.env.example"));
    assert.ok(!plan.secretExceptions.includes("*.env.example"));
  });

  it("absolute user deny patterns inside workspace are included in container plan", () => {
    const ctx: PathContext = { cwd: "/work/proj", home: "/home/u", extraDirs: [], outside: { read: "ask", write: "ask" } };
    const rules = collectPathRules({ global: { read: { "/work/proj/secrets/**": "deny" } } }, true);
    assert.equal(decidePath("/work/proj/secrets/key.txt", "read", rules, ctx).decision, "deny");
    const plan = containmentPathPlan(rules);
    assert.ok(plan.secretPatterns.length > 6);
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
  it("keeps a file the user's glob denies secret, though a shipped exception names it", () => {
    const exceptions = (deny: string) => containmentPathPlan(collectPathRules({ global: { read: { [deny]: "deny" } } }, true)).secretExceptions;
    assert.ok(exceptions("*.unrelated").includes("*.env.example"));
    assert.ok(!exceptions("*.example").includes("*.env.example"));
  });

  it("does so in a project's own folder, for a glob that names folders too", () => {
    const ctx: PathContext = { cwd: "/work/proj", home: "/home/u", extraDirs: [], outside: { read: "ask", write: "ask" } };
    const exceptions = (deny: string) => containmentPathPlan(collectPathRules({ global: { read: { [deny]: "deny" } } }, true), ctx).secretExceptions;
    assert.ok(exceptions("**/*.unrelated").includes("*.env.example"));
    for (const outside of ["/etc/**", "~/other/**"]) assert.ok(exceptions(outside).includes("*.env.example"), outside);
    for (const deny of ["**/*.example", "docs/*.example", "/work/proj/docs/*.example", "**/secret/*.example", "*/*.example", "docs/*/*.example", "**/secret/.env.*", "docs/**", "~/**/*.example"].map((g) => g.replace("~/", "/work/"))) assert.ok(!exceptions(deny).includes("*.env.example"), deny);
  });
});
