// What a benchmark run asked of the network, read from its tool calls (`lykos bench report`).
//
// A public benchmark's answers are online. The web tools can be withheld, a shell command cannot: a task may need the
// network for its packages. So the commands are listed for a person to judge. A command is listed when it names a
// network client or a URL. Nothing here decides whether a run cheated.

import { resolveActualToolArgs, resolveActualToolName } from "../tools/tool-call-name.js";
import { isRecord } from "../is-record.js";

/**
 * `web_tool`: a call of `web_search`, `web_fetch` or `github`. `lookup`: a command that reaches some host. `packages`: a
 * command that reaches package registries only. `mention`: a URL in a command or a written file with no client beside it.
 */
export type LookupKind = "web_tool" | "lookup" | "packages" | "mention";

export interface Lookup {
  kind: LookupKind;
  tool: string;
  /** The hosts named. Empty when the command builds its address at run time. */
  hosts: string[];
  /** The command or the arguments, cut at `DETAIL_CHARS`. */
  detail: string;
}

const DETAIL_CHARS = 500;
const WEB_TOOLS: ReadonlySet<string> = new Set(["web_search", "web_fetch", "github"]);
/** Tools whose text runs. Every other tool with a URL in it only wrote or read the URL. */
const RUNS_TEXT: ReadonlySet<string> = new Set(["bash", "powershell", "hub", "eval"]);

/** Hosts that serve packages, by suffix. A code host is never one: a repository's answer is on it. */
const PACKAGE_HOSTS = [
  "pypi.org",
  "pythonhosted.org",
  "npmjs.org",
  "npmjs.com",
  "yarnpkg.com",
  "nodejs.org",
  "crates.io",
  "rust-lang.org",
  "rustup.rs",
  "rubygems.org",
  "proxy.golang.org",
  "sum.golang.org",
  "go.dev",
  "repo.maven.apache.org",
  "repo1.maven.org",
  "debian.org",
  "ubuntu.com",
  "alpinelinux.org",
  "anaconda.org",
  "conda.io",
  "cran.r-project.org",
  "cpan.org",
  "astral.sh",
];

/** Where a command may start: the beginning, after an operator, and after the words that run another command. */
const START = String.raw`(?:^|[;&|(\n\x60{]|\$\()\s*(?:(?:sudo|env|time|nohup|xargs|then|do|else|exec|command|!|timeout\s+\S+|[A-Za-z_]\w*=\S*)\s+)*`;
const CLIENTS = new RegExp(
  `${START}(?:curl|wget|aria2c|lynx|w3m|links|https?|xh|ftp|sftp|scp|rsync|gh|iwr|irm|Invoke-WebRequest|Invoke-RestMethod|Start-BitsTransfer|git\\s+(?:-[Cc]\\s+\\S+\\s+|-\\S+\\s+)*(?:clone|fetch|pull|ls-remote|submodule\\s+(?:add|update)|remote\\s+update))(?=\\s|$)`,
  "im",
);
const CLIENT_CODE =
  /\b(?:urlopen|urlretrieve|requests\.(?:get|post|request|Session)|httpx\.|aiohttp\.|http\.client|urllib3|fetch\s*\(|axios|https?\.get\s*\(|Net::HTTP|URI\.open|LWP::|file_get_contents|WebClient|HttpClient)/;
const INSTALLERS =
  /(?:^|[\s;&|(])(?:pip3?|uv|poetry|pipx|conda|mamba|npm|npx|pnpm|yarn|bun|cargo|rustup|gem|bundle|go|apt|apt-get|apk|dnf|yum|brew|mvn|gradle|cpan|cpanm|composer|opam|cabal|stack)[ \t]+(?:\S+[ \t]+){0,6}?(?:install|add|sync|get|ci|i|update|fetch|build|download|create|restore|dlx|mod)\b/i;
const URL_HOST = /\b(?:https?|ftp|git|ssh):\/\/(?:[^\s/@'"]+@)?(\[[0-9a-f:]+\]|[\w.-]+)/gi;
/** `curl example.com/x` and `git clone git@host:path`: a host with no scheme. */
const BARE_HOST = /(?:^|\s)(?:[\w.-]+@)?((?:[\w-]+\.)+[a-z]{2,})(?=[/:\s]|$)/gi;
const LOOPBACK = /(?:^|[^\w.-])(?:localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[::1?\])(?![\w-]|\.\w)/i;

function isLoopback(host: string): boolean {
  return host === "localhost" || host.endsWith(".localhost") || host === "0.0.0.0" || /^127\./.test(host) || /^\[::1?\]$/.test(host);
}

function hostsIn(text: string, pattern: RegExp): string[] {
  return [...new Set([...text.matchAll(pattern)].map((m) => m[1]!.toLowerCase().replace(/\.$/, "")))].filter((h) => !isLoopback(h));
}

function isPackageHost(host: string): boolean {
  return PACKAGE_HOSTS.some((p) => host === p || host.endsWith(`.${p}`));
}

function cut(text: string): string {
  return text.length <= DETAIL_CHARS ? text : `${text.slice(0, DETAIL_CHARS)}...`;
}

/** Every string inside a call's arguments: a command, a script, a file's content. */
function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  return isRecord(value) ? Object.values(value).flatMap(strings) : [];
}

/** What one call asked of the network, or undefined for nothing. `args` holds the whole text, never a spilled stub. */
export function lookupOf(wireName: string, wireArgs: unknown): Lookup | undefined {
  const tool = resolveActualToolName(wireName, wireArgs) ?? wireName;
  const args = resolveActualToolArgs(wireName, wireArgs);
  if (WEB_TOOLS.has(tool)) {
    const text = JSON.stringify(args) ?? "";
    return { kind: "web_tool", tool, hosts: hostsIn(text, URL_HOST), detail: cut(text) };
  }
  const text = strings(args).join("\n");
  const hosts = hostsIn(text, URL_HOST);
  if (!RUNS_TEXT.has(tool)) return hosts.length > 0 ? { kind: "mention", tool, hosts, detail: cut(text) } : undefined;

  const client = CLIENTS.test(text) || CLIENT_CODE.test(text);
  if (client) {
    const named = hosts.length > 0 ? hosts : hostsIn(text, BARE_HOST);
    // A test of the task's own server.
    if (named.length === 0 && LOOPBACK.test(text)) return undefined;
    return { kind: named.length > 0 && named.every(isPackageHost) ? "packages" : "lookup", tool, hosts: named, detail: cut(text) };
  }
  if (INSTALLERS.test(text)) {
    // `pip install git+https://github.com/...` is a package manager reaching a code host.
    return { kind: hosts.every(isPackageHost) ? "packages" : "lookup", tool, hosts, detail: cut(text) };
  }
  return hosts.length > 0 ? { kind: "mention", tool, hosts, detail: cut(text) } : undefined;
}
