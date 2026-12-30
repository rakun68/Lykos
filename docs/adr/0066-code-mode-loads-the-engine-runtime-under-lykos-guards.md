# Code Mode loads the engine runtime under Lykos's guards

Decided by the maintainer in the P24 grill of 2026-12-02 (D1–D16, S1–S10, spec #73). Updates the
"Script execution (`codemode` and `eval`)" overlap row of
[ADR-0065](0065-lykos-is-a-fork-of-pi.md).

## The decisions

**1. Adopt the engine's QuickJS runtime, wrapped by Lykos (`createCodemodeToolDefinition`).**
Lykos does not load `builtin:codemode` directly through engine discovery. Instead, patch `0034`
exports `createCodemodeToolDefinition` and `CodemodeToolOptions` from `@lykos/coding-agent`, and
`lykos/codemode/extension.ts` (`createLykosCodemodeExtension`) loads the tool from config
(`engine.codemode.enabled`) at boot. The tool list and description are fixed once at boot (rule 9);
`/codemode on|off|only [--project|--global]` writes config for the next session. Read-only child
sessions never load Code Mode.

**2. `eval` and `codemode` stay separate (D4).**
`eval` runs standalone computation in a cell with no tool access; `codemode` runs a script that
orchestrates Lykos's tools (`tools.<name>(args)`). Each tool's description states when to use it.

**3. Mounted tools are deferred through the `tool_call` dispatcher (T311).**
When Code Mode is enabled, `exposeMountedToolsToScripts` (`lykos/codemode/mounted.ts`) registers
Lykos's non-active mounted tools with `exposure: "deferred"` and routes their `execute` through
`dispatchMountedTool` (`lykos/tools/tool-call.ts`). Every nested call enters `_executeNestedToolCall`
in the engine and fires `tool_call` / `tool_result` with `parentToolCallId`, so the approval gate,
specialist guard, spec check, seal, containment, archive, and ledger see every nested call with its
real arguments. Deferred tools are not listed in the `codemode` description, so enabling them adds
zero declaration bytes. A nested call that would ask behaves like a direct call; with no human
channel it is refused and throws an `Error` inside the script (D8).

**4. `models` stays off inside scripts (rule 3).**
Lykos owns model policy, budgets, and delegation slots. Scripts cannot call engine model helpers
directly (`models: false`). Ambiguous-case classification from a script goes through the mounted
`delegate()` tool (`lykos/tools/delegate-cases.ts`, D10), which enforces `budget.per_run_usd` and
queues behind `delegation.max_sessions`, when it is set (ADR-0067), alongside direct `agent` calls.

**5. No model allow list; a per-session breaker stops failing scripts (D3, D9).**
Code Mode is available to any model without a hardcoded allow list. Instead, a per-session breaker
(`engine.codemode.breaker_failures`, default `3`) counts consecutive script failures — only syntax
errors, uncaught non-refusal runtime errors, and the script's own `timeout_ms` count; gate/seal
refusals and user aborts do not. When the breaker trips:
- in `mode: "on"` (default), further `codemode` calls in the session are refused and the model
  continues with direct tools;
- in `mode: "only"`, the breaker stops the run cleanly.

Every session records `script_calls`, `script_failures`, `script_nested_calls`,
`script_output_bytes`, `script_nested_result_bytes`, and `script_breaker_tripped` in the ledger
(`sessions`), and appends an evidence footer only when a nested call failed, was refused, or was
cancelled (D12).

**6. Background scripts and job wake (D7, D13–D16).**
A script that runs longer than `engine.codemode.background_after_ms` (default `600000` ms; `0`
keeps scripts in the foreground) moves to the background, is adopted into `JobRegistry` under
`kind: "script"`, and returns `"still running, job id ..."` to the model. Foreground scripts keep the
engine's 2-worker pool; background scripts are capped by `engine.codemode.max_background` (default
`4`), refusing new scripts at start when full (D14). There is no default script wall-time cap;
`timeout_ms` is the agent's own stop. Background scripts are killed at session end and archived as
cancelled (D7). Patch `0035` keeps nested tool-call IDs monotonic after the parent tool result
returns, and `store()` writes from a moved script are dropped if the session left its starting
branch.

When any background job (`bash` or `script`) finishes on its own:
- in an interactive session, `JobWakeQueue` starts an automatic turn when the session is idle,
  bounded by `jobs.max_automatic_turns` (default `5`, recorded in `sessions.automatic_turns`, D13);
  once the cap is reached, notices wait for the next human prompt;
- in a headless run (`lykos run`), the session waits for its running background jobs within its
  existing bounds before exiting (D15);
- `/rewind` asks once to stop running jobs before restoring, and the model's `rewind` tool refuses
  while jobs are running (D16).

**7. Shell tag, optional whole-script approval, bulk edit plans, and MCP `lykos_script`.**
- Patch `0036` adds `extraGlobals` and `prelude` to `CodemodeToolOptions`, which Lykos uses to
  inject the `$` tagged template (`lykos/codemode/shell-tag.ts`, POSIX single-quoted interpolation
  routed through `bash`, with `.nothrow()`).
- `engine.codemode.ask` (default `false`, S8) requests one approval of the whole script before
  execution; a denial runs nothing and does not count toward the breaker.
- `edit_plan` / `apply_plan` (`lykos/tools/edit-plan.ts`, S9–S10) preview grouped edits and apply
  them atomically with a single approval showing one diff per group and the script that built the
  plan; each plan ID works once in its own session and is checked by the seal before any write.
- `lykos_script` (`lykos/delegate/mcp-server.ts`, D11) runs one script over MCP via the engine's
  faux provider with no LLM call, `background_after_ms: 0`, no breaker, D8 refusal on asks, and
  `background: true` + `lykos_status` for long runs.

## Consequences

- `engine.codemode.enabled` defaults to `false` while P24 is built and flips to `true` in the commit
  that closes P24 (D5, T326).
- `engine-builtins-off.test.ts` continues to verify that `builtin:codemode` (and `builtin:tool-search`,
  `builtin:mcp`, `builtin:llama.cpp`) never load through engine discovery; when `engine.codemode.enabled`
  is `true`, `codemode` loads from Lykos's own inline extension (`<inline:lykos-codemode>`).
- Engine changes remain isolated in `scripts/upstream/patches/` (`0034`–`0036`), keeping upstream
  imports idempotent.
