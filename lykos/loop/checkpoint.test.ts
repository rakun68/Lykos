import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  CHECKPOINT_REF,
  checkpointsForSession,
  createCheckpoint,
  findCheckpointByHash,
  type GitRunner,
  isGitRepo,
  listCheckpoints,
  renderCheckpointList,
  renderRestore,
  restoreCheckpoint,
  restoreCheckpointByHash,
  spawnGit,
} from "./checkpoint.js";

/**
 * A real repository. Checkpointing is git plumbing and nothing else, so
 * mocking git would only test that the argument strings have not changed —
 * these assert the four properties the module exists to guarantee, against
 * the real thing.
 */
function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "lykos-ckpt-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  git("init", "-q", ".");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "test");
  // Isolate from the machine's global git config: with core.autocrlf=true a
  // restore rewrites LF to CRLF on checkout, which is git behaving normally
  // and would make these assertions test the developer's settings.
  git("config", "core.autocrlf", "false");
  writeFileSync(join(dir, "a.txt"), "original\n");
  writeFileSync(join(dir, ".gitignore"), "ignored.txt\n");
  git("add", "-A");
  git("commit", "-qm", "init");
  return dir;
}

const status = (dir: string) => execFileSync("git", ["status", "--short"], { cwd: dir, encoding: "utf8" });
const head = (dir: string) => execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();

