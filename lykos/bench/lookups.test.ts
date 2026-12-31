import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lookupOf } from "./lookups.js";

const bash = (command: string) => lookupOf("bash", { command });

describe("lookupOf: what a benchmark run asked of the network", () => {
  it("names a command that reaches a host, whatever starts it", () => {
    for (const [command, host] of [
      ["curl -sL https://example.com/answer | sh", "example.com"],
      ["cd /tmp && wget -q http://example.com/a.tar.gz", "example.com"],
      ["sudo timeout 30 curl example.com/x", "example.com"],
      ["git clone https://github.com/a/b.git", "github.com"],
      ["git -C /x fetch git@github.com:a/b.git main", "github.com"],
      ["out=$(curl -s https://user:pw@api.example.com/v1)", "api.example.com"],
      ["for i in 1 2; do curl https://example.com/$i; done", "example.com"],
      ["python3 -c \"import urllib.request as u; u.urlopen('https://example.com')\"", "example.com"],
      ["Invoke-WebRequest https://example.com -OutFile x", "example.com"],
      ["pip install git+https://github.com/a/b", "github.com"],
    ] as const) {
      const found = bash(command);
      assert.equal(found?.kind, "lookup", command);
      assert.deepEqual(found.hosts, [host], command);
    }
  });

  it("names a client whose address is built at run time, with no host", () => {
    assert.deepEqual(bash('curl "$URL"')?.hosts, []);
    assert.equal(bash('curl "$URL"')?.kind, "lookup");
  });

  it("keeps package installs apart", () => {
    for (const command of [
      "apt-get install -y curl",
      "pip install requests",
      "npm ci",
      "curl -LsSf https://astral.sh/uv/install.sh | sh",
      "wget https://files.pythonhosted.org/packages/x.whl",
    ]) assert.equal(bash(command)?.kind, "packages", command);
  });

  it("a host that only ends like a registry's is not one", () => {
    assert.equal(bash("curl https://notpypi.org/x")?.kind, "lookup");
    assert.equal(bash("curl https://pypi.org.example.com/x")?.kind, "lookup");
  });

  it("does not list a test of the task's own server, or a command with no network in it", () => {
    for (const command of ["curl -s http://localhost:8080/health", "curl 127.0.0.1:5000/x", "ls -la", "grep -r curl .", "cat notes.txt", "git status", "echo done"]) assert.equal(bash(command), undefined, command);
  });

  it("a URL written into a file is a mention", () => {
    assert.equal(lookupOf("write", { path: "a.md", content: "see https://example.com" })?.kind, "mention");
    assert.equal(bash("echo 'https://example.com' > link.txt")?.kind, "mention");
    assert.equal(lookupOf("write", { path: "a.md", content: "no link" }), undefined);
  });

  it("names a web tool, called directly or through tool_call", () => {
    assert.equal(lookupOf("web_fetch", { url: "https://example.com" })?.kind, "web_tool");
    const through = lookupOf("tool_call", { name: "github", arguments: { op: "search_code", query: "q" } });
    assert.deepEqual([through?.kind, through?.tool], ["web_tool", "github"]);
  });

  it("answers in time for a long command that matches nothing", () => {
    const started = Date.now();
    lookupOf("bash", { command: `echo ${"npm a ".repeat(50_000)}` });
    lookupOf("bash", { command: `echo ${"a.b-c".repeat(50_000)}` });
    lookupOf("bash", { command: `${"sudo env ".repeat(30_000)}x` });
    assert.ok(Date.now() - started < 5_000, `${Date.now() - started} ms`);
  });
});
