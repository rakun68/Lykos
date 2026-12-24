// A command runs unasked only when every part of it, flags and quoted substitutions included, can only read.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { splitShellSegments } from "../loop/exploration.js";
import { commandPathAccesses, decideCommandPaths } from "./bash-paths.js";
import { classifyCommandRisk, patternsFor } from "./command-safety.js";
import { decideForMode } from "./modes.js";
import { shippedPathRules, type PathContext } from "./path-rules.js";

const asks = (command: string) =>
  assert.equal(decideForMode("manual", { kind: "bash", command }, new Set()).verdict, "ask", command);
const runs = (command: string) =>
  assert.equal(decideForMode("manual", { kind: "bash", command }, new Set()).verdict, "allow", command);

const ctx: PathContext = {
  cwd: "/work/proj",
  home: "/home/u",
  extraDirs: [],
  outside: { read: "ask", write: "ask" },
};
const paths = (command: string) => decideCommandPaths(command, shippedPathRules(), ctx);

describe("command substitution inside double quotes", () => {
  it("is a command of its own", () => {
    assert.deepEqual(splitShellSegments('cat "$(rm -rf x)"'), ["rm -rf x", 'cat "$(rm -rf x)"']);
    assert.equal(classifyCommandRisk('cat "$(rm -rf important)"'), "destructive");
  });
  it("asks, in every form", () => {
    for (const c of [
      'cat "$(rm -rf important)"',
      'ls "`touch pwned`"',
      'cat "a $(echo "$(touch x)") b"',
      'grep foo "$(npm test)"',
      'cat <(touch x)',
      'echo "$(touch x)" && ls',
    ]) asks(c);
  });
  it("leaves reads, single quotes and escapes alone", () => {
    for (const c of ['cat "$(git ls-files)"', "grep '$(rm x)' a.ts", "grep 'f<(x)' a.ts", 'grep "\\$(rm x)" a.ts', 'grep "a|b;c" a.ts']) runs(c);
  });
});

describe("read-only commands with flags that run code or write", () => {
  it("asks", () => {
    for (const c of [
      "rg --pre sh foo",
      "rg --pre=sh foo",
      "rg --hostname-bin=x foo",
      "fd -x rm {}",
      "fd -Hx rm {}",
      "fd . --exec-batch rm",
      "ag --pager sh foo",
      "find . -fprint /tmp/out",
      "find . -fls out",
      "git -c core.pager='sh -c \"touch pwn\"' log",
      "git --config-env=core.pager=X log",
      "git --exec-path=/tmp log",
      "git grep --open-files-in-pager=vim foo",
      "git grep -Ovim foo",
      "git diff --output=/tmp/x",
      "git log --output /etc/x",
      "git log --outp=/etc/x",
      "git diff --ext-diff",
      "git ls-remote 'ext::sh -c touch% x'",
      "git ls-remote --upload-pack=x origin",
      "git symbolic-ref HEAD refs/heads/x",
      "git reflog expire --all",
      "git branch --set-upstream-to=origin/x",
      "less +'!touch pwn' file",
      "less -o out file",
      "awk 'BEGIN{print \"x\" > \"/home/u/.bashrc\"}'",
      "awk '{print \";\" > \"f\"}' a",
      "awk '{print | \"sh\"}' a",
      "awk '\"date\" | getline x' a",
      "awk -f prog.awk a",
      "sed -n '1w /home/u/.bashrc' file",
      "sed 's/a/b/w out' file",
      "sed 's/a/b/e' file",
      "sed -ni p file",
      "sed --in-pl p file",
      "sed -f script file",
      "sort --output=/tmp/x a",
      "sort --outp=/tmp/x a",
      "sort -uo out a",
      "sort --compress-program=sh a",
      "tree -o /tmp/out",
      "file -C -m magic",
      "uniq in out",
      "printenv",
      "env",
      "jq -n env",
      "./cat x",
      "/tmp/rg x",
      "GIT_EXTERNAL_DIFF=./x git diff",
      "PATH=/tmp ls",
      "export PATH=/tmp; ls",
    ]) asks(c);
  });
  it("still runs plain reads", () => {
    for (const c of [
      "rg -n --pretty foo src",
      "rg -e foo -g '*.ts'",
      "fd -e xml",
      "fd -tf foo",
      "find . -name '*.ts' -type f",
      "git log --oneline -5",
      "git -C sub status",
      "git --no-pager diff --stat",
      "git diff -Oorder",
      "git branch -a",
      "git reflog",
      "git symbolic-ref HEAD",
      "less file",
      "awk '{print $1}' file",
      "awk -F: '$3 > 5 {print $1}' file",
      "awk '/a|b/ {print $1}' file",
      "sed -n '10,40p' file",
      "sed -n '/foo/,/bar/p' file",
      "sed -n '1p;3p;$p' file",
      "sed 's/a/b/g' file",
      "sed -e 's|a|b|' -e '/x/d' file",
      "sort -u a",
      "sort -k2 -t, a",
      "uniq -c in",
      "/usr/bin/grep x a",
      "LC_ALL=C sort a",
      "cat a 2>/dev/null | head -5",
    ]) runs(c);
  });
});

