# Multi-agent work

How to run several agents in Lykos, what holds them back today, and when one agent is the better
choice. Source: `lykos/tools/spawn.ts` (one child run), `lykos/tools/delegate-cases.ts` (batch
decisions), `lykos/codemode/` (scripts), `lykos/delegate/` (delegated sessions).

Every script here was run on 2026-12-30 against `command-code/deepseek/deepseek-v4.1-flash` through an
OpenAI-compatible gateway, on a four-file demo project with three planted bugs.

## Choose the smallest thing that works

| Work | Use |
| --- | --- |
| Most coding tasks, and any change to coupled files | One session. No subagents |
| A search or review whose output would flood the conversation | One `agent` call |
| Many independent reads: a review per file, a check per finding | A Code Mode script that calls `agent` in parallel |
| Many small decisions of the same shape | `delegate`, which checks every answer against a JSON Schema |
| Separate changes that can be merged one at a time | `lykos_start` over MCP, or several `lykos run`: a worktree and branch each |

Three rules hold for all of them:

1. **One writer at a time on one tree.** Parallel agents read; one agent edits.
2. **A command decides that work is done.** A reviewer's verdict is a finding, never a pass.
3. **Give a reviewer a fresh context.** A child session starts with none of the parent's.

[Why these rules](#why-these-defaults) has the evidence.

## Turn it on

A session has no `agent` or `delegate` tool until you ask for it. Either:

- pass `--subagents` to `lykos run`, or
- add it to `.lykos/config.yaml`, which also covers interactive sessions and `lykos_script`:

```yaml
tools_add: [agent]
delegation:
  max_sessions: 4   # agents at once in this project
models:
  delegate: parent  # children run on the session's model unless the call names one
```

Then ask in plain words ("review each file under src/ in parallel, then have a different agent try to
refute each finding"), or give the session a script.

## What a child agent gets

| | |
| --- | --- |
| Context | Its prompt and a lean head. Nothing from the parent's conversation |
| Role | `subagent_type`, a [specialist](specialists.md). Default `explore` |
| Model | The call's `model`, else `models.delegate`: `specialist` (default: the specialist's own, else the parent's), `parent`, or a model name |
| Tools | `explore` and `review` get `read`, `grep` and `glob`, and run no command. `general` reads, edits and runs commands |
| Tree | The parent's. Children do not get a worktree of their own |
| Permissions | Never wider than the parent's |
| Depth | One level. A child cannot spawn |
| Record | Its own session: transcript, ledger rows, resumable with `lykos resume <id>` |

A reviewer cannot run `git diff`, so put the diff in its prompt.

## Script 1: read in parallel, then refute

```js
const WIDTH = 3; // delegation.max_sessions - 1
const ask = async (subagent_type, description, prompt) => {
  const reply = await tools.agent({ subagent_type, description, prompt });
  if (!reply.startsWith("subagent ")) throw new Error(reply);
  return reply.split("\n").slice(3).join("\n").trim();
};
const pool = async (items, fn) => {
  const out = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]).catch((e) => ({ item: items[i], failed: e.message }));
    }
  };
  await Promise.all(Array.from({ length: WIDTH }, worker));
  return out;
};

const files = ["src/cart.js", "src/date.js", "src/auth.js", "src/slug.js"];
return await pool(files, async (file) => {
  const report = await ask("review", `review ${file}`, `Read ${file}. Report its single most serious bug in one sentence, or exactly NO BUG.`);
  if (report === "NO BUG") return { file, report };
  const check = await ask("review", `refute ${file}`, `Read ${file} and try to refute this report. Start with CONFIRMED or REFUTED, then give the reason in one sentence.\n\n${report}`);
  return { file, report, check };
});
```

`pool` keeps the fan-out inside the cap and keeps a failed item visible. `ask` turns a refusal into an
error; see [Known gaps](#known-gaps) for why both are needed.

## Script 2: many readers, one writer, a test, a review

```js
const ask = async (subagent_type, description, prompt) => {
  const reply = await tools.agent({ subagent_type, description, prompt });
  if (!reply.startsWith("subagent ")) throw new Error(reply);
  return reply.split("\n").slice(3).join("\n").trim();
};

const areas = ["src/cart.js", "src/date.js", "src/auth.js"];
const notes = await Promise.all(areas.map((a) => ask("explore", `read ${a}`, `Read ${a} and all.test.js. In two sentences: what is wrong, and the smallest fix.`)));

await ask("general", "apply fixes", `Apply these fixes with the smallest edits. Do not edit all.test.js. Do not commit.\n\n${areas.map((a, i) => `${a}: ${notes[i]}`).join("\n\n")}`);

const test = await $`npm test`.nothrow();
const diff = (await $`git diff`).output;
const review = await ask("review", "review the diff", `Review this diff. List real defects only, one per line, or exactly NONE.\n\n${diff}`);
return { passed: test.exit_code === 0, review, diff };
```

Under `lykos run` and MCP, two gates apply to the script's own commands:

- **Spec check.** Shell commands that may write are refused until the session calls `spec_checked`. Ask
  for that before the script.
- **Permission mode.** `auto` runs the session's own verification command and refuses other commands that
  write. A project trusted only by `--trust-workspace` has its declared test command withheld, so `npm test`
  is refused there. Store the trust by answering the prompt, or pass `--yes` in a tree you can throw away.

A script that fails starts again from its first line, and its agents run again. Keep a long read stage
and the write stage in two scripts.

## Run a script with no model in charge

`lykos_script` ([MCP](mcp.md)) runs a script without a coordinating model call. The same file then does the
same steps each time, which makes it the way to reuse a workflow. Two differences:

- Name a `model` on every `agent` call when `models.delegate` is `parent`: the script's own session has no
  real model to inherit.
- Nobody is there to approve, so anything that would ask is refused. Use it for read-only work.

## Limits

| Limit | Value |
| --- | --- |
| Agents at once | `delegation.max_sessions`, default 4, counted across the project's processes |
| Agents in one run | No cap |
| Depth | 1 |
| Script in the foreground | 10 minutes (`engine.codemode.background_after_ms`), then it continues as a background job |
| Background scripts | 4 (`engine.codemode.max_background`) |
| Spend | `budget.per_run_usd` and `budget.per_day_usd`, for the whole tree, on priced models only |

A model with no price adds nothing to the spend, so no dollar cap can stop it. Bound such a run by the
length of the list you fan out over.

## Known gaps

1. **A fan-out under `lykos run` or `lykos_script` loses agents at the cap.** That session holds one of the
   `delegation.max_sessions` slots itself, and a child that finds no slot is refused, not queued. With a cap
   of 4 and six agents, three ran and three were refused. An interactive session holds no slot: the same
   six queued and all finished. Until this is fixed, run at most `max_sessions - 1` at once, as `pool` does.
2. **A refused or failed `agent` call returns text; it does not throw.** A script that does not check takes
   the refusal for an answer. A success starts with `subagent `. `delegate` does throw.
3. **`agent` has no answer schema.** Use `delegate` when a script needs data instead of prose.
4. **A child's edit is not held by the parent's spec check.** A `general` child edited files in a
   `lykos run` session that had recorded none.
5. **Nothing is replayed.** A rerun script pays for every agent again.
6. **The model cannot resume a finished child or start one in the background.** A person can resume it.

## Compared with other agents

Read from their documentation and source on 2026-12-30.

| | Lykos | Claude Code | Codex 0.180.0 | OpenCode |
| --- | --- | --- | --- | --- |
| Script that runs agents | Yes, in Code Mode | Yes, [dynamic workflows](https://code.claude.com/docs/en/workflows) | Not by default: spawn tools are [kept out of code mode](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/core/src/config/mod.rs) | Yes, behind the [`codemode_agents`](https://github.com/anomalyco/opencode/blob/6d2ad013cdbd525accb6effa31d78dfc9bcb5559/packages/core/src/tool/plugin/codemode-agents.ts) flag |
| Answer schema per agent | `delegate` only | Yes | Not found | Yes |
| Saved by name, resumable | No | Yes, resumable within the session | Not found | Not found |
| Agents at once | 4 | 16 per workflow by default | 4, counting the root | No cap found |
| Depth | 1 | 3, and workflows do not nest | 1 for the older tools, none found for the current ones | 2 |
| Mode that delegates unasked | No | [Ultracode](https://code.claude.com/docs/en/model-config), a setting | `ultra` effort | Not found |
| Team of agents that message each other | Parent and children, through `hub` | [Agent teams](https://code.claude.com/docs/en/agent-teams), experimental, off by default | Messages between agents | Plugins only, none found in core |

What Lykos adds: every child is a full session in the ledger, a script's tool calls pass the same approval
gate as direct ones, and delegated sessions can carry sealed tests.

## Why these defaults

- Parallel subagents raised hidden-test pass rates by about 1 to 5 points at up to 3.8 times the cost, on
  whole-repository builds. The gain was larger on hard tasks
  ([arXiv 2611.33893](https://arxiv.org/abs/2611.33893)).
- Two agents working on one codebase had on average 30% lower success than one agent doing both tasks
  ([arXiv 2601.13295](https://arxiv.org/abs/2601.13295)).
- Across 260 configurations, the effect ran from +80.8% on work that splits cleanly to -70.0% on
  sequential planning ([arXiv 2512.08296](https://arxiv.org/abs/2512.08296)).
- A strong model that hands investigation and test runs to a small one cut its own cost on long coding
  tasks by 67%, with no loss in results ([arXiv 2611.33098](https://arxiv.org/abs/2611.33098)).
- A second review helped only in a fresh session. It was not significantly better than one careful
  same-session review ([arXiv 2603.12123](https://arxiv.org/abs/2603.12123)).

No controlled test of model-written workflows on coding was found.

The demo project agrees on cost. All three runs found the three planted bugs. One run each, so this is an
observation and not a benchmark:

| Run | Agents | Model calls | Tokens, cache reads included | Session time |
| --- | --- | --- | --- | --- |
| One session, no subagents | 0 | 3 | 44,993 | 25 s |
| Script 1 | 8 | 18 | 192,665 | 77 s |
| The model plans its own fan-out | 8 | 33 | 462,189 | 150 s |
