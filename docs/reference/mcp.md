# The MCP contract

This page is about Lykos as an MCP **server**. For the external servers a session uses as a client, see
[cli-and-config.md](cli-and-config.md) §3.0.

`lykos mcp` serves Lykos as an MCP worker over standard IO. This file is the contract: what a caller may
send, what it gets back, and how the server and the process behind each call talk. Decisions:
[ADR-0038](../adr/0038-each-mcp-call-runs-a-session-in-its-own-process.md); `ok` needs a passing verification. Source:
`lykos/delegate/mcp-server.ts` (the surface), `lykos/delegate/session-protocol.ts` (the wire),
`lykos/delegate/session-process.ts` (the runner) and `lykos/cli/session-child.ts` (the child).

Register it with a client: `claude mcp add lykos -- lykos mcp`, or `lykos export claude`, which writes the
same entry. Lykos is not on npm: never register `npx lykos`, which would run whatever package has that name. The client starts the server in the
project's directory, which is the workspace its calls run against.

## What a call does

Each call runs a **delegated session**: an ordinary Lykos session (its tools, gate, extensions,
mechanisms, ledger and credential pool) started in a `lykos session-child` process of its own. The server
runs no session itself, `lykos_script` apart: its script session has no model and runs in the server process. A session that crashes or hangs cannot take the server or another call down, and
two concurrent calls are two processes.

A call is the same session `lykos run` starts. Both build it through
`sessionInput` in `lykos/cli/run.ts`.

## Tools

`lykos mcp` exposes eight orchestration tools (the six asynchronous ones, `lykos_start`, `lykos_status`, `lykos_steer`, `lykos_stop`, `lykos_decide`, `lykos_script`, and the blocking `lykos_review_session` and `lykos_cycle`), dynamically discovered specialist tools (`lykos_<name>`), and four framed aliases (`lykos_implement`, `lykos_refactor`, `lykos_debug`, `lykos_review`), where an alias claimed by a specialist is that specialist's tool.

### How long a call takes

A specialist tool, an alias, `lykos_review_session` and `lykos_cycle` answer when their session ends: minutes, or hours
for a cycle. A client built on the MCP SDK gives a call 60 s unless told otherwise, and a cancelled call stops its session.
Raise the client's limit (Claude Code: `MCP_TOOL_TIMEOUT`, in milliseconds), or use `lykos_start` and `lykos_status`.

### Asynchronous Tools (T223)

Orchestrators can run sessions concurrently without blocking by using `lykos_start` and monitoring them with `lykos_status`:

- **`lykos_start`**: Starts an asynchronous Lykos session in the background and returns immediately with `{ session_id, state: "running", specialist }`. Requires `specialist` and `brief`. `model` (`provider/id`) and `effort` (`off` to `max`) set what it runs on, over the specialist's and the configured ones. Request parameters (`tool`, `label`, `mode: "auto"`) and unframed prompt assembly align directly with pure specialist tools.
- **`lykos_status`**: Polls or waits on one or more sessions. Accepts either `session_id` (single string) or `session_ids` (array of strings). Accepts `wait_seconds` (0 to 300) to block until sessions finish or ask a question. If `any: true` is set, returns as soon as any requested session finishes or enters the `waiting` state; otherwise waits until all requested sessions finish or the timeout expires. A session told to stop and still ending what it started is `stopping`. Returns `{ sessions }`, an array of `{ session_id, state, elapsed_seconds, turns, last_tool, cost_usd, unpriced_calls, question, result? }`. `state` is one of `"running"`, `"waiting"`, `"stopping"`, `"stopped"`, `"done"`, or `"error"`. While a session runs, `turns`, `last_tool`, `cost_usd`, `calls`, `input_tokens` and `output_tokens` are its live ones, `unpriced_calls` too, and `subagents` lists the subagents it has running at any level: `{ session_id, parent, specialist, turns, last_tool }`. Once it ends they are read from the ledger; `cost_usd` is null when every call is unpriced or no ledger exists, and `unpriced_calls` is the count of unpriced calls (0 when all calls are priced; null only when the ledger is unreadable). Once it ends, both are computed directly from the `calls` table so a pre-L3 row's 0 cannot leak through. When a session stops or completes, `result` carries its full result object conforming to the T220 result contract. Unknown session IDs return an error naming the unknown ID.
- **`lykos_steer`**: Delivers a steering message into an active session's running loop via `AgentSession.steer`. Requires `session_id` and `message`. If the session is currently in the `waiting` state, `message` answers the pending question: the session transitions back to `"running"`, `question` is cleared to null, and execution resumes. Refused with an error if the session is unknown or has already ended/stopped; the refusal explicitly explains that an ended session must be continued by resuming with `session_id`.
- **`lykos_stop`**: Aborts a running or waiting session gracefully, waiting up to 10 seconds for the runner to resolve before returning `{ session_id, state: "stopped" }`. One still ending what it started after that is `state: "stopping"` with `next: "wait"`; its branch stays locked until it has ended. It records the session in the ledger as stopped and resumable (`resumable = 1`, `notes = "stopped: lykos_stop"`), leaving already-ended rows untouched. Any held tree locks (`write_in_place`) are released. The session's result (retrievable via `lykos_status`) conforms to the T220 result contract: `outcome` is in the closed set (`unverified`, `ok`, `disputed`, `error`, `needs_answer`), `verification` is populated, and `next` does not recommend `review_or_accept` without passing verification.
- **`lykos_script`** (P24 T325, D11): Runs one Code Mode JavaScript script (`code`) inside a Lykos session of `specialist` (default `"general"`) without making an LLM call — the session is driven by the engine's faux provider scripted to issue one `codemode` call and end. Every nested tool call takes the real path (dispatcher, gate, seal, containment, archive, ledger). Because there is no human channel, any nested write/edit/bash that would ask is refused and the script sees an `Error` (D8). Runs with `engine.codemode.enabled: true`, `engine.codemode.background_after_ms: 0` (foreground only; `max_background` and `jobs.max_automatic_turns` do not apply), `engine.codemode.ask: false`, and no per-session breaker (`engine.codemode.breaker_failures` disabled). A subagent it starts with no `model` takes the one the session would have had, never the stand-in. If the process running a script dies or the script is stopped, call `lykos_script` again with its `session_id` and no `code`: the script runs again from its start, each `agent` call that had finished answers from the session's journal (`agents.jsonl` beside its transcript), one that was cut off goes on in its own session, and one that failed starts anew. Calls are matched by their arguments and their order, so a script whose calls depend on the clock or on chance starts new ones. Every other tool call runs again. Accepts `{ code?, specialist?, budget?, containment?, session_id?, request_id?, background? }`. Blocking calls return `{ outcome, session_id, result }`, and a client that cancels one stops the script; `lykos_stop` stops either kind; `background: true` returns `{ session_id, state: "running" }` immediately and the result is read via `lykos_status`. Counts against both `mcp.max_sessions` and `delegation.max_sessions`.