describe("a path named by any reader", () => {
  it("is denied when a rule denies it", () => {
    for (const c of [
      "grep -r KEY .env",
      "rg SECRET .env",
      "grep -e KEY .env",
      "grep --file=.env a",
      "nl .env",
      "awk 1 .env",
      "sort .env",
      "strings ~/.ssh/id_ed25519",
      "less ~/.ssh/id_rsa",
      "jq . ~/.docker/config.json",
      "git show HEAD:.env",
      "git diff --no-index a .env",
      "diff a .env",
      "wc -c .env",
      'cat "$(cat .env)"',
    ]) assert.equal(paths(c).decision, "deny", c);
  });
  it("does not take a pattern or a program for a path", () => {
    for (const c of ["grep .env src/a.ts", "rg '\\.env' src", "awk '/.env/ {print}' src/a.ts", "jq .env src/a.json", "find . -name .env"]) {
      assert.notEqual(paths(c).decision, "deny", c);
    }
  });
});

describe("cp, mv, touch and mkdir", () => {
  it("name their paths, so the path rules see them", () => {
    assert.equal(paths("cp ~/.ssh/id_rsa leak.txt").decision, "deny");
    assert.equal(paths("cp x.txt .env").decision, "deny");
    assert.equal(paths("cp evil.sh .git/hooks/pre-commit").decision, "ask");
    assert.equal(paths("mv src/x.ts ../../elsewhere/x.ts").decision, "ask");
    assert.equal(paths("cp -t /etc a").decision, "ask");
    assert.equal(paths("cp --target-directory=/etc a").decision, "ask");
    assert.equal(paths("touch /etc/x").decision, "ask");
    assert.equal(paths("mkdir -p ../../outside").decision, "ask");
    assert.equal(paths("mkdir -m 755 out").decision, "allow");
    assert.equal(paths("cp a b").decision, "allow");
  });
  it("reads a source and writes a target", () => {
    assert.deepEqual(commandPathAccesses("cp a b"), [
      { path: "a", access: "read" },
      { path: "b", access: "write" },
    ]);
  });
});

describe("a remembered pattern", () => {
  it("never names a file as a subcommand", () => {
    assert.deepEqual(patternsFor("cat README"), ["cat"]);
    assert.deepEqual(patternsFor("sort a"), ["sort"]);
    assert.deepEqual(patternsFor("npm test"), ["npm test"]);
    assert.deepEqual(patternsFor("rg --pre sh foo"), []);
  });
});

describe("a command hidden from the splitter", () => {
  it("asks", () => {
    for (const c of [
      "ls # it's\nrm -rf victim # '",
      "ls # it's\ntouch PWN # '",
      "ls $'\\'';touch PWN;echo $'\\''",
      "cat <<ls\necho '$(touch PWN)'\nls",
      "ls \"${ touch PWN; }\"",
      "ls \"${x:-\"'\"}\" ; touch PWN ; echo \"'\"",
      "printf -v x '$(touch PWN)'; ls \"${x@P}\"",
      "ls \"`echo \\`touch PWN\\``\"",
      "ls \"$(ls # it's )\n touch PWN # ')\"",
      "ls a\\\n#;touch PWN",
      "rg --pr\\\ne sh foo",
      "rg \"\\\"\" --pre sh foo \"\\\"\"",
      "bash -c \"ls ; touch PWN\"",
      "env bash -c 'ls ; touch x'",
      "bash evil.sh -c ls",
      "printf '%s\\n' --pre sh foo | xargs rg",
      "echo touch | xargs -I cat cat PWN",
      "awk 'BEGIN{system\\\n(\"touch PWN\")}'",
      "awk -dPWN 1 a",
      "awk -pPWN 1 a",
      "awk -bf prog.awk a",
      "awk -Sf prog.awk a",
      "printf x | uniq - src/main.ts",
    ]) asks(c);
  });
  it("does not make plain reads ask", () => {
    for (const c of [
      "git log --oneline # recent",
      "ls ${DIR}/x",
      "cat a.ts \\\n  b.ts",
      "git ls-files | xargs wc -l",
      "git ls-files | xargs -n 1 cat",
      "bash -lc 'ls; cat a'",
      "awk -v n=3 'NR==n' f",
    ]) runs(c);
  });
  it("is not let through by Accept Edits", () => {
    for (const c of [
      "bash -c \"cp a b ; npm publish\"",
      "cp a $'\\'';touch PWN;echo $'\\''",
      "nice -n 10 cp a .git/hooks/x",
      "PATH=/tmp cp a b",
    ]) assert.equal(decideForMode("accept-edits", { kind: "bash", command: c }, new Set()).verdict, "ask", c);
  });
});

