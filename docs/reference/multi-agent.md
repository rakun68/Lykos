# Multi-agent work

How to run several agents in Lykos, what limits them, and when one agent is the better choice.
Source: `lykos/tools/spawn.ts` (one subagent run), `lykos/tools/agent-journal.ts` (a script's record),
`lykos/tools/delegate-cases.ts` (batch decisions), `lykos/codemode/` (scripts), `lykos/delegate/`
(delegated sessions). The decisions: [ADR-0067](../adr/0067-subagents-are-on-by-default-two-levels-deep-and-uncapped.md),
[ADR-0068](../adr/0068-a-subagent-that-fails-is-an-error-and-a-stopped-script-goes-on.md).

Both scripts here were run on 2026-12-31 against `command-code/deepseek/deepseek-v4.1-flash` through an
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
3. **Give a reviewer a fresh context.** A subagent starts with none of its caller's.

[Why these rules](#why-these-defaults) has the evidence.

## Turn it on or off

Every session can start subagents: ask in plain words ("review each file under src/ in parallel, then have a
different agent try to refute each finding"), or give the session a script. To switch them off, pass
`--no-subagents` or set `tools_remove: [agent]` or `delegation.subagent_depth: 0`.

```yaml
delegation:
  subagent_depth: 2   # levels under a session. The default
  max_sessions: 8     # agents at once in this project. No cap unless set
models:
  delegate: parent    # subagents run on the session's model unless the call names one
budget:
  per_run_usd: 0.50   # the whole tree's. The default
```

## What a subagent gets

| | |
| --- | --- |
| Context | Its prompt and a lean head. Nothing from its caller's conversation |
| Role | `subagent_type`, a [specialist](specialists.md). Default `explore` |
| Model | The call's `model`, else `models.delegate`: `specialist` (default: the specialist's own, else the caller's), `parent`, or a model name |
| Effort | The call's `effort`, else the specialist's, else the caller's |
| Tools | `explore` and `review` get `read`, `grep` and `glob`, and run no command. `general` reads, edits and runs commands |
| Tree | Its caller's. A subagent does not get a worktree of its own |
| Permissions | Never wider than its caller's. A read-only session may start read-only specialists only |
| Record | Its own session: transcript, ledger rows, resumable with `lykos resume <id>` |

A reviewer cannot run `git diff`, so put the diff in its prompt.

The parameters of a call are in [specialists.md](specialists.md#the-agent-tool). Three matter most here:

- `schema` makes the answer JSON of that shape. A script gets the value itself.
- `background: true` returns at once, and the answer arrives by itself.
- `session_id` sends a message to a subagent that runs, or goes on with one that finished.

## Script 1: read in parallel, then refute

```js
const files = ["src/cart.js", "src/date.js", "src/auth.js", "src/slug.js"];
const Bug = { type: "object", properties: { bug: { type: ["string", "null"] } }, required: ["bug"] };
const Check = { type: "object", properties: { confirmed: { type: "boolean" }, reason: { type: "string" } }, required: ["confirmed", "reason"] };

const results = await Promise.allSettled(files.map(async (file) => {
  const { bug } = await tools.agent({
    subagent_type: "review", description: `review ${file}`, schema: Bug,
    prompt: `Read ${file}. Report its single most serious bug in one sentence, or null when it has none.`,
  });
  if (bug === null) return { file, bug };
  const check = await tools.agent({
    subagent_type: "review", description: `refute ${file}`, schema: Check,
    prompt: `Read ${file} and try to refute this report. Confirm it only if you cannot.\n\n${bug}`,
  });
  return { file, bug, ...check };
}));
return results.map((r, i) => (r.status === "fulfilled" ? r.value : { file: files[i], failed: String(r.reason) }));
```

A call that is refused, fails or answers off its schema throws. `Promise.allSettled` keeps the other answers and
shows which file failed. `Promise.all` stops at the first failure: use it when the next step needs every answer.

## Script 2: many readers, one writer, a test, a review

```js
const areas = ["src/cart.js", "src/date.js", "src/auth.js"];
const Note = { type: "object", properties: { wrong: { type: "string" }, fix: { type: "string" } }, required: ["wrong", "fix"] };
const Defects = { type: "object", properties: { defects: { type: "array", items: { type: "string" } } }, required: ["defects"] };

const notes = await Promise.all(areas.map((file) => tools.agent({
  description: `read ${file}`, schema: Note,
  prompt: `Read ${file} and all.test.js. Say what is wrong and the smallest fix, one sentence each.`,
})));

await tools.agent({
  subagent_type: "general", description: "apply fixes",
  prompt: `Apply these fixes with the smallest edits. Do not edit all.test.js. Do not commit.\n\n${areas.map((file, i) => `${file}: ${notes[i].fix}`).join("\n")}`,
});

const test = await $`npm test`.nothrow();
const diff = (await $`git diff`).output;
const { defects } = await tools.agent({
  subagent_type: "review", description: "review the diff", schema: Defects,
  prompt: `Review this diff. List real defects only.\n\n${diff}`,
});
return { passed: test.exit_code === 0, defects, diff };
```

Under `lykos run` and MCP, two gates apply:

- **Spec check.** Commands that may write, and subagents that can change files, are refused until the session calls
  `spec_checked`. Ask for that before the script. The demo ran with `delegation.spec_check: false`.
- **Permission mode.** `auto` runs the session's own verification command and refuses other commands that
  write. A project trusted only by `--trust-workspace` has its declared test command withheld, so `npm test`
  is refused there. Store the trust by answering the prompt, or pass `--yes` in a tree you can throw away.

## Run a script with no model in charge

`lykos_script` ([MCP](mcp.md)) runs a script without a coordinating model call. The same file then does the
same steps each time, which makes it the way to reuse a workflow. Nobody is there to approve, so anything that
would ask is refused: use it for read-only work.

If its process dies or it is stopped, call `lykos_script` again with its `session_id`. Subagents that had finished
answer from the journal and cost nothing. One that was cut off goes on where it stopped. One that failed, or whose
answer did not fit its schema, starts anew. Every other tool call runs again.

A script inside an ordinary session has no journal: started again, it pays for every agent again. Keep a long read
stage and the write stage in two scripts.

## Watch it

- **MCP:** `lykos_status` lists the running subagents at every level, with turns and last tool. A call with a
  progress token gets a line for each step.
- **Terminal:** `Down` at the end of the prompt opens the list, and `Enter` opens a subagent's session
  ([ui.md](ui.md)).
- **Afterwards:** `lykos show <id>` and `lykos cost`.

## Limits

| Limit | Value |
| --- | --- |
| Agents at once | No cap. `delegation.max_sessions` sets one across the project's processes, and calls over it wait their turn |
| Agents in one run | No cap |
| Depth | 2 (`delegation.subagent_depth`) |
| Script in the foreground | 10 minutes (`engine.codemode.background_after_ms`), then it continues as a background job |
| Background scripts | 4 (`engine.codemode.max_background`) |
| Spend | `budget.per_run_usd` (default 0.50) for the whole tree and `budget.per_day_usd` (default 2.00), on models with a known price only |

**A model with no known price is not held by any spend cap.** That includes every model behind a gateway. Lykos
warns at the first subagent on one. Bound such a run by the length of the list you fan out over, and by
`delegation.max_sessions`.

## Known gaps

1. **No cap on tokens.** A run on a model with no known price has no spend limit.
2. **A finished step in an ordinary script is not kept.** Only `lykos_script` has a journal.
3. **Subagents share one tree.** Two writers at once can overwrite each other. Use one writer, or `lykos_start` for
   a worktree each.

## Compared with other agents

The others were read from their documentation and source on 2026-12-30.

| | Lykos | Claude Code | Codex 0.180.0 | OpenCode |
| --- | --- | --- | --- | --- |
| Script that runs agents | Yes, in Code Mode | Yes, [dynamic workflows](https://code.claude.com/docs/en/workflows) | Not by default: spawn tools are [kept out of code mode](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/core/src/config/mod.rs) | Yes, behind the [`codemode_agents`](https://github.com/anomalyco/opencode/blob/6d2ad013cdbd525accb6effa31d78dfc9bcb5559/packages/core/src/tool/plugin/codemode-agents.ts) flag |
| Answer schema per agent | Yes | Yes | Not found | Yes |
| Saved by name, resumable | Not by name. Resumable through `lykos_script`, also after its process dies | Yes, resumable within the session | Not found | Not found |
| Agents at once | No cap unless set | 16 per workflow by default | 4, counting the root | No cap found |
| Depth | 2 | 3, and workflows do not nest | 1 for the older tools, none found for the current ones | 2 |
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
| One session, `--no-subagents` | 0 | 3 | 43,579 | 17 s |
| Script 1 | 8 | 19 | 215,351 | 87 s |
| The model plans its own fan-out | 8 | 32 | 447,177 | 97 s |

The last run also reported a fourth finding, on years 0 to 99, that was not planted.