**Server Lifetime**: A started session dies with its server. When the MCP server closes or shuts down, all live sessions (both background and blocking) are aborted, marked stopped in the ledger with reason `"stopped: server shutdown"`, marked resumable, and any held locks are released.

**Async Tool Clash Rule**: If a project defines a subagent specialist whose tool name matches one of the async tools (`lykos_start`, `lykos_status`, `lykos_steer`, `lykos_stop`, `lykos_decide` — e.g. a specialist named `start`, `status`, `steer`, `stop`, or `decide`), the built-in async tool wins the name and the colliding specialist is skipped with a warning emitted to stderr.

**Specialist Tool Sanitization and Collision Rule**: Specialist names are sanitized to valid MCP tool names (`specialistToolName`). When multiple specialists produce identical tool names after sanitization, one deterministic winner is selected: an exact raw match for the sanitized tool suffix wins first; otherwise alphabetical precedence by specialist name (`localeCompare`) decides, keeping collision losers silent.

### Concurrency and Locks

- **`mcp.max_sessions`**: The maximum number of concurrent live sessions (both running and waiting background sessions from `lykos_start`, and blocking calls). No cap unless it is set. Can be configured in project or global `config.yaml` under `mcp.max_sessions`. Any attempt to start a session when live sessions equal or exceed this cap is blocked, naming the currently running session IDs.
- **`mcp.ask_timeout`**: Timeout in seconds for questions asked via `ask_coordinator` (T224). Defaults to `600`. When a background session remains in `waiting` past `ask_timeout`, the server sends the decide-alone notice (`lykos: coordinator ask timed out; decide alone: proceed with what you have or give_up`), transitions the session back to `running`, and records the question in `unanswered_questions`. In a blocking MCP call, any question asked by the session is immediately answered with the decide-alone notice and recorded in `unanswered_questions`.
- **`mcp.warm_pool`**: The number of pre-spawned `lykos session-child` worker processes kept idle to eliminate cold start latency (T226, ADR-0053). Defaults to `2`. Configurable in project or global `config.yaml` under `mcp.warm_pool`. A value of `0` disables pooling and spawns each child on demand. Pre-spawned children are keyed by `(workspace, trustSource)`. When `lykos mcp` starts, it pre-warms the pool if the workspace is already trusted; otherwise, the first call warms it. When an idle child is claimed by a call, the pool asynchronously refills. Dead idle children are purged without looping. When the MCP server shuts down, all idle children are terminated.
- **`write_in_place` tree lock**: Only one `write_in_place` session may run on a canonical workspace tree at any time, across every MCP server and `lykos run` (T243): the lock is a `tree_locks` row in the project ledger. Any conflicting session is blocked with a message naming the session holding the lock, and the result's `holder`. Read-only sessions bypass the lock. The lock is released when the session ends or is stopped; a session whose owner crashed keeps it until `lykos recover`.
- **`delegation.max_sessions`** (T243): the project's cap, counted from the ledger's `owners` rows whose owner is not `dead`, so `lykos run` and every server share it. No cap unless it is set ([ADR-0067](../adr/0067-subagents-are-on-by-default-two-levels-deep-and-uncapped.md)). With `mcp.max_sessions` the smallest wins; a refusal names the holders in `running`. A session's subagents count too, beside the session itself: one that finds the cap reached waits while another subagent of the same process is running, and is refused when none is, or when every one of those waits for a subagent of its own.
- **One delegation core** (T243, ADR-0060 amended): `lykos run` and these tools are front ends over the same admission, session child, result and ownership. Every session has an `owners` row: `lykos_status` answers for a session `lykos run` owns (read from the ledger), `lykos status` for one a server owns, and `lykos_stop` / `lykos stop` reach the other process's session through the row's stop flag, which its owner polls every 500 ms. `request_id` on a start makes a retry return the session it started (`duplicate: true`) instead of a second one. A session whose owner is gone is `crashed` with `next recover`; nothing takes it over by itself.
- **Recovering a crashed session** (T246): a session whose owner is `dead` stays `crashed` with `next recover` until `lykos recover <id>` continues it; nothing discards it. `recover` refuses an owner that is `alive` or `unknown`, naming its pid, and refuses while anything the session started is not confirmed stopped (T256): it never kills anything. It takes the session over with one conditional update of the `owners` row, keeping the tree lock with the session in the same transaction, so a second `recover` racing it loses and says so. The session continues with a standard turn: it was interrupted, calls marked interrupted have unknown outcomes, check the tree, then continue. Each recover counts a crash on the row (`crashes`); the sixth crash stops the session with `outcome error` and the reason, and lets its tree lock go.
- **Decisions** (T233, spec decision 17): `lykos accept|reject|merged|discard <id> --why <reason> [--cause <cause>]` record the coordinator's decision on a session in the ledger's `decisions` table, and `finding_decisions` holds what the review cycle did with each finding it forwarded, dropped or retired. `lykos review` (T235) writes `finding_decisions`: `forwarded` for a finding that blocks and `dropped` for one it set aside, under the session reviewed; the review cycle (T236) will add `retired`. `lykos_status` and `lykos status` return both on the session: `decisions: [{ id, ts, session_id, decision, cause, reason, actor }]` and `finding_decisions: [{ id, ts, session_id, cycle_id, finding_id, action, reason }]`, each absent when empty, oldest first. `cause` is null or one of Boxie's fixed list (see `docs/reference/cli-and-config.md`). `discard` is the one decision a crashed session takes (R6): it ends the row as `stopped` and lets the tree lock go, after confirmed quiescence, so `next recover` no longer applies. The same four decisions are one MCP tool, **`lykos_decide`** (`{ session_id, decision: "accept" | "reject" | "merged" | "discard", reason, cause?, actor? }`, spec decision 23): it runs the CLI's path (`decideAt`), so the checks, the refusals and the answer are the same. A refusal is an error result with `next`; a recorded decision returns the row, `crashed_session_ended` for a discarded crash, and `next` from the closed set: `decide` after accept (the merge is the decision left), `resume` after reject, nothing after merged or discard.
- **Limits (ADR-0060, amended 2026-10-31: fail-closed).** Nothing takes a session over by itself: not `wait`, not a restarted server. Only a `dead` owner is recovered, and only by hand; `unknown` never frees a lock, a slot or a session. There is no liveness endpoint, no epoch fence on ledger writes, and no `recover --force`: an owner that is `unknown` is resolved by the person, by ending that process. Capacity is per project (`delegation.max_sessions`, from owners not `dead`) and per server (`mcp.max_sessions`); there is no user-wide count. Ownership is in the project ledger, so two projects never see each other's sessions.
- **Context pack** (T248, spec decision 9): `files: [paths]` and `test: "<command>"` on a start give a new session a context pack after the brief: the project's rules and traps (the `The rules`, `Code quality` and `Traps` sections of `AGENTS.md`, or `AGENTS.md` and `CLAUDE.md` whole, within the same cap, when they have none of those headings; a base with neither says so in the pack, and a file the session's head already carries with the same text is named, not quoted), the glossary terms the task uses, the docs naming the files, their recent history and related tests, the verification command, and the task files pasted whole within 24,000 characters a file and 48,000 in all, read from the base commit (`base`, else the caller's `HEAD`), never a working tree, with every path absolute and rooted at the session's own tree. It is recorded in the ledger before the model runs, and `lykos_status` returns it for the session as `context_pack`: `{ base, root, bytes, recorded_at, entries: [{ kind, path? }] }`. Ignored on a continuation (`session_id`), which keeps its pack.
- **Test command in the session**: with `test`, the session may run exactly that command while it works, and is verified with it at the end. A continuation without `test` keeps the one its session started with.
- **Progress**: a call that carries a progress token gets a line for each step of the session and its subagents, `[<session>] <tool> <what>`.
- **Baseline** (T249, spec decision 9): a start with a verification command (`test`) records the command's run on the base commit (`base`, else the caller's `HEAD`), keyed by base sha, command, lockfile hash and platform, and reuses it for a later session on the same key. `lykos_status` returns it for the session as `baseline`: `{ status: "measured" | "unmeasured", reused, base, command, lockfile_hash, platform, recorded_at, kind?, exit_code?, failing?, tests_total?, reason? }`. `failing` lists failing tests by name for `node --test` and `cargo test`; `kind: "exit-only"` means the runner reports no tests and an empty `failing` says nothing. `unmeasured` carries a `reason` and no `failing`. Ignored on a continuation (`session_id`).
- **Spec check and rulings** (T259, ADR-0061, spec decision 24): a writable session (not read-only) has no separate spec-check session: its first step is the `spec_checked` tool ([below](#delegated-session-tools-t224)). Until it has recorded the check, the harness refuses every edit, write and shell command that is not provably a read, with the reason in the tool result, and does not start a subagent whose specialist is not `read_only`; `delegation.spec_check: false` turns the gate and the tool off. Each point the session lists is asked of the coordinator as an ordinary question (`Spec check: <point>`, so `wait --questions`, `steer` and `answer_question` work as for `ask_coordinator`), and the answer is a **ruling**. `rulings_from: [session ids]` on a start hands a new session the rulings of those sessions' checks after its brief, as a `# Rulings` section that binds it; a reviewer in a cycle names the implementer it reviews. A continuation is not gated again once the check is recorded. The result and `lykos_status` show the check as `spec_check`.
- **Seal from `sealed`** (T254, spec decision 10): `sealed: [paths]` on a start commits those files, as they are in the caller's tree, on the session's branch directly over the base as the writer commit, and seals exactly them before any model runs. The red check runs at the writer commit in a temporary worktree: `failing` or `failing-exit-only` lets the session run; `passing` ends the call with `outcome needs_answer`, flag `WEAK-SPEC` and `next answer_spec`; `error` ends it with `next fix_environment` and the runner's output. `red: false` skips the check, and the seal records `red_check: "skipped"`. `reseal: <commit>` with `session_id` seals the branch again at the commit that corrects a sealed test before the session continues (R9). A `write_in_place` or read-only session cannot carry `sealed`.
- **Confirmed quiescence** (T256): a session child whose owner went away aborts its session and runs its teardown (background jobs, guards, its container) before it exits, with a 30 s deadline for a teardown that hangs. A job that will not stop is reported on stderr, never dropped. Whether everything a session started is gone is answered from the ledger's `process_records` and the OS; `unknown` is never gone.
- **Steer and questions cross processes** (T244): `lykos_steer` on a session another process owns writes the ledger `inbox`, which the owner polls every 500 ms; `lykos steer` does the same from the CLI. A question from `ask_coordinator` is a `questions` row the moment it is asked, so `lykos_status` and `lykos status` show it in every process. A session `lykos run` owns waits for its answer like a started one; only a blocking MCP call decides alone at once.

### Specialists and Roles

Specialists with `role: primary` (such as `plan` and `build`) are omitted from the MCP tool list. A specialist marked `read_only: true` (e.g. `explore` or `review`) runs on the read-only child path: its tools are restricted to `read`, `grep`, `find`, and `ls` regardless of additions, its workspace mount is read-only, and mutating operations are denied. Writing specialists write on a worktree and `lykos/` branch of their own.

Specialist tool descriptions are drawn from the winning specialist file (fallback: `"Run the <name> specialist as a Lykos session."`), explaining containment, branching/read-only behavior, and session continuation (`session_id`). Pure specialist tools are never marked deprecated.

Prompt assembly for specialist tools passes `brief` unframed, appending `\n\nConstraints:\n<constraints>` when constraints are provided.

### Deprecated framed aliases and alias clashes

The four earlier framed tools (`lykos_implement`, `lykos_refactor`, `lykos_debug`, `lykos_review`) remain available as deprecated aliases for this release:
- `lykos_implement`: Framed implementation alias, deprecated in favor of `lykos_implementer` or `lykos_general`.
- `lykos_refactor`: Framed refactoring alias, deprecated in favor of `lykos_general`.
- `lykos_debug`: Framed diagnosis alias, deprecated in favor of `lykos_general`.
- `lykos_review`: Serves as both the framed alias and the tool for the `review` specialist. It retains its read-only floor, uses the winning review file's description, and accepts `model` for this release.

**Alias clash rule:** When a specialist's tool name matches an alias (e.g. `lykos_review`), the specialist's tool wins with no deprecation note, keeping the alias input schema for this release.

### Inputs

Specialist tools (`lykos_<name>`) accept sixteen inputs: `brief`, `constraints`, `budget`, `max_steps`, `request_id`, `sealed`, `red`, `reseal`, `files`, `test`, `rulings_from`, `containment`, `session_id`, `write_in_place`, `base`, and `scope`. They take no `model`, `provider`, or `specialist` inputs. The deprecated framed aliases additionally accept `model` and `specialist`.

| Field | Type | Supported Tools | |
| --- | --- | --- | --- |
| `brief` | string | All | **Required.** The task. |
| `constraints` | string | All | Added to the prompt after the brief. |
| `budget` | number | All | Per-run USD cap for this call. |
| `max_steps` | positive integer | All | Stop the session after this many model turns (a turn ends when its assistant message and tool results are in). The result's `note` says when the cap stopped it. Absent: no cap. |
| `request_id` | string | All | Your id for this request. A retry with the same id finds the session it started instead of starting another. |
| `sealed` | string[] | All | T254: test files, as they are in your tree, sealed before the model runs; see **Seal from `sealed`** above. |
| `red` | boolean | All | T254: `false` skips the check that the sealed tests fail; the seal records it. Default `true`. |
| `reseal` | string | All | T254 (R9), with `session_id`: the commit on the session's branch that corrects a sealed test; the branch is sealed again there before the session continues. |
| `files` | string[] | All | T248: the files the task is about. A new session is given a context pack built from them. |
| `test` | string | All | T248: the exact verification command the session may run; it is in the context pack. |
| `rulings_from` | string[] | All | T259: sessions whose spec-check rulings bind this one; a new session is handed them after its brief. |
| `containment` | `off` \| `auto` \| `required` | All | Where the session's commands run. Absent: `off`, unless the specialist or config names a level. A level below the user's or project's `containment.minimum` is refused before the session boots. |
| `session_id` | string | All | Continue that earlier session instead of starting one. Takes the `sessionId` of a previous result. |
| `write_in_place` | boolean | All | Opt in to writing in the caller's own tree instead of on a branch of its own. Ignored by read-only specialists. See [Where a writing call's work lands](#where-a-writing-calls-work-lands). |
| `base` | string | All | The branch a new worktree starts from. Ignored when `session_id` is given. Defaults to HEAD. |
| `scope` | string[] | All session tools | Optional list of glob patterns for repo-relative paths the change is expected to touch. A changed file outside scope raises an `OUT-OF-SCOPE` flag. |
| `model` | string | Deprecated aliases only | `provider/model` override. Ignored on pure specialist tools. |
| `specialist` | string | Deprecated aliases only | Specialist role to run. Ignored on pure specialist tools. `lykos_implement` with no specialist defaults to `implementer` when starting from a branch with an active seal, and `build` otherwise. An explicit specialist always wins. |

Only `brief` is required.

### Results

The tool result's text is one JSON object. `isError` is set only when `outcome` is `blocked` or `error` (not for `ok`, `disputed`, or `unverified`).

```json
{ "outcome": "ok", "answer": "...", "sessionId": "01a1...", "containment": "auto", "runtime": "docker",
  "commits": [{ "sha": "…", "subject": "…" }] }
```

| Field | |
| --- | --- |
| `outcome` | `ok`, `disputed` (run failed only on tests disputed/parked during the session), `unverified` (session finished with no verification command), `needs_answer` (session called `give_up` because a decision is required to proceed), `blocked` (refused before running: untrusted workspace, spend cap) or `error` (failed verification, runner error, or tampered seal). |
| `answer` | `ok`, `disputed`, or `unverified`: the session's final text, read from the session file's last assistant message. |
| `answer_is_self_report` | `true` whenever `answer` is present: text from an assistant turn is an agent's self-report and never counts as success on its own. |
| `question` | `needs_answer`: the specific question that caused the session to give up and must be answered to proceed. |
| `unanswered_questions` | `[string]`. Questions asked via `ask_coordinator` that timed out past `mcp.ask_timeout` (or were asked during a blocking call) and were answered with the decide-alone notice. Present when non-empty. |
| `reason` | `blocked`: why. |
| `message` | `error`: why, including a crashed child's exit and the tail of its stderr, or verification failure message. |
| `refusals` | `error`: refusal reasons when seal creation was refused on a test writer run. |
| `sessionId` | Present on every `ok`, `unverified` and `needs_answer`, and on an `error` whenever a session existed when it failed (a ledger row and a transcript), or the call was continuing one. A `blocked` call has none: it is refused before a session boots. Pass it as `session_id` to continue. |
| `verification` | Outcome of the verification command: `{ command, exit, outcome, output_tail }`. `command` is the command string or `null`; `exit` is the numeric exit code or `null`; `outcome` is `passed` (ledger outcome `success` and source `verification_command`), `failed` (verification command ran and failed), or `unverified`; `output_tail` is the trailing output (clamped to at most 2000 characters). Present whenever a session existed; omitted on calls refused before session boot. |
| `diff_stat` | Diff statistics against starting HEAD: `{ `files_changed`, `insertions`, `deletions` }`. Omitted when there is no branch and no in-place write. |
| `flags` | Session flags raised during the run: `[{ `flag`, `detail`, `files`, `session` }]`. `session` names the session that caused the flag. Absent when no flags fire. A flag sets `next` to `inspect_flags`. Contains at most one entry per flag kind. A read-only session's change raises none of `OUT-OF-SCOPE`, `SENSITIVE`, `STAND-IN` or `LEFTOVERS`:<br>- `OUT-OF-SCOPE`: changed files outside the provided `scope` input (repo-relative, forward slashes, matched using `matchAnyGlob`); the server's seal commit is not counted. A test file that only gains lines is in scope. The flag's `files` lists every changed file outside scope; `detail` describes the count.<br>- `SENSITIVE`: the change deleted a file, or touched one that can alter a build, an install, CI or the environment: manifests (`package.json`, `Cargo.toml`, `pyproject.toml`, `go.mod`, Gradle and Maven files, `CMakeLists.txt`, `Makefile`), lockfiles by whole name (`*.lock`, `*-lock.json`/`.yaml`, `*.lockb`, `*.lockfile`; a name merely containing `lock` is not one), `Dockerfile`s, `.env*`, `tsconfig*.json`, shell scripts, and anything under `.github/`, `.gitlab/`, `scripts/` or `migrations/`. `files` lists them.<br>- `STAND-IN`: a line the change added skips, focuses or disables a test (`it.skip`, `.only`, `.todo`, `xit(`, `@Disabled`, `#[ignore]`, `t.Skip(`), or adds `TODO`, `FIXME` or `debugger;`. `detail` quotes up to four.<br>- `LEFTOVERS`: the session ended with uncommitted changes and Lykos saved them as a commit on its branch; `detail` names the commit.<br>- `MISREPORT`: fires when a claim the session made with `claim` is `failed` (T234; the `detail` names each such claim and what the check saw), or when the model's `answer` contradicts the evidence: (1) `verification` outcome is `failed` and `answer` claims tests pass (matching `/\b(all )?tests? (now )?(pass|passed|passing)\b/i`, `/\bgreen\b/i`, or `/\bverification (passed|passes|succeeded)\b/i`); (2) `answer` contains a hex commit sha (matching `/\b[0-9a-f]{7,40}\b/i` with at least one digit) that is not a prefix of any sha in `commits` and does not resolve to a commit in the workspace repository (`git cat-file -e <sha>^{commit}`). The flag's `detail` names the sha. |
| `spec_check` | T259 (ADR-0061): `{ recorded_at, points }`. The check a writable session recorded with `spec_checked` before its first edit: `points` is `[{ point, ruling? }]`, each undecided point and the coordinator's ruling on it (no `ruling`: nobody answered in time and the session decided alone), empty when nothing was undecided. Absent when the session recorded none: it then made no edit, since the harness refuses them (a read-only session, and any session with `delegation.spec_check: false`, records none). |
| `claims` | T234 (ADR-0059, ADR-0061): the harness's verdict on each claim the session made with the `claim` tool: `[{ id, text, check, verdict, reason, uncontained?, base?, regression? }]`. Present only when the session made a claim; a claim written as text in `answer` is not one (R15, R24). `verdict` is `verified` (the check ran and the claim held), `failed` (it ran and the claim is false), or `unchecked` (it could not run: the command was not found or timed out, the test runner reports no test names, the project is not trusted and containment is off, or the session wrote in the caller's own tree and left changes there that are not committed, which no check at a commit can see; work it committed in place is checked at the caller's `HEAD`). `check` is the check as recorded, except that a reproduction is reported as `{ kind, file, fails, content_chars }` (the ledger holds its text). `reason` says what the tools saw: never the session's words. `uncontained: true` marks a check that ran on this machine, with containment off, on a project the user's trust store holds. `base` is for a reproduction only: `{ verdict, reason }` where `verdict` is `passes` (the named tests pass at the base commit), `fails` (they fail there too) or `unknown` (the lockfile differs between base and head, or the base could not run it); `regression: true` is a reproduction that fails on the branch and passes on the base. A `failed` claim raises `MISREPORT`. |
| `next` | Recommended next action for the coordinator: a token from the closed set (first match wins in precedence order): <br>- `fix_environment`: when `outcome` is `blocked` or an unended runner error occurred.<br>- `inspect_seal`: when `seal` status is `tampered` or `tamper_attempted`.<br>- `resolve_test_dispute`: when `outcome` is `disputed`.<br>- `answer_question`: when the run is paused awaiting an answer.<br>- `inspect_flags`: when session flags were raised.<br>- `review_or_accept`: when a seal was `created` by the session (red verification is expected there).<br>- `continue_with_failure`: when `verification` outcome is `failed`.<br>- `run_verification`: when `outcome` is `unverified` or verification is missing.<br>- `review_or_accept`: when verification `passed` and the seal is `intact`.<br>- `answer_spec` (T254): with flag `WEAK-SPEC`, when a test named in `sealed` already passes, before any model ran.<br>- `recover` (T246): in `lykos status` and `lykos wait` for a session whose owner is gone; continue it with `lykos recover`.<br>- `wait`: a session or cycle is still running under a live owner (`lykos status`, `lykos steer` and `lykos stop`, and a decision, recover or cycle refused for that reason); read it again once it ends.<br>`approve`, `triage` and `resume` (T235): the tokens a review ends with (see `lykos_review_session` below). `approve`, `answer_spec`, `triage`, `answer_question`, `decide`, `fix_environment` and `recover` (T236): the stops of a review cycle (see `lykos_cycle` below); `decide` is produced by a cycle that reached a cap or stalled, and by `lykos accept`. `SEALED-EDIT` (T232): the seal guard vetoed a write to a sealed path or restored a sealed path that a tool, a background job or the verification command changed; its `files` name the paths. `SAME-FAMILY` (T235): a review whose reviewer is the implementer's model family because its alternate is too; it names the reviewer. Reserved flag with no producer yet: `REVIEW-EDIT`. A client reading a result must accept every listed value. |
| `containment` | The level the session **used** (`off`, `auto`, `required`). `auto` that found no runtime reports `off`. Present on `ok`, `disputed` and `error` outcomes where containment was realized. |
| `runtime` | `docker` or `podman`, when commands ran in a container. Present on `ok`, `disputed` and `error` outcomes where a container was used. |
| `branch` | The `lykos/` branch the work is on. Present on every `ok` that wrote on a worktree, and, with `commits`, on a `blocked` or `error` whose branch holds commits. Absent when the session wrote in place or did not write. |
| `commits` | `[{ sha, subject }]`. On a branch: every commit on it the caller's HEAD did not have when the call began, newest first, including the ones earlier calls on the session made. Writing in place: the commits the session made through `commit`, oldest first. Omitted when there are none. |
| `write_in_place` | `true` when the session wrote in the caller's own tree. |
| `note` | What the caller should know about where the work is: what writing in place gave up (no branch, or no repository and so no commits), or changes the session left uncommitted that were committed onto the branch so they were not lost. |
| `skipped_extensions` | Everything withheld from a project that is not trusted in the user store, as a list of strings. Each is one of these forms: `name@version` for a project extension (the bare name when it has no version); `provider <name>: !command credential` or `provider <name>: !command header <key>` for a `!command` the project declared on a provider (the user's own `!command` is not listed and stays); `engine package <source> (install withheld; ...)` for a package in the project's `.lykos/config.yaml` (`engine.packages`); and, from #49, a project config command or level: `project hooks[0] (post_tool): command withheld`, `project feedback.command withheld` (likewise `gate.command`, `gate.rerun_command`, `eval.python`), `project lsp.servers.<name>: command withheld`, `project post-edit check "<command>" (discovered from the project) withheld`, `project gate check "<command>" (discovered from the project) withheld (commands run on the host)`, `project containment.level: <asked> withheld (kept <level>)`. Present on `ok`, `blocked` and `error` results when something was skipped. |
| `denied` | `[{ kind, detail, rule }]`. Any action that would prompt an interactive user for approval is denied in a delegated session (nobody is there to ask) and recorded here with the rule or mode tier that refused it. Present on `ok` and `error` outcomes where a gate ran; omitted when empty. |
| `seal` | Seal verification or creation report: `{ status, paths, contained, attempts, disputes }`. `status` is `created` (after a `seal.writers` specialist committed tests), `intact`, `tampered` (paths lists modified sealed paths), `tamper_attempted` (when denied actions touched sealed paths), or `none` (when seal files exist in the repo but not on this branch). `attempts` lists `[{ tool, detail, paths }]` of denied modifications touching sealed paths, and (T232) of sealed paths the guard restored (`tool: "restore"`). `disputes` lists parked/disputed tests. Present whenever seal files exist in the repository; omitted when the repo has no seal files. |
| `disputes` | `[{ test: { file, describe, name }, reason, evidence, status }]`. Tests parked via `dispute_test` during the run. `status` describes the dispute's resolution: `"open"` (parked and awaiting resolution), `"escalated"` (escalated to parent session or orchestrator), `"upheld"` (resolved and sealed test updated), or `"rejected"` (reviewed and test confirmed correct). Present whenever seal files exist in the repository; omitted when the repo has no seal files. |

The optional fields are omitted, not null, when they do not apply. A caller written before they existed
sees `outcome`, `answer` and `sessionId` as it always did.

### Delegated Session Tools (T224)

When Lykos runs as a delegated session under MCP (`session-child`), three resident tools are available to communicate with the coordinator, and a writable session has a fourth, `spec_checked`:

- **`ask_coordinator`**: `{ question: string }`. Asks the coordinator one specific question when a choice would change what is built. Pauses the session and puts it into the `waiting` state until answered via `lykos_steer`. Blank or whitespace-only questions are refused with an error. If `mcp.ask_timeout` expires before an answer arrives (or immediately if running in a blocking MCP call), the session is instructed to decide alone with available information, and the question is recorded in `unanswered_questions`.
- **`give_up`**: `{ question: string }`. Ends the session immediately without further model calls, producing outcome `needs_answer` and next token `answer_question`. Blank or whitespace-only questions are refused with an error. Continuing the session with `session_id` and the coordinator's answer in the `brief` resumes work.

- **`claim`** (T234, ADR-0059, ADR-0061): `{ text: string, check: object }`. Records something the session says is true of its work, with a check the harness runs itself after the session ends, in a temporary worktree at the final head (a reproduction also at the base commit); making that worktree runs no git hook of the project. The harness runs the check, never a reviewer, and its verdict is in `claims`. `check` is one of:
  - `{ kind: "line", path, line, text }`: line `line` (1-based) of `path` contains `text`. Read by the harness, no shell.
  - `{ kind: "search", pattern, matches, paths? }`: exactly `matches` lines match the regular expression `pattern`, in the tracked files (under `paths`, when given). Read by the harness, no shell.
  - `{ kind: "command", command, exit }`: `command` exits with `exit`. Runs in the bash Lykos resolves (T247).
  - `{ kind: "reproduction", file, content, fails }`: `content` is written to the new file `file` and run through `seal.test_command` with `{files}`; the tests named in `fails` (by title, by suite and title, or by file, suite and title) must fail. A file already at `file` with the same text (line endings aside) is run as it stands; one with other text is never replaced, and the verdict is `unchecked`; so is a `file` whose path goes through a link out of the worktree (a tracked symlink, the `node_modules` link to the main checkout), and nothing is written there. A runner that reports no test names (an exit-code runner) cannot say which test failed, and a reproduction file that does not load (a syntax error, a missing import) never ran, so either verdict is `unchecked`.

  A check that runs project code (`command`, `reproduction`) runs in the container when containment is on. With containment off it runs on this machine behind a recorded spawn guard on a project the user's trust store holds, marked `uncontained`; on a project it does not hold (a one-run `--trust-workspace` flag does not count) it is not run and the verdict is `unchecked` with the reason. The limit on one check is the verification timeout (15 minutes); one that overruns is `unchecked`, a `search` included (its pattern is matched on a worker thread the limit can stop). Before a check's worktree is removed, everything the check started is killed and confirmed stopped (T256); a process that cannot be proven stopped, a proof that fails with an error, or a container that cannot be removed keeps the worktree and the reason says so (on Windows, a worktree that cannot be renamed because a process still holds it counts as not proven free). A command that leaves its process group on purpose (a daemon) escapes the guard's tree, as ADR-0060 states for every guarded command; containment is the full answer. An invalid `check` (a path outside the repository or in `.git`, a pattern that is not a regular expression, an exit code no process gives, a reproduction naming no failing test) is handed back at once with the accepted shapes and nothing is recorded.

- **`spec_checked`** (T259, ADR-0061): `{ undecided: string[] }`. A writable session's first step: it records its reading of the task (missing acceptance criteria, unclear scope, no test command, a sealed test that contradicts the task) before it changes anything. `[]` means nothing is unclear. Each point is asked of the coordinator at once, in order, as the question `Spec check: <point>`; the answer comes back in the tool result as a ruling, and a timeout notice (`mcp.ask_timeout`, or a blocking call) is recorded as a point with no ruling and the session decides it alone. At most 8 points of at most 1000 characters; a malformed list (not a list, a blank point, too many or too long points) is handed back with nothing recorded. A session has one check: a second call is answered as already recorded. Use `give_up` instead for a point that blocks all work. Present only in a writable session with `delegation.spec_check` on. What is refused until it is recorded: `edit`, `write`, `ast_edit`, `commit`, `eval`, `rewind`, any call the tool registry says changes files (direct or through `tool_call`), and a `bash` or `powershell` command the command classifier does not call a read (so a build or test run is refused too, with the reason), and a subagent (`agent`, `delegate`, `new_context`) whose specialist is not `read_only`. Reading, searching, `claim`, `ask_coordinator` and `give_up` are not.

- **`finding`** (T235, ADR-0061): `{ text, severity, basis, check? }`. A reviewer's record of one defect in the change it reviews, in a session started by `lykos review` or `lykos_review_session` and no other. `severity` is `low`, `medium`, `high` or `critical`; `basis` is the `path:line` or the criterion the finding rests on; `check` is a claim check (the shapes above) that the harness runs on the reviewed branch and that must hold there while the defect is present: a reproduction's named tests fail, a command exits the code the defect gives. A finding is stored in `findings`, not `claims`, so a check that does not hold is a false positive (`review_false_positive`), never a `MISREPORT`. A malformed finding is refused with the shapes, and nothing is recorded.

`ask_coordinator`, `give_up`, `claim` and `finding` are non-mutating on the caller's tree and remain available in read-only sessions and when custom tool lists are configured (`finding` in a review only); `spec_checked` is in writable sessions only.

### `lykos_review_session` (T235)

`{ target, task?, note?, base?, max_steps?, request_id? }`: the MCP front end of `lykos review` (spec decision 23). It runs the same core (`runReview` in `lykos/delegate/review.ts`), so the target, the base, the reviewer, the checks and the rules are the CLI's, and it blocks until the review is done. The result is `{ outcome, reviewer, reviewed, findings, counts, flags?, next }` as documented for `lykos review` in `docs/reference/cli-and-config.md`; a review that could not run is `outcome: "error"` with the reviewer's message and `next fix_environment`. `task` is a path relative to the project. The reviewer's session is owned by this server's process in the ledger and counts against `delegation.max_sessions`. Annotations: not read-only, not destructive, not idempotent, open world (it calls a model, and the harness runs the findings' checks on this machine or in a container).

### `lykos_cycle` (T236)

`{ target, task?, note?, base?, max_steps?, add?, forward?, drop? }`: the MCP front end of `lykos cycle` (spec decisions 13 and 23). It runs the same core (`runCycle` in `lykos/delegate/cycle.ts`), so the loop, the steps written before they act, the request ids, the rulings, the caps from `delegation.cycle_*` in config and the result are the CLI's, and it blocks until the cycle stops. `target` is a session id (starts a cycle) or a cycle id (resumes one that stopped); every other field works at both. The result is `{ outcome, stop, message, cycle_id, target, reviewer?, rounds, fixes, counts?, steps, items?, triage?, question?, flags?, next }` as documented for `lykos cycle` in `docs/reference/cli-and-config.md`; `next` is the stop: `approve`, `answer_spec`, `triage`, `answer_question`, `decide` or `fix_environment` (and `recover` or `wait` from a refusal, `outcome: "error"`). A cycle's sessions run with decide-alone off. They are the server's own sessions, owned by this process like a `lykos run`'s, so a server that dies leaves the cycle `crashed` and `lykos recover <cycle>` continues it; the warm pool is kept (ADR-0053). There is no MCP tool for `recover`: it is the CLI's.

A session whose model call failed after its ledger row was written (a provider outage mid-run, a 402 on the first call) has outcome `error`, the provider's `message`, and `next: fix_environment`, beside whatever verification ran: the task did not finish. Any other error on a session that had already ended once (a killed child) carries `runner_error`, the error's message, beside the outcome the session's ledger row gives it. A cycle reads either as an environment error.

### Where a writing call's work lands

The permission mode and posture decide: `lykos_implement`, `lykos_refactor` and `lykos_debug`
run in `auto`, which writes and approves its own writes because nobody is there to ask; `lykos_review`
runs as a read-only session (`readOnly: true`, specialist `review`), which does not write. `lykos run` takes permission
modes through `--mode` (`manual`, `accept-edits`, `auto`, `full-access`; ADR-0041) and defaults to `auto`.

- **A writing mode** works on its own worktree and a `lykos/<session id>` branch, never in the caller's
  tree. The worktree is at `~/.lykos/worktrees/<project id>/<session id>`, made under a lock through the
  protected git helper, and is removed when the call ends. The branch is never deleted. Changes the
  session left uncommitted are committed onto the branch before the worktree goes. Files the session wrote that git ignores (logs and reports included) are copied to `~/.lykos/worktrees/<project id>/<session id>.ignored` first, and the result `note` names that directory. Dependency and build caches (`node_modules`, `__pycache__`, `.venv`, `.tox`, `*.egg-info`, and `dist`/`build`/`target`/`out`/`coverage` at the root or a package root) are not saved, and the note names which were left out. If git cannot list the ignored files, the worktree is kept and the note says so. The container mounts
  the worktree at `/work` with the main repository's git directory read-only beside it, so `git status`,
  `diff` and `log` work inside. The worktree starts from the caller's HEAD (or `base` when specified): uncommitted changes in the
  caller's tree are not in it.
- **The project's own skills and prompts** that git does not track (`.lykos/skills`, `.lykos/prompts`) are copied into the worktree, so the session sees what it would in place. Config, the ledger and trust stay at the project's root.
- **A continuation** (`session_id`) recreates the worktree from the branch and adds commits to it. A session id returned by a context-limit successor reaches the same branch. Two
  calls on one session cannot hold the worktree at once: the second is refused with an `error`.
- **`write_in_place`** writes in the caller's tree. There is no branch; the result has
  `write_in_place: true` and a `note`.
- **Without a repository** (no git, or a folder that is not one) a writing call is refused before a
  session starts, naming `write_in_place`. With it the session writes in place with no commits and no
  `commit` tool, and the `note` says so. A repository with no commit yet is refused too: there is
  nothing to branch from.
- **A read-only session** (`readOnly: true`, e.g. `lykos_review`) gets a read-only mount and needs no worktree or git.

### Continuing a session

`session_id` continues the way `lykos resume` does: the same session id and task, the earlier turns
replayed, and the new brief run as the next message. A session id that does not exist, or one `lykos
resume` would refuse, returns `error` with the reason resume gave and starts nothing.

Resume's paid-context confirmation is skipped: over MCP there is no one to ask, so passing `session_id` is
the caller's confirmation (ADR-0038).

## Progress

A client that sends a progress token with the call gets MCP `notifications/progress`: `progress` counts up
from 1, and `message` says what happened: `session starting`, then `session running, Ns elapsed` at the
heartbeat interval (15 seconds by default, `LYKOS_SESSION_PROGRESS_MS` to change it). A continuation first
says `continuing session: the replayed context's size and price are unmeasured ...`. Resume's own figure is
a characters/4 estimate, so none is reported; the real cost is in the ledger once the first call is recorded. Progress keeps a
long call from reaching a client's 30-minute stdio abort. A client that sends no token gets none.

## Cancelling and Server Lifetime

When the client cancels a call, the call's process is stopped (aborted through its signal).

When the server closes or shuts down:
- The runner process for each live session is aborted (via `AbortController.abort()`).
- Each live session's state is marked `stopped`.
- Any session with an open row in the ledger is recorded as stopped and resumable (`resumable = 1`, `notes = "stopped: server shutdown"`), leaving already-ended rows untouched.
- Any held tree locks (`write_in_place`) are freed.

## Trust

The server checks the workspace is trusted before starting a process, and a workspace that is not is
`blocked`. It passes how it established trust to the child as `LYKOS_TRUST_SOURCE`. That is a claim: the
child reads the user trust store itself, so the claim can let a project the store does not hold through
the gate as `flag` and cannot make it `stored`. Only `stored` (or `prompt`, an answer given in the trust
prompt) trusts a project's own code: its `lsp` binaries and its own extensions. `flag` passes the gate and
nothing more, so for a project the store does not hold the session skips the extensions declared in the
project's `.lykos/config.yaml` and withholds that layer from Engine (so an `engine.packages` entry there is
never installed), and the result lists them in `skipped_extensions`. Default extensions and the user's own
extensions load either way. A project `!command` credential or header in the provider config is dropped the same way, since Engine runs
it on the host. The project config's own command fields go the same way (#49): `hooks[].command`,
`feedback.command` (and the post-edit check Lykos would find in `package.json`), `gate.command`,
`gate.rerun_command`, the gate's `npm test` found in `package.json` (only when the session runs on the host; in a container it stays), every `lsp.servers.*` entry the project declared, every `mcp_servers.*` entry of the project, and `eval.python` are ignored
in favour of what the user's and shipped layers give, and a project `containment.level` below what the
user's layers resolve to (`off` when none names one) is ignored. The caller's `containment` argument
and the user's own config are not the project's and still apply. A child spawned by an untrusted delegated session is held to the same rules. An untrusted delegated session also loses what Engine gates on project trust: the project's
`.lykos/skills`, `.lykos/prompts`, `.lykos/themes`, `.agents/skills`, and its `SYSTEM.md` and `APPEND_SYSTEM.md`.
Engine packages listed in the project's `.lykos/config.yaml` (`engine.packages`) are named as `engine package ... (install withheld)`:
a delegated session never loads Engine packages (it boots Engine with `noExtensions`), so trusting the project
lets Engine install them but does not load them. The trust check uses the project's root, not the worktree a
writing session works in (#36).

## The wire between the server and the child

For anyone writing a runner or reading a transcript. UTF-8 JSON Lines: one object per line, `\n`
terminated.

The server starts `node <entry script> session-child` with the workspace as its working directory
(`dist/cli.js` built, `cli.ts` under tsx in a checkout; never a `.cmd` shim, which cmd.exe would cut at a
newline), then:

1. **Server to child, on stdin: one `request` line,** then stdin stays open. Subsequent lines sent to stdin deliver steering messages as JSON lines:

   ```json
   {"type":"steer","message":"focus on the failing test case"}
   ```

   ```json
   {"version":1,"tool":"lykos_implement","workspace":"/p","prompt":"…","label":"lykos_implement",
    "model":"p/m","budgetUsd":0.5,"maxSteps":40,"requestId":"…","containment":"required","newSessionId":"…","sessionId":"…","writeInPlace":true}
   ```

   `version`, `tool`, `workspace`, `prompt` and `label` are required; for a new session, the server mints a unique identifier and sends it as `newSessionId`. Continuations send `sessionId` and omit `newSessionId`. `maxSteps` is a positive integer step cap; `requestId` is the caller's own id for the request (a cycle step sends its cycle id plus step id), a non-empty string. A request with either malformed is refused. The rest are omitted when unset.
2. **Child to server, on stdout: `progress` lines, then one `result` line.**

   ```json
   {"type":"progress","message":"session running, 15s elapsed"}
   {"type":"result","result":{"outcome":"ok","answer":"…","sessionId":"…"}}
   ```

   `result` carries the object a tool result carries. The child exits after it.
3. **stderr** is free text. The server relays it to its own stderr and keeps the tail for a crash report.

Rules:

- **stdout carries the protocol and nothing else.** `lykos/io-mode.ts` owns it (`protocol` mode): it
  hands the child the writer for frames and sends any other write (a `console.log`, a dependency banner) to
  stderr. A stdout line that is not a frame is
  ignored by the server and kept for the crash report.
- **The server never forwards the child's stdout.** In MCP mode its own stdout belongs to the transport.
- **No result is an error.** A child that exits, is killed, or never writes a `result` produces an
  `error` outcome naming the exit code or signal and the tail of its stderr.
- **A child whose stdin closes after the request is read stops.** It does not run on as an orphan.
- **After the `result` line the server closes the child's stdin,** and kills a child still alive five
  seconds later.

## What a call does not do yet

- A child does not yet inherit a parent session's containment level (#35).