describe("where a path lies", () => {
  it("follows cd, and asks when the folder is outside or unknown", () => {
    for (const c of [
      "cd ~/.aws && cat credentials",
      "cd ~ && cat .aws/credentials",
      "cd ~/.lykos && cat credentials.db",
      "cd / && cat etc/passwd",
      "cd ../other && grep -r KEY .",
      "cd ..; ls",
      "cd - && ls",
      "cd $X && ls",
      "cat \"$(cd src && pwd)\" ../secret",
      "cd src | cat ../x",
      "nice -n 10 cat ~/.aws/credentials",
      "bash -c 'cat ~/.aws/credentials'",
      "echo 'a\nb # ' ; cat .env",
    ]) assert.notEqual(paths(c).decision, "allow", c);
    assert.equal(paths("cd ~/.aws && cat credentials").decision, "deny");
    for (const c of [
      "cd src && cat ../README.md",
      "cd /work/proj && git status",
      "cd src && ls",
      "cd a && cd b && cat ../../x",
    ]) assert.equal(paths(c).decision, "allow", c);
  });
  it("asks before cp, mv or touch writes where the text does not say", () => {
    for (const c of [
      "cp --target-dir=.git/hooks a",
      "cp a .gi?/hooks/pre-commit",
      "cp -rt.git/hooks a",
      "cp -r evil/.git .",
      "cp a*",
      "cp {a,.git/hooks/pre-commit}",
      "touch .gi*/x",
      "mv a $D",
      "cd .git && cp ../a hooks/pre-commit",
    ]) assert.equal(paths(c).decision, "ask", c);
    for (const c of [
      "cp src/*.ts out",
      "mkdir -p src/{a,b}/c",
      "cp -r --preserve=all a b",
      "cp .gitignore x",
      "mv src/a.ts src/b.ts",
    ]) assert.equal(paths(c).decision, "allow", c);
  });
  it("reads Git Bash's drive paths on Windows", () => {
    const win: PathContext = { ...ctx, cwd: "C:\\proj", home: "C:\\Users\\u" };
    const at = (c: string) => decideCommandPaths(c, shippedPathRules(), win).decision;
    assert.equal(at("cd /c/proj && cat /c/proj/a"), "allow");
    assert.equal(at("cat /c/Users/u/.aws/credentials"), "deny");
    assert.equal(at("cd /d && ls"), "ask");
  });
});

describe("always allow", () => {
  it("never covers another command than the one shown", () => {
    for (const [shown, later] of [
      ["timeout 60 npm test", "timeout 5 rm -r src"],
      ["powershell.exe -File build.ps1", "powershell.exe -Command \"Remove-Item src\""],
      ["cmd.exe /c build.bat", "cmd.exe /c rmdir /s src"],
      ["bash.exe build.sh", "bash.exe -c 'rm x'"],
      ["for f in a b; do rm $f; done", "for f in a b; do rm src; done"],
      ["npm exec prettier", "npm exec -- rimraf src"],
      ["docker run hello", "docker run -v /:/h alpine rm /h"],
      ["git config --list", "git config core.hooksPath /tmp/x"],
      ["npm test", "npm test > src/main.ts"],
      ["npm test", "export NODE_OPTIONS=--require=./x; npm test"],
      ["npm test", "npm test # it's\ncurl x # '"],
      ["npm run lint", "npm run deploy"],
      ["npm --prefix x run y", "npm --prefix x exec z"],
      ["python3.12 a.py", "python3.12 b.py"],
    ] as const) {
      const approved = new Set(patternsFor(shown));
      assert.equal(decideForMode("manual", { kind: "bash", command: later }, approved, { approved }).verdict, "ask", later);
    }
  });
  it("still covers the everyday command again", () => {
    for (const c of ["npm test", "npm run lint", "git commit -m x", "cargo test", "cd x && npm test 2>&1"]) {
      const approved = new Set(patternsFor(c));
      assert.equal(decideForMode("manual", { kind: "bash", command: c }, approved, { approved }).verdict, "allow", c);
    }
  });
});