describe("createCheckpoint", () => {
  it("leaves HEAD, the branch and the user's index exactly as they were", () => {
    const dir = repo();
    try {
      // A half-staged change: the state destroying which would be unforgivable.
      writeFileSync(join(dir, "staged.txt"), "staged\n");
      execFileSync("git", ["add", "staged.txt"], { cwd: dir });
      writeFileSync(join(dir, "loose.txt"), "loose\n");
      const beforeStatus = status(dir);
      const beforeHead = head(dir);

      const result = createCheckpoint({ cwd: dir }, "turn 1");
      assert.equal(result.status, "created");

      assert.equal(status(dir), beforeStatus, "git status must be byte-identical after a checkpoint");
      assert.equal(head(dir), beforeHead, "HEAD must not move");
      const branches = execFileSync("git", ["log", "--oneline"], { cwd: dir, encoding: "utf8" });
      assert.equal(branches.trim().split("\n").length, 1, "the branch must gain no commits");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("takes no second checkpoint when nothing changed", () => {
    const dir = repo();
    try {
      assert.equal(createCheckpoint({ cwd: dir }, "turn 1").status, "created");
      assert.equal(createCheckpoint({ cwd: dir }, "turn 2").status, "unchanged");
      assert.equal(listCheckpoints({ cwd: dir }).length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("chains checkpoints so the history is walkable", () => {
    const dir = repo();
    try {
      createCheckpoint({ cwd: dir }, "turn 1");
      writeFileSync(join(dir, "a.txt"), "changed\n");
      createCheckpoint({ cwd: dir }, "turn 2");
      const entries = listCheckpoints({ cwd: dir });
      assert.equal(entries.length, 2);
      assert.equal(entries[0]!.label, "turn 2", "0 is the most recent");
      assert.equal(entries[1]!.label, "turn 1");
      assert.match(entries[0]!.at, /^\d{4}-\d{2}-\d{2}T/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("respects .gitignore, so a checkpoint never swallows the ledger or node_modules", () => {
    const dir = repo();
    try {
      writeFileSync(join(dir, "ignored.txt"), "secret\n");
      const result = createCheckpoint({ cwd: dir }, "turn 1");
      assert.equal(result.status, "created");
      const files = execFileSync("git", ["ls-tree", "-r", "--name-only", CHECKPOINT_REF], {
        cwd: dir,
        encoding: "utf8",
      });
      assert.ok(!files.includes("ignored.txt"), `checkpoint contained an ignored file: ${files}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("works in a repo with no configured identity, and never borrows the user's", () => {
    const dir = repo();
    try {
      execFileSync("git", ["config", "--unset", "user.email"], { cwd: dir });
      execFileSync("git", ["config", "--unset", "user.name"], { cwd: dir });
      const result = createCheckpoint({ cwd: dir }, "turn 1");
      assert.equal(result.status, "created");
      const author = execFileSync("git", ["log", "-1", "--format=%an <%ae>", CHECKPOINT_REF], {
        cwd: dir,
        encoding: "utf8",
      }).trim();
      assert.equal(author, "lykos <lykos@localhost>");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips quietly outside a git repository", () => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-nogit-"));
    try {
      assert.equal(isGitRepo({ cwd: dir }), false);
      const result = createCheckpoint({ cwd: dir }, "turn 1");
      assert.equal(result.status, "skipped");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Lykos's runtime state is never checkpointed or restored", () => {
  /** A repository whose .gitignore says nothing of `.lykos/`, as one `lykos init` never ran in. */
  function withRuntimeState(dir: string): { transcript: string; ledger: string; config: string } {
    const sessionDir = join(dir, ".lykos", "sessions", "s1");
    mkdirSync(sessionDir, { recursive: true });
    const transcript = join(sessionDir, "transcript.jsonl");
    const ledger = join(dir, ".lykos", "ledger.db");
    const config = join(dir, ".lykos", "config.yaml");
    writeFileSync(transcript, '{"turn_index":0}\n');
    writeFileSync(ledger, "ledger v1");
    writeFileSync(config, "model: a\n");
    return { transcript, ledger, config };
  }

  it("leaves the transcripts and the ledger out of a checkpoint, and keeps the project's config", () => {
    const dir = repo();
    try {
      withRuntimeState(dir);
      assert.equal(createCheckpoint({ cwd: dir }, "turn 1").status, "created");
      const files = execFileSync("git", ["ls-tree", "-r", "--name-only", CHECKPOINT_REF], { cwd: dir, encoding: "utf8" });
      assert.ok(!files.includes(".lykos/sessions/"), `checkpoint holds a transcript: ${files}`);
      assert.ok(!files.includes(".lykos/ledger.db"), `checkpoint holds the ledger: ${files}`);
      assert.ok(files.includes(".lykos/config.yaml"), `checkpoint lost the config: ${files}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a restore writes no runtime state back, even from a checkpoint that holds it", () => {
    const dir = repo();
    try {
      const { transcript, ledger } = withRuntimeState(dir);
      // A checkpoint written before runtime state was excluded: `add -A` took everything.
      const index = { ...process.env, GIT_INDEX_FILE: join(dir, ".git", "old-index") };
      execFileSync("git", ["add", "-A"], { cwd: dir, env: index });
      const tree = execFileSync("git", ["write-tree"], { cwd: dir, env: index, encoding: "utf8" }).trim();
      const commit = execFileSync("git", ["commit-tree", tree, "-m", "old turn"], { cwd: dir, encoding: "utf8" }).trim();
      execFileSync("git", ["update-ref", CHECKPOINT_REF, commit], { cwd: dir });

      writeFileSync(join(dir, "a.txt"), "changed\n");
      writeFileSync(transcript, '{"turn_index":0}\n{"turn_index":1}\n');
      writeFileSync(ledger, "ledger v2");

      const result = restoreCheckpointByHash({ cwd: dir }, commit.slice(0, 8));
      assert.equal(result.status, "restored");
      assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "original\n");
      assert.equal(readFileSync(transcript, "utf8"), '{"turn_index":0}\n{"turn_index":1}\n', "the transcript was rewound");
      assert.equal(readFileSync(ledger, "utf8"), "ledger v2", "the ledger was rewound");
      assert.deepEqual((result as { extras: string[] }).extras, [], "runtime state is not an extra");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("two sessions in one repository", () => {
  it("records its own files when the other stages between its add and its write-tree", () => {
    const dir = repo();
    try {
      let raced = false;
      const git: GitRunner = (args, cwd, env) => {
        if (args[0] === "write-tree" && !raced) {
          raced = true;
          writeFileSync(join(dir, "a.txt"), "later\n");
          assert.equal(createCheckpoint({ cwd: dir }, "the other session").status, "created");
        }
        return spawnGit(args, cwd, env);
      };
      writeFileSync(join(dir, "a.txt"), "mine\n");
      const mine = createCheckpoint({ cwd: dir, git }, "this session");
      assert.ok(mine.status === "created");
      assert.equal(execFileSync("git", ["show", `${mine.commit}:a.txt`], { cwd: dir, encoding: "utf8" }), "mine\n");
      assert.deepEqual(readdirSync(join(dir, ".git")).filter((f) => f.startsWith("lykos-checkpoint-index")), ["lykos-checkpoint-index"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps both checkpoints when the ref moves between the read and the write", () => {
    const dir = repo();
    try {
      let raced = false;
      const git: GitRunner = (args, cwd, env) => {
        if (args[0] === "update-ref" && !raced) {
          raced = true;
          writeFileSync(join(dir, "other.txt"), "other\n");
          assert.equal(createCheckpoint({ cwd: dir }, "the other session").status, "created");
        }
        return spawnGit(args, cwd, env);
      };
      writeFileSync(join(dir, "a.txt"), "mine\n");
      assert.equal(createCheckpoint({ cwd: dir, git }, "this session").status, "created");
      assert.deepEqual(listCheckpoints({ cwd: dir }).map((c) => c.label), ["this session", "the other session"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("restoreCheckpoint", () => {
  it("restores nothing when the current files cannot be saved first", () => {
    const dir = repo();
    try {
      createCheckpoint({ cwd: dir }, "one");
      writeFileSync(join(dir, "a.txt"), "unsaved work\n");
      const git: GitRunner = (args, cwd, env) =>
        args[0] === "write-tree" ? { ok: false, stdout: "", stderr: "disk full" } : spawnGit(args, cwd, env);
      const result = restoreCheckpoint({ cwd: dir, git }, 0);
      assert.equal(result.status, "error");
      assert.match((result as { message: string }).message, /could not be saved first.*disk full/);
      assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "unsaved work\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("puts back a modified file and a deleted one", () => {
    const dir = repo();
    try {
      writeFileSync(join(dir, "b.txt"), "b\n");
      createCheckpoint({ cwd: dir }, "good state");
      writeFileSync(join(dir, "a.txt"), "RUINED\n");
      unlinkSync(join(dir, "b.txt"));

      const result = restoreCheckpoint({ cwd: dir }, 0);
      assert.equal(result.status, "restored");
      assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "original\n");
      assert.equal(readFileSync(join(dir, "b.txt"), "utf8"), "b\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("restores the whole repository when the session runs in a subfolder", () => {
    const dir = repo();
    const cwd = join(dir, "app");
    const transcript = join(cwd, ".lykos", "sessions", "s.jsonl");
    try {
      mkdirSync(join(cwd, ".lykos", "sessions"), { recursive: true });
      mkdirSync(join(dir, "lib"));
      writeFileSync(join(cwd, "main.ts"), "v1\n");
      writeFileSync(join(dir, "lib", "é.ts"), "v1\n");
      writeFileSync(transcript, "turn 1\n");
      createCheckpoint({ cwd }, "turn 1");
      writeFileSync(join(cwd, "main.ts"), "v2\n");
      writeFileSync(join(dir, "lib", "é.ts"), "v2\n");
      writeFileSync(join(dir, "lib", "ü.ts"), "new\n");
      writeFileSync(transcript, "turn 1\nturn 2\n");

      const result = restoreCheckpoint({ cwd }, 0);
      assert.equal(result.status, "restored");
      assert.equal(readFileSync(join(cwd, "main.ts"), "utf8"), "v1\n");
      assert.equal(readFileSync(join(dir, "lib", "é.ts"), "utf8"), "v1\n", "a file outside the subfolder is restored too");
      assert.equal(readFileSync(transcript, "utf8"), "turn 1\nturn 2\n", "the session's own transcript is not");
      assert.deepEqual((result as { extras: string[] }).extras, ["../lib/ü.ts"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("NEVER deletes a file created since the checkpoint — it reports it", () => {
    const dir = repo();
    try {
      createCheckpoint({ cwd: dir }, "good state");
      writeFileSync(join(dir, "written-by-hand.txt"), "mine\n");

      const result = restoreCheckpoint({ cwd: dir }, 0);
      assert.equal(result.status, "restored");
      assert.ok(
        readFileSync(join(dir, "written-by-hand.txt"), "utf8"),
        "a rewind must not delete a file the human may have written",
      );
      assert.deepEqual((result as { extras: string[] }).extras, ["written-by-hand.txt"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never reports an ignored file as an extra to delete", () => {
    const dir = repo();
    try {
      createCheckpoint({ cwd: dir }, "good state");
      writeFileSync(join(dir, "ignored.txt"), "build output\n");
      const result = restoreCheckpoint({ cwd: dir }, 0);
      assert.deepEqual((result as { extras: string[] }).extras, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("checkpoints the current state first, so a rewind is undoable", () => {
    const dir = repo();
    try {
      createCheckpoint({ cwd: dir }, "state one");
      writeFileSync(join(dir, "a.txt"), "state two\n");

      const result = restoreCheckpoint({ cwd: dir }, 0);
      assert.equal(result.status, "restored");
      assert.ok((result as { safetyCommit?: string }).safetyCommit, "the pre-rewind state must be saved");
      assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "original\n");

      // And rewinding to that safety checkpoint gets state two back.
      const back = restoreCheckpoint({ cwd: dir }, 0);
      assert.equal(back.status, "restored");
      assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "state two\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a checkpoint that does not exist, and says how many there are", () => {
    const dir = repo();
    try {
      createCheckpoint({ cwd: dir }, "only one");
      const result = restoreCheckpoint({ cwd: dir }, 7);
      assert.equal(result.status, "error");
      assert.match((result as { message: string }).message, /no checkpoint 7; there are 1/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reaches a checkpoint past the listing's default page of 50 (D14)", () => {
    // A ref with 60 checkpoints. Faked, because making 60 real ones costs
    // seconds of git and the property is about how far the lookup reads.
    const total = 60;
    const git = (args: string[]) => {
      if (args[0] === "rev-parse") return { ok: true, stdout: "/repo/.git", stderr: "" };
      if (args[0] === "log") {
        const max = Number(args.find((a) => a.startsWith("--max-count="))?.split("=")[1] ?? total);
        // T146: one record per commit, `%B` body, ended by \x1e.
        const lines = Array.from({ length: Math.min(max, total) }, (_, i) => `c${i}\x1f2026-09-26T00:00:00Z\x1fturn ${i}\n\x1e`);
        return { ok: true, stdout: lines.join("\n").trim(), stderr: "" };
      }
      return { ok: true, stdout: "", stderr: "" };
    };
    const result = restoreCheckpoint({ cwd: "/repo", git }, 55);
    assert.equal(result.status, "restored");
    assert.equal((result as { commit: string }).commit, "c55");

    const beyond = restoreCheckpoint({ cwd: "/repo", git }, 75);
    assert.equal(beyond.status, "error");
    assert.match((beyond as { message: string }).message, /no checkpoint 75; there are 60/);
  });

  it("says what to do when there are no checkpoints at all", () => {
    const dir = repo();
    try {
      const result = restoreCheckpoint({ cwd: dir }, 0);
      assert.equal(result.status, "error");
      assert.match((result as { message: string }).message, /no checkpoints yet/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("rendering", () => {
  it("tells the user how to undo the rewind they just did", () => {
    const text = renderRestore({
      status: "restored",
      commit: "abcdef1234567890",
      label: "turn 3",
      extras: [],
      safetyCommit: "1234567890abcdef",
    });
    assert.match(text, /restored the working tree to abcdef12/);
    assert.match(text, /undoable with `lykos rewind 12345678`/);
  });

  it("lists extras and refuses to pretend it removed them", () => {
    const text = renderRestore({
      status: "restored",
      commit: "abcdef1234567890",
      label: "turn 3",
      extras: ["new.txt"],
      safetyCommit: undefined,
    });
    assert.match(text, /were NOT deleted/);
    assert.match(text, /new\.txt/);
  });

  it("explains where checkpoints come from when there are none", () => {
    assert.match(renderCheckpointList([]), /taken at the start of each turn/);
  });
});

describe("T165: finding a checkpoint by hash", () => {
  const RS = "\x1e";
  const FS = "\x1f";
  const commits = ["abcd1111" + "0".repeat(32), "abcd2222" + "0".repeat(32), "12345678" + "0".repeat(32)];
  const git: GitRunner = (args) =>
    args[0] === "log"
      ? { ok: true, stdout: commits.map((c, i) => `${c}${FS}2026-09-29T00:00:0${i}Z${FS}turn ${i}\n${RS}`).join(""), stderr: "" }
      : { ok: false, stdout: "", stderr: "unexpected" };
  const deps = { cwd: ".", git };

  it("finds the one checkpoint an unambiguous prefix names, in any case", () => {
    const found = findCheckpointByHash(deps, "ABCD2");
    assert.ok("entry" in found);
    assert.equal(found.entry.commit, commits[1]);
    assert.equal(found.entry.index, 1);
  });

  it("refuses an ambiguous prefix and names what it matched", () => {
    const found = findCheckpointByHash(deps, "abcd");
    assert.ok("error" in found);
    assert.match(found.error, /ambiguous: it names 2 checkpoints \(abcd1111, abcd2222\)/);
  });

  it("refuses an unknown prefix, and one too short to be a hash", () => {
    const unknown = findCheckpointByHash(deps, "ffff");
    assert.ok("error" in unknown);
    assert.match(unknown.error, /no checkpoint ffff/);
    const short = findCheckpointByHash(deps, "abc");
    assert.ok("error" in short);
    assert.match(short.error, /at least 4 hex characters/);
  });
});

describe("checkpoints of linked worktrees", () => {
  it("numbers and restores only this worktree's, and names another's by its hash alone", () => {
    const dir = repo();
    const other = join(dir, "..", `${dir.split(/[\\/]/).at(-1)}-linked`);
    try {
      execFileSync("git", ["worktree", "add", "-q", other, "-b", "side"], { cwd: dir, stdio: "ignore" });
      createCheckpoint({ cwd: dir, session: () => "s-main" }, "main turn");
      // The same tree, in the other worktree: a checkpoint of its own.
      assert.equal(createCheckpoint({ cwd: other, session: () => "s-side" }, "side turn 1").status, "created");
      assert.equal(createCheckpoint({ cwd: other, session: () => "s-side" }, "side turn 1 again").status, "unchanged");
      for (let i = 2; i < 8; i++) {
        writeFileSync(join(other, "a.txt"), `side ${i}\n`);
        createCheckpoint({ cwd: other, session: () => "s-side" }, `side turn ${i}`);
      }
      assert.deepEqual(listCheckpoints({ cwd: dir }, 1).map((e) => e.label), ["main turn"], "found past the other's");
      assert.equal(listCheckpoints({ cwd: other }).length, 7);
      writeFileSync(join(dir, "a.txt"), "edited\n");
      const restored = restoreCheckpoint({ cwd: dir }, 0);
      assert.equal(restored.status === "restored" && restored.label, "main turn");
      assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "original\n");
      const side = checkpointsForSession({ cwd: dir }, "s-side");
      assert.deepEqual([side.length, side[0]!.index], [7, -1]);
      assert.equal(checkpointsForSession({ cwd: other }, "s-side")[0]!.index, 0);
    } finally {
      rmSync(other, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
