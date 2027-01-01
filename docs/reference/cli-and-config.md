# Lykos — CLI & Configuration Reference

**Companion to:** `docs/reference/telemetry.md`
**Status:** Living reference specification for the CLI and configuration system.

---

## 0. Filesystem & State Layout

Lykos stores all local runtime state inside `.lykos/` at the repository root and `~/.lykos/` globally.
It never writes its own state to `.pi/`.

```text
~/.lykos/
  config.yaml                  User global configuration overrides
  run/                         The engine server: engine.key, engine.log, engine.sock (Linux)
  projects.json                Registry of known projects and roots
  tui/prompt-stash.jsonl       lykos-tui's stashed prompts, the last 50 (`LYKOS_TUI_DIR` moves tui/)
  tui/state.json               lykos-tui's theme, recent models (the last 10), favorite models, pinned sessions,
                               and the transcript toggles and verbosity

.lykos/                        Project-local state (gitignored except tracked policies)
  config.yaml                  Project configuration overrides
  ledger.db                    SQLite telemetry ledger (WAL mode)
  today.json                   Ephemeral daily spend cache
  running/                     Ephemeral index of open sessions (one marker file per running session)
  history.json                 Prompt history, the last 500: lykos-tui reads and writes it
  memory/
    failed-approaches.md       Active human-accepted mistake memories
    proposals.jsonl            Agent-proposed memory queue
  sessions/<session-id>/
    meta.json                  Session metadata, runtime, and git state
    transcript.jsonl           Append-only event transcript
    live.json                  Live heartbeat and spend snapshot
    artifacts/                 Spilled outputs, diffs, and verification logs
```

---

## 1. CLI Commands

The `lykos` executable provides the following commands:

| Command | Purpose |
|---|---|
| (none) | Open lykos-tui: `lykos [--model\|-m <model>] ["<first prompt>"]`. The prompt is one quoted argument with a space in it |
| `init` | Initialize `.lykos/` in current directory and register in `~/.lykos/projects.json` |
| `doctor` | Local verification of declared extensions, auth, ledger, and configuration, and of the container runtime containment would use: each candidate's version, and whether the first that answers can start a container with memory and cpu limits using the arguments a session uses (a runtime that is absent is a warning, a failure under `containment.level: required`; an invalid `containment.runtime` is a failing check). On Windows a Podman machine that is rootless or not on the `cgroupfs` manager gets the fix printed (T178; containers/podman#29749, microsoft/WSL#41492). It fails with "git is not installed" when no `git` binary is on `PATH`, since checkpoints, project identity, the repo map and `commit` all need one (T170, T179). It names the resolved bash, the one every delegated host shell and harness check runs in, and fails with the fix when none resolves (T247). It also reports, among other things, how many flaky tests the session gate has recorded (a warning, never a failure; T167) |
| `run <prompt>` | Execute a prompt as a delegated session (flags: `--interactive`, `--yes`, `--model`, `--tools`, `--budget`, `--containment off|auto|required`, `--network open|none`, `--mode manual|accept-edits|auto|full-access`, `--in-place`, `--task`, `--specialist`, `--output-style`, `--effort`, `--no-subagents`, `--events`, `--trust-workspace`). `--effort off\|minimal\|low\|medium\|high\|xhigh\|max` sets the thinking effort over the specialist's and the configured one. `--events` prints the session and its subagents as JSON lines while they run: `turn`, `tool_start`, `tool_end`, `text`, `subagent_start` and `subagent_end`, each with its `session`, then the result as the last line with `"type": "result"`. Both are refused with `--interactive`. Subagents are on; `--no-subagents` switches them off ([ADR-0067](../adr/0067-subagents-are-on-by-default-two-levels-deep-and-uncapped.md)). A delegated session is the standalone session (same boot, gate, extensions, P4 mechanisms, ledger and credential pool) whose containment defaults to `off`; the `--interactive` conversation defaults to `off`. Containment resolves from `--containment`, the specialist, project config, user config, then that default (the parent session joins after the argument with `spawn`, T182, #35). A level below `containment.minimum` is refused before boot, naming the floor and the file that set it. The output ends with the level used and the runtime (`containment: auto in docker 29.6.2, image ...`, or `containment: off (commands ran on this machine)`). `--shape` is retired (T185, #38): it is refused with a message pointing here, and `--containment off` is what `--shape standalone` did. `--containment` and `--network` are refused by `--interactive` (exit 1), which takes `containment.level` and `containment.network` from config. A delegated session runs in an explicit permission mode (`--mode`, default `auto`: `manual`, `accept-edits`, `auto`, `full-access`; ADR-0041). A read-only session (e.g. `readOnly: true` or review specialist) gets a read-only mount. `auto` approves its writes with nobody to ask, because the session works on a worktree and `lykos/` branch of its own (T184, #37): the output names the branch and its commits, and the caller's tree is not touched. `--in-place` writes in the caller's tree instead. Outside a git repository a writing session is refused unless `--in-place` is set, which writes with no commits. An MCP call starts the same session with the mode its tool names (`docs/reference/mcp.md`). `--in-place` is refused by `--interactive` (which operates on the working tree directly). `--mode` is accepted with `--interactive` and persists as the project's permission mode (ADR-0041). `lykos init` leaves `containment.level` unset; a project that already carries `level: off` keeps it only when the user store trusts the project (#49), and otherwise a delegated session ignores it and keeps the level the user's layers give (the delegated default `auto` when they name none). The task can also come from `@path` files (each added as Engine's `<file name="…">` block; an image is sent as an image part, T268) and piped stdin (read for a lone `-`, or when stdin is a pipe and nothing else gave a task), in the order stdin, files, argument; after `--` the next argument is the task verbatim. An `@path` written inside the prompt attaches the file too, under the workspace's path rules; a missing one is an error, and a model without image input refuses an image (`docs/reference/sessions-and-archive.md` §2.5). On Windows a multi-line task goes in as `@task.md`: a `.cmd` launcher (`npm run`, `npx`, `lykos.cmd`) cuts an argument at its first newline and drops the rest (`lykos/cli/brief.ts`) |
| `run` | `lykos run <task.md \| brief>` (T243): a delegated session through the delegation core, owned by this process, which blocks until the result and prints it as JSON (the MCP result contract, with `next`); progress goes to stderr. Meant to run in a coordinator's background shell. A `.md` argument that exists is a task file (§3.1): its body, the issues it names, and its verification command form the brief; `steps:` is the step cap, `files:` and `scope:` the scope. `--max-steps n` caps model turns and the result reports `steps` from the same count (R13); five turns before a cap over ten the session is steered once to finish the edit in hand and record its claims or findings (Boxie's `WRAP_MIN`); `--request-id id` makes a retry return the session it started; `--base ref`; `--rulings-from id[,id]` hands the new session the spec-check rulings of those sessions (T259). The brief travels on the session child's stdin, never as an argument (G19). An unknown flag is an error (R19); no arguments with nothing piped prints the usage (G12). Refused when no bash resolves (T247). `--interactive` is the terminal UI and prints no JSON |
| `status` | `lykos status <id>... \| --all` (T243): delegated sessions' state, owner (`run` or `mcp`, its pid and liveness), question, result, context pack (T248) the harness's verdicts on the session's claims (`claims`, T234) and its spec check (`spec_check`, T259), read from the project ledger, so a session any process started is seen. A review cycle's id (`cycle-xxxxxxxx`) is read the same way: its row is returned beside the sessions as `cycles` (`state` `running`/`stopped`/`done`/`crashed`, `stop`, `rounds`, `fixes`, the step it is in, its result), and a cycle whose process died is `crashed` with `next recover`, with `--all` too. JSON with `next`: `recover` for a session or a cycle whose owner is gone (`crashed`), `answer_question`, `wait`, or the result's own. No arguments prints the usage |
| `wait` | `lykos wait <id>... [--any] [--questions] [--timeout s]` (T243): blocks until the sessions and review cycles end (with `--any`, the first), from any process; a session whose owner died wakes it as `crashed` with `next recover` (R4). With `--questions` (T244) it returns as soon as one asks a question nobody has answered, never on one already answered (G8), with `questions` and `next answer_question`. JSON with `next` |
| `steer` | `lykos steer <id> -m <message\|->` (T244): messages a live delegated session from any process, through the ledger inbox its owner polls; the message answers its open question. `-m -` reads stdin. A session that ended is refused with `next resume` (`recover` when it crashed). JSON with `next` |
| `continue` | `lykos continue <id> -m <message\|-> [--max-steps n] [--request-id id] [--reseal <commit>]` (T244): resumes an ended delegated session on its branch with a new message, owned by this process; blocks and prints the result like `lykos run`. `--reseal <commit>` (T254, R9): the commit on the session's branch that corrects a sealed test; the branch is sealed again there, advancing its active seal, before the session continues |
| `recover` | `lykos recover <session-id\|cycle-id> [-m <message\|->] [--max-steps n] [--add <text>] [--trust-workspace]` (T246): continues a crashed delegated session (its owner is `dead`) owned by this process, after confirming everything it started is stopped; a live or `unknown` owner is refused by pid, and it never kills anything. One conditional takeover of the `owners` row: a racing recover loses and says so. The session continues with the standard interrupted turn (`-m` adds to it); the sixth crash stops it. A run refused before it starts (the project cap, say) gives the row back: no crash is counted and the session stays crashed. A session that is the running step of a review cycle is refused with `next recover` and its `cycle_id`: recover the cycle, which recovers the session in place. Blocks and prints the result like `lykos run`, with `recovered: {from_pid, crashes}` | **A review cycle (T236, G10):** the id of a cycle whose process died is recovered the same way, fail-closed: refused while the owner is alive or unknown, naming its pid; refused while anything one of its sessions started is not confirmed stopped; ownership moves with one conditional update of the `cycles` row (a second recover racing it loses and says so, `next wait`; the sixth crash stops it, `next fix_environment`). The cycle then continues from its last written step. The step that was running finds its session by its request id (`<cycle id>.<step id>`): a session whose owner died is recovered in its own session with the standard turn, a session that ended is read, and only a step that never started its session starts one, so no second fixer or reviewer is ever started. `-m`, `--max-steps` and `--add` work as at a resume of the cycle |
| `accept`, `reject`, `merged`, `discard` | `lykos <decision> <id> --why <reason> [--cause <cause>] [--actor <name>]` (T233, spec decision 17): records the coordinator's decision on a delegated session in the ledger's `decisions` table, with the cause, the reason and the actor (default `coordinator`). `--cause` is one of Boxie's fixed list: `worker_careless`, `worker_scope_creep`, `ctx_missing`, `env`, `other`, `review_false_positive`, `scope_too_narrow`, `model_limit`, `worker_ignored_rule`, `spec_vague`, `worker_misreport`; any other value is refused with the list. A command with no arguments prints its usage and the causes (exit 2). A session that ended takes any decision, as often as the coordinator decides; a live session, or one whose owner is `alive` or `unknown`, takes none (`next wait`). A crashed session (owner `dead`) takes only `discard` (R6), and only once everything it started is confirmed stopped (T256); the discard ends its row as `stopped`, lets its tree lock go, and records the decision in one transaction, so it is no longer `crashed`, and a `recover` racing it loses. Nothing is ever killed. JSON with `next` from the closed set: `decide` after `accept`, `resume` after `reject`, none after `merged` or `discard`. The same decisions are the MCP tool `lykos_decide` (spec decision 23). `lykos status <id>` shows the history as `decisions`, and the review cycle's findings as `finding_decisions`. `note` and `refs` are P21 |
| `bench` | `lykos bench import <instance> --out <dir> [--dataset <hf-dataset>] [--from <row.json>]` and `lykos bench check <instance> [--repo <dir>] [--ref <ref>] [--python <exe>]` (T258, P18 spec decision 22). `import` reads one row of a SWE-bench-Live dataset (default `SWE-bench-Live/Windows`) from the Hugging Face datasets server, or from a saved row with `--from`, and writes `<dir>/repo`, the repository fetched at the instance's base commit alone on a branch `main` (one commit, no remote: no later commit is reachable), and `<dir>/task.md`, a task file whose body is the issue's problem statement and nothing else (`red: false`, no `test:`). The row itself, with the test patch, the gold patch and the FAIL_TO_PASS and PASS_TO_PASS lists, goes to `~/.lykos/bench/<instance>/instance.json`, a shipped secret path every session is denied. `check` runs after the session ends: a temporary worktree at `--ref` (default `HEAD`) of `--repo` (default the working directory), the test patch applied, the dataset's rebuild, test and print commands run in PowerShell (`pwsh` off Windows), the print output parsed by the dataset's Python `log_parser` (`python -I`, or `--python`), and FAIL_TO_PASS and PASS_TO_PASS graded. A dataset test name is matched as written, else by a key that drops whitespace and non-ASCII and collapses repeated characters, since the dataset's names were read off a wrapping Windows console. The outcome goes to the project ledger's `bench_results` (telemetry §2) and is printed as JSON; exit 0 resolved, 1 unresolved, 2 error. The dataset's commands run on the host, uncontained: they are the benchmark repository's own build and tests. |
| `review` | `lykos review <id|branch> [--task <file>] [-m <note|->] [--base <ref>] [--max-steps n] [--request-id id] [--trust-workspace]` (T235, ADR-0061, spec decision 13): one reviewer reads a session's change (its `lykos/<id>` branch) or a branch or commit of the project, and each defect it finds comes back as a claim the harness has checked. Blocks until done and prints JSON with `next`; exit 1 only when the review could not run. **Target and base:** the diff is the base the session was admitted with (`session_bases`, R16) against the branch's head, whatever the project's HEAD is now; `--base` names another commit; a branch no session made falls back to its merge base with HEAD and the result says `base_source: "merge-base"`. A target with no branch (an unknown id, a read-only session, one that wrote in place) or nothing beyond its base is an error. **Reviewer:** the `review-both` role, `models.roles.review-both`, swapped for `review-both-alt` when its model is the implementer's family (the model the ledger holds for the session); when the alternate does not differ either, the result carries `SAME-FAMILY` naming the reviewer. It is read-only, bound by the implementer's spec-check rulings (`--rulings-from`), given a context pack of the changed files read at the base and the baseline of the verification command, and its brief holds the task (`--task`'s body, else the brief the session was given), the diff (20 lines of context, cut at 60000 characters), and the instructions to look for special-casing (W2) and to judge the acceptance criteria and the tests' adequacy, not only the checks it was handed. **Findings:** the reviewer records each with the `finding` tool (severity, basis, and a claim check expected to hold on the branch); the harness runs the checks in temporary worktrees (`command` and `reproduction` run project code under the rules of a claim's check; a reproduction also runs at the base), and a rule decides. A finding **blocks** when a `command` or `reproduction` check held on the branch and the defect is not the base's or the baseline's (a reproduction that also fails at the base, or names a test the baseline already has failing, is dropped as not this change's); it is **dropped** when its check ran and did not hold (cause `review_false_positive`), when it is low and has no reproduction (W7), or when its check only confirms the line it cites and it is low; it goes to **triage** when it is medium or worse and has no reproduction, or its check could not run. Blocks are recorded in `finding_decisions` as `forwarded`, drops as `dropped`; triage is left to the coordinator. **Result:** `{ outcome, reviewer: { session_id, role, model, swapped? }, reviewed: { session_id?, branch, head, base, base_source }, findings: [{ finding_id, severity, text, basis, check?, disposition, why, cause?, verdict?, reason?, uncontained?, base?, regression? }], counts: { blocks, triage, dropped }, flags?, next }`. `flags` are the change's own (`SENSITIVE`, `STAND-IN`, `LEFTOVERS`, and `OUT-OF-SCOPE` against `--task`'s scope), each naming the session that made the change and none the read-only reviewer (R23), plus any the reviewer's own run raised. `next`: `triage` when any finding is left to triage, else `resume` when any blocks, else `inspect_flags` when there are flags, else `approve`. A reviewer that cannot run (an unavailable model, a launch failure, a refused admission) is `outcome: "error"` with the reviewer's own message and `next fix_environment`, and no `findings` (R14). The same review is the MCP tool `lykos_review_session`. **Engine (ADR-0062):** with `delegation.review_engine: ocr` the reviewer is open-code-review, run once on base..head in a detached worktree of the head with the same reviewer model, its key and URL resolved by Lykos and handed in by environment; the result's `reviewer` carries `engine`, its comments are findings with no check (so medium or worse is triage, low is dropped), its usage is one `calls` row (`phase` `ocr_aggregate`) and its JSON is the reviewer's transcript. A run that writes no result is `outcome: "error"` with OCR's own message (R14). The split into spec and standards reviewers and the fixing loop are the review cycle (T236) |
| `cycle` | `lykos cycle <session-id\|cycle-id> [--task <file>] [-m <note\|->] [--base <ref>] [--max-steps n] [--add <text>] [--forward <finding-id,...>] [--drop <finding-id,...>] [--trust-workspace]` (T236, ADR-0059, ADR-0061, spec decisions 13 and 18): the review cycle. Code drives it; no model decides what happens next. Blocks until it stops and prints JSON; exit 1 only when it could not run (`fix_environment`, a refusal). A session id starts a cycle on that session's change (its `lykos/<id>` branch, against its stored base); a cycle id (`cycle-xxxxxxxx`, from the result or `status`) resumes one that stopped, and **every option works at both** (G6). **The loop**, each step written to the ledger as `started` before it acts: **review** (round 1: one reviewer, as `lykos review`, reads the whole change), **judge** (the harness runs every finding's check; blocks, triage or dropped), **fix** (the implementer's session is continued with every open item at once, whole (R20): each finding's text, basis and its scenario, a reproduction's whole file and the tests that must pass, even when the text is empty; it must keep each reproduction, unchanged, as a test at the path it names (a kept file with other text is refused by the proof step, which then stops `fix_environment`), and run the proofs and their neighbours green), **proof** (the proof suite, the reproductions of every finding ever proven in the cycle, is rerun at the new head: one that no longer fails retires its finding, one that fails again is open again), **recheck** (the same reviewer session reads the fix's diff and records what is still wrong or new), **judge** again. A step that starts a session passes `request_id` = cycle id + step id; the cycle starts nothing it does not need (R8): one reviewer, no baseline of its own (the reviewer's brief carries the implementer's), no proof step without a reproduction, no recheck without a fix. **Stops**, the result's `stop` and `next`: `approve` (nothing open; `flags` of the change ride with it); `answer_spec` (the session ended with WEAK-SPEC); `triage` (findings without a reproduction that matter, medium or worse: resume with `--forward <id,...>` to hand them to the fixer or `--drop <id,...>` to set them aside, each recorded in `finding_decisions` under the cycle; a finding left undecided keeps the stop); `answer_question` (a session of the cycle asked a question nobody answered within `mcp.ask_timeout`: sessions in a cycle run with decide-alone off, so the question stays open and the session stops; resume with `-m <answer>`, which becomes a ruling and continues that session); `decide` (a cap was reached or the cycle stalled; the open items are in the result); `fix_environment` (an environment or provider error in a step stopped the round before any test ran, G3 and G4: no proof, no recheck; resuming reruns that step only, and a fix that failed on the environment is not one of the fixes counted); `recover` (the cycle's process died: `status` shows it, `lykos recover <cycle>` continues it). **Rulings:** a question a cycle's session asks and the coordinator answers (with `steer`, or with `-m` on resume) is a ruling for the fixer, the recheck and every later reviewer, besides the implementer's spec-check rulings the reviewer is already handed. **Caps** (G11, W3), from one place and no flag: `delegation.cycle_max_rounds` (5; the reviews, round 1 and every recheck), `delegation.cycle_max_fixes` (3) and `delegation.cycle_stall_after` (2; the rounds in a row that leave no fewer items open than the round before); any of them reached with items open stops with `decide`, naming the key, and raising it in config lets a resume go on. **Options:** `--task` the task file whose body, scope and files the change is judged against (kept on the cycle; given at a resume it replaces); `-m` a note to the reviewer (and the fixer), or the answer to the open question; `--base` the commit the change is judged from; `--max-steps` the cap on each session the cycle starts; `--add` one more item for the fixer, whatever the review finds (it is handed once, with the next fix); `--forward` and `--drop` the triage decisions. Result: `{ outcome, stop, message, cycle_id, target: { session_id, branch, head, base }, reviewer?, rounds, fixes, counts?, steps: [{ step_id, kind, round, state, session_id? }], items? (decide), triage? (triage), question? (answer_question), flags?, next }`. The same cycle is the MCP tool `lykos_cycle`; `lykos recover` continues a crashed one. With `delegation.review_engine: ocr` (ADR-0062) round 1 reads base..head and each recheck reads the fix's own commits, both with open-code-review, its findings filed under round 1's reviewer; its findings reach the fixer through triage (`--forward`). The split into spec and standards reviewers, fresh attempts and escalation are P21 |
| `stop` | `lykos stop <id>` (T243): asks the owner of a session or a review cycle to stop it through the ledger, which the owner polls; waits up to 10 s. A stopped cycle's step ends with it, and `lykos cycle <cycle-id>` runs that step again. JSON with `next` |
| `mcp` | Start Lykos as an MCP worker server over standard IO. Each tool call runs a delegated session (the one `lykos run` starts) in a `lykos session-child` process of its own, so a crash or a stray write cannot reach the server or its stdout. Its tools, inputs and results are in [mcp.md](mcp.md). Takes no arguments; progress streams as MCP notifications. [mcp.md](mcp.md) is the contract |
| `session-child` | Internal: the process one MCP call runs in. It reads one JSON request line on stdin and subsequent steer lines, and writes JSON progress, question, and result lines on stdout. Not for typing; started by `lykos mcp` |
| `serve` | `lykos serve [--idle SECONDS]` (P5 #35): the engine server the new TUI connects to, on a named pipe (Windows) or a Unix socket (Linux) open only to this user. Exits after `tui.server_idle_seconds` (`--idle` overrides) with no client and nothing running. A client starts it when none answers; a second one finds the first and exits 0. See [engine-server.md](engine-server.md) |
| `server-session` | Internal: the process one engine server session runs in, started by `lykos serve` with an IPC channel |
| `show <session-id>` | Print or inspect an archived session transcript, with the gate's command, verdict, exit code, the flaky tests its rerun found (and whether the session edited their file) and a bounded output excerpt, which credential served the session's calls per provider (`pool credential <label>`, or `no pool credential (<auth mode>)` for a key from outside Lykos's pool, from the ledger's `calls` rows; `--json` carries `credentials`; T186), the commits the session made through `commit` (short id, subject and file count, `files unmeasured` where the count could not be taken; `--json` carries `commits` with the id as recorded - the full id, or the abbreviated one git printed when the full one could not be read - the message and files changed or null; T179), and the turns that changed files with the checkpoint before each (a turn with none is flagged missing; a delegated session's removed worktree falls back to the repository holding the ledger, where the checkpoint ref lives); each post-edit run with the text the model saw on failure; the `edit` tool's calls, successes and failures with the post-edit failures per successful edit (`edit calls`), and its failures by reason (`edit fails`: `not_found`, `not_unique`, `overlap`, `unread`, `stale`, `other`, the non-zero ones; `unmeasured` where the transcript cannot say, T168); seal events from the session and its child sessions (`--json` carries `seal_events`); each `/rewind` and the undone branch it left, or the turns a summarize replaced and its note, their turns and prompts (`--json` carries `rewinds`; T263, T265); and the task list as the session left it |
| `resume <session-id>` | Resume an existing session, continuing its conversation transcript: its active branch, without the turns a rewind undid (T264). `--fork` (T266) continues instead in a copy of it at its current point, a new session (`forked_from` the session and its last turn, the same task), and leaves the session as it is (`sessions-and-archive.md` §2.1.1) |
| `session [--all] [--json] [--filter <text>]` | List what has been run |
| `task [list\|name\|abandon]` | Project tasks: `lykos task list`, `lykos task name <id> "<name>"`, `lykos task abandon <id>` |
| `search <query>` | Substring search across archived session transcripts |
| `archive` | Compress historical sessions past retention hint |
| `verify <session>` | Record whether a session worked, by exactly one of `--cmd "<command>"` (run here; its exit code decides), `--yes` or `--no` |
| `extensions [list\|install]` | `list` shows every extension declared in `extensions:` and `lykos_extensions:`, which list it came from, its version, whether it is installed on this host, and whether it is a default extension shipped inside Lykos. `install` installs every declared-but-missing one at its exact version into the Engine host directory; defaults are never installed, and a second run does nothing |
| `rewind` | Git checkpoint inspection and rollback; each checkpoint is listed with its hash and the session and turn it belongs to. `lykos rewind <hash>` restores by any unambiguous hash prefix of at least 4 characters; `lykos rewind <n>` by index (0 is the newest), which shifts as checkpoints are written. An unknown or ambiguous hash restores nothing. Inside an interactive session, `/rewind` (and Esc Esc) rewinds code, conversation or both to before an earlier prompt, including one from before a `lykos resume`, which rebuilds the session from its transcript, or summarizes the conversation from it (`sessions-and-archive.md` §2.2.1; T263, T264, T265) |
| `seal [subcommand]` | Sealed TDD operations: `key init` (generate Ed25519 keypair, commit public key at `.lykos/seals/keys/<key_id>.pub`, save private key to `~/.lykos/seal-keys/<key_id>.pem`, or under `LYKOS_HOME_DIR` when it is set), `create [<commit>] [--branch <name>]` (verify all sealed tests fail with assertion failures in clean worktree using detected reporter adapter (`node:test`, `vitest`, `cargo`, or the weaker exit-code fallback), prune merged seal files whose seal commit is reachable from base and supersede active seals in history whose tests changed, commit `.lykos/seals/<branch>.json`, record ledger event), `status [--branch <name>] [--json]` (verify active seals against committed public keys and check for staleness/tampering), `verify [--branch <name>] [--commit <sha>] [--working-tree]` (verify active seals via git and signature checks, exit non-zero on tampering, and record verified/tampered ledger event; a branch rewritten without the seal the ledger holds for it fails; the base branch is the local one or `origin`'s copy, and a seal whose base has no history here fails verification; `--working-tree` (T232) also compares the explicit sealed paths in the working tree and the index against the seal commit, which the commit comparison alone cannot see), and `hook install` (install or update a Git `pre-push` hook running `lykos seal verify` for every pushed ref without overwriting custom hooks) |
| `cost` | Rollup and analysis of session costs (`--since`, `--compare`, `--by`), summed from the recorded calls. A call on a model with no verified price has no figure: a sum with only such calls reads `$?`, one that mixes them reads its known part and `+?` |
| `tools` | Tool registry, measured schema cost and measured dispatch counts (`--since`). Reports only — it demotes nothing, and a window with no data reads `unmeasured` rather than `0` |
| `hud` | Render one-shot HUD statusline or diagnostics (`hud --statusline`) |
| `watch` | Terminal full-screen monitoring surface |
| `theme` | Preview and inspect terminal UI color themes |
| `agents` | List or inspect specialist agent markdown definitions |
| `export <session> [file]` | The session's conversation as Markdown (sessions-and-archive §2.4), to `file` (relative to the working directory) or, with no file, to stdout. Takes an id or unique id prefix; works on ended and archived sessions |
| `export claude [--global]` | Export exposed specialists as Claude Code agents: writes a marked Haiku shim per specialist whose effective role is subagent or all (an absent role means all; project beating user beating shipped; only primary is hidden) to `<agents>/lykos-<name>.md`, delegating to MCP tool `mcp__lykos__lykos_<name>` and returning the tool's result unchanged. Specialist names are sanitized to MCP tool names (`specialistToolName`); when multiple specialists sanitize to the same tool name, exact raw name matching the sanitized suffix wins first, otherwise alphabetical precedence (`localeCompare`), keeping collision losers silent. Specialists colliding with reserved async tools (`lykos_start`, `lykos_status`, `lykos_steer`, `lykos_stop`) are omitted with a warning to stderr matching `lykos mcp`. Project scope writes to `<cwd>/.claude/agents/` and adds `mcpServers.lykos` to `<cwd>/.mcp.json` (preserving other entries, creating if missing, refusing unparseable JSON without overwriting). `--global` writes to `~/.claude/agents/`, never touches `~/.claude.json` or project files, and prints the user-scope `claude mcp add` command. An unmarked `lykos-*.md` file is never overwritten (refused, named on stderr, exit 1 while writing remaining files) and never deleted. Re-running regenerates marked files from current specialists and prunes stale marked shims whose specialist is no longer exposed (including now-ineligible reserved tools) |
| `config codemode` | Each `engine.codemode` value and the layer that set it (P24 T310) |
| `config roles [--json]` | Each role in `models.roles`, the model it runs on, and the layer that set it (`defaults`, `global (<path>)`, `project (<path>)`, `env`, `flags`) (T239) |
| `budget [show\|set]` | Show current caps or set cap values in `.lykos/config.yaml`. The day cap counts what ended sessions spent today and what running ones have spent so far, known prices only: no cap stops a model without a price, and the first subagent on one says so. At a cap, `on_exceed: stop` refuses new runs and `warn` says so and goes on; `max_concurrent_delegates` always refuses |
| `stats [--since 7d]` | Code Mode script calls and failures per model |
| `memory [list\|add\|forget]` | Manage project mistake memory entries |
| `acp [--model PROVIDER/ID] [--trust-workspace] [--yes]` | The Agent Client Protocol on stdio, for an editor or an orchestrator that speaks it ([acp.md](acp.md)) |
| `prompt --show` | Display the assembled system prompt head block and tool schemas (flags: `--specialist`, `--output-style`, `--context`, `--tools`, `--no-subagents`, `--json`); also prints the specialist stream message in its own labelled section (ADR-0044) |
| `version` / `--version` | Print Lykos version and pinned Engine runtime version |
| `help [<command>]` / `-h` | Usage; `lykos help <command>` and `lykos <command> --help` print one command's |

---

### 1.1 `lykos-tui` (P5)

`lykos` with no arguments runs `lykos-tui` in the current directory (P5 #52), and so does
`lykos run --interactive` in a terminal (P5 #55: the TypeScript TUI is gone). `lykos` asks to trust an untrusted workspace on the terminal
first, and passes `--trust-workspace` when the trust was not read from the store. The
binary is `LYKOS_TUI_BIN`, else a source build at `target/release/`, else the prebuilt one `npm install`
fetched into `vendor/tui/<platform>-<arch>/`. Its server command is this Node and this `lykos`, so it needs
no `lykos` on `PATH`. Prebuilt binaries exist for `win32-x64`, `linux-x64` (static, musl), `darwin-arm64` and
`darwin-x64` (macOS is tested in CI only, never run by a maintainer): the `tui`
workflow builds them and publishes them as the GitHub release `tui-v<version>` of the Cargo workspace's
version, with `SHA256SUMS`; `scripts/tui/install.mjs` (the postinstall) checks the checksum and fetches
once per version. A failed fetch leaves `npm install` passing and says how to get one.

`lykos-tui [--cwd DIR] [--model PROVIDER/MODEL] [--trust-workspace] [--mini] [-s|--session ID]`: the
Rust TUI ([ui.md](ui.md) §5). `--cwd` is the workspace (default: the current directory), `--model` the
model its sessions start with (default: the config's), and `--trust-workspace` starts a session in
a workspace not yet trusted. `--mini` writes the transcript into the terminal's scrollback under a
footer, and `-s` resumes the session with that ledger id. It finds the engine server through `LYKOS_ENGINE_DIR` and starts it
with `LYKOS_SERVE_CMD` when none answers. It keeps its stash in `LYKOS_TUI_DIR` (default `~/.lykos/tui`).

## 2. Configuration Precedence

Configuration resolves across six distinct layers (evaluated in ascending order):

1. **Shipped Defaults:** Compiled in `lykos/config/defaults.ts`.
2. **Global Config:** `~/.lykos/config.yaml`.
3. **Project Config:** `.lykos/config.yaml`.
4. **Specialist Config:** Selected specialist layer (instructions, read_only, tool limits).
5. **Environment Variables:** Documented override variables.
6. **CLI Flags:** Explicit command-line arguments.

For `containment.image` only, the global image does not rank by layer: it sits below the project's
`.devcontainer/devcontainer.json` (specialist, project config, devcontainer, global config, default).

Sections are merged **key-by-key**. A higher layer that specifies `budget.per_run_usd` leaves the lower
layer's `budget.per_day_usd` intact rather than wiping the section.

### 2.1 Output Styles Precedence (ADR-0045)

Output styles resolve independently of `config.yaml`, discovered by filename (`<name>.md`):

1. **Shipped:** `lykos/output-styles/<name>.md` (compiled into `dist/output-styles/`).
2. **Global:** `<globalDir>/output-styles/<name>.md` (default: `~/.lykos/output-styles/`).
3. **Project:** `.lykos/output-styles/<name>.md`.

Precedence is `shipped < global < project`. The active output style is named by `output_style` in `config.yaml`, overridden by `--output-style <name>` on `lykos run` and `lykos prompt`, or switched mid-session via `/output-style [name]`.

### 2.2 Permissions and Permission Modes (ADR-0041, ADR-0057, T209)

Permission modes (`manual`, `accept-edits`, `auto`, `full-access`) persist per project in `~/.lykos/permissions.json` (keyed by project ID).
On first run for a project, the permission mode defaults to **Manual**.

- **Manual**: runs reads without asking; asks before edits, writes, and commands, and once before `web_fetch` opens a new site. In a delegated run, where nobody can answer, that fetch is refused.
- **Accept Edits**: runs reads, file writes, edits, and file operations (`mkdir`, `touch`, `mv`, `cp`) without asking; asks before removals and commands.
- **An MCP tool** is asked about in all three. "Always" remembers that one tool, by its full name, for the project; Auto, Manual and Accept Edits all honour it. In a delegated run, where nobody can answer, it is refused unless Auto finds it remembered.
- **Auto**: runs reads, file writes, edits, read-only commands, the session's own non-destructive verification command (ADR-0057), and remembered patterns without asking; asks once before other ordinary commands to offer remembering the pattern; always asks before destructive commands.

**Permission modes cannot be set in `config.yaml`**. Setting `mode` or `permissions.mode` in global or project `config.yaml` is rejected during configuration loading with an error directing the user to `/permissions` or `--mode`.

In interactive sessions, the `/permissions` slash command (and `/mode`) manages project permissions:
- `/permissions`: bare shows the live mode, outside access rules, extra allowed directories, remembered command approvals, and path rules enforcement status (`path rules: enforced for file tools; commands <enforced|best effort>`).
- `/permissions mode <manual|accept-edits|auto|full-access>`: set and persist the project's permission mode.
- `/permissions outside <read|write> <ask|allow|deny>`: set and persist rule for access outside project root.
- `/permissions dir <add|remove> <path>`: add or remove an extra allowed directory for this project.
- `/permissions revoke <pattern|all>`: revoke remembered approvals for this project: a command pattern, a site as `web_fetch:<host>`, or an MCP tool by its name.
- `Shift+Tab` is reserved and no longer cycles modes (reserved for specialist cycling in T216).

---

## 3. Configuration Keys (`config.yaml`)

A key Lykos does not know, a value of the wrong type or an unknown choice stops the start, with the key and the file
named: a misspelt cap or containment key would otherwise be no cap and no containment. A key with nothing after it is
the same as the key left out. Keys an older Lykos had still load and do nothing.

```yaml
version: "0.1.0"

# Third-party Engine extension declarations
extensions:
  - name: "pi-cache-optimizer"
    version: "2.8.6"
    scope: ["hop0"]
  - name: "lykos-repo-map"     # a default extension: ships in Lykos, at its version; omit it to switch it off
    version: "0.0.1"
  - name: "lykos-continuation" # a default extension: the `continue` context strategy (extension-policy.md §4)
    version: "0.0.1"
  - name: "lykos-self-compact" # a default extension: the `self-compact` context strategy (extension-policy.md §4)
    version: "0.0.1"

# Lykos extension declarations (T147) — packages written against Lykos's own
# extension API (docs/reference/extension-policy.md §3). Same entry shape and
# rules as `extensions:`: exact versions, order is load order, a layer that sets
# the list replaces it. Shipped with the default `lykos-reviewer` (T149); a list
# without it switches the reviewer off.
lykos_extensions:
  - name: "lykos-reviewer"     # a default extension: ships in Lykos, at its version
    version: "0.0.1"
  - name: "my-lykos-ext"
    version: "1.0.0"
    scope: ["hop0"]           # optional, default [hop0]

# Providers configuration
providers:
  deepseek:
    auth_mode: "api_key"
  anthropic:
    auth_mode: "api_key"
  omniroute:                  # a custom provider: an endpoint of one's own
    auth: api_key
    api: openai-responses
    baseUrl: "http://localhost:20128/v1"
    models:
      - id: "antigravity/gemini-3.8-flash-tiered"
        # The effort levels the model offers, any of: auto, none, low, medium, high, xhigh, max.
        # `auto` sends no effort, so the endpoint decides; `none` asks for no reasoning.
        # Left out (with no `reasoning:`), the model offers all seven; `reasoning: false` offers none.
        efforts: [auto, none, low, medium, high]
        # contextWindow: 200000   # what the model reads at most, when the endpoint's own figure is known
        # maxTokens: 32000        # what one reply may use, reasoning included (32,000 when left out)

# Models and routing defaults
models:
  default: "deepseek/deepseek-flash"
  roles:
    scout: "deepseek/deepseek-flash"
    worker: "deepseek/deepseek-v4-pro"   # a session whose specialist has no role of its own; left out, it runs on `default`
    # T239: a role named after a specialist is that specialist's model, below --model and the
    # specialist file's own provider/model. The P18 roles default to Boxie's models (boxie.conf,
    # Boxie 5e8561c), reached through an `omniroute` provider (and `opencode` for the free lane)
    # that must be declared under `providers:`:
    implement: "omniroute/antigravity/gemini-3.8-flash-high"
    implement-alt: "omniroute/deepseek/deepseek-flash-max"
    quick: "opencode/deepseek-v4.1-flash-free"
    quick-alt: "opencode/glm-5.3-flash-free"
    review-both: "omniroute/deepseek/deepseek-flash-high"
    review-both-alt: "omniroute/antigravity/claude-opus-4-6-thinking"
  fallback: { chain: [], max_switches: 1 }

# Spending limits
budget:
  per_run_usd: 0.50
  per_day_usd: 5.00
  max_concurrent_delegates: 3
  on_exceed: "stop"           # "stop" refuses new runs | "warn" says so and goes on

# Telemetry destinations
telemetry:
  hud: true
  ledger: ".lykos/ledger.db"
  prices: "builtin"

# Architectural mechanism flags
flags:
  delegation: true
  retrieval: false            # the setting of the lykos-repo-map default extension (extension-policy.md §4)
  proactive_compaction: true
  routing: false
  draft_verify: false
  cache_stable_head: true
  output_diet: true

# Compaction settings. `threshold` is a share of the model's context window:
# where `continue` stops and what the context-budget notice names. The old
# snip knobs (`snip_after_turns`, `snip_max_bytes`) are gone: the host's
# snip-then-prune module was deleted (backlog X1) and the delegate container
# that still read them is deleted with the rest of the old path (T185).
# `supersede_reads` overwrites an earlier `read` result that a newer read of the
# same file has made stale (a selector-free read supersedes a ranged one, never
# the reverse); `drop_useless` overwrites a result whose tool flagged it useless
# (`details.useless: true`; `lsp` sets it on an empty lookup). Both are on by
# default and prompt-cache-guarded: a result is rewritten only when at most
# 8 000 tokens follow it, or once the last model response is older than the
# cache retention plus a minute's margin. Retention: 5 minutes on the Anthropic
# api and 1 hour elsewhere; with `LYKOS_CACHE_RETENTION=long`, 1 hour on Anthropic
# and 24 hours elsewhere. The rules run in the `lykos-prune` default extension:
# its entry in `extensions:` is its only on/off switch. See ADR-0039.
# `method_order` is the compaction methods in the order they are tried when a
# compaction runs, each falling through to the next when it fails or has nothing
# to give: `note` (the compaction an agent's `self_compact` note asked for),
# `handoff` (a side call, with no tools and the live turn's cache key, that
# writes the note from the template when Engine compacts and the agent left none),
# `shake` (drops old tool results, no model call) and `summary` (Engine's own
# summary, always the end whether listed or not). Unknown names are ignored,
# with a line on stderr. It runs in `lykos-self-compact`, so it applies where
# self-compact is the active context strategy. See ADR-0040.
compaction:
  threshold: 0.8
  supersede_reads: true
  drop_useless: true
  method_order: [note, handoff, shake, summary]

# Repository map retrieval
retrieval:
  repo_map:
    max_tokens: 1500
    max_files_per_dir: 6

# Post-edit feedback loop
feedback:
  enabled: true
  command: ""                 # auto-discovered if empty (e.g. npm run typecheck)
  timeout_seconds: 120
  max_output_bytes: 4000
  slow_disable_seconds: 45

# Verification gate (outcome='success' writer)
gate:
  enabled: true
  command: ""                 # if empty: npm test (package.json test script), cargo test, go test ./..., or python3 -m pytest (python on Windows; pytest config or conftest.py)
  timeout_seconds: 900        # T176: a run past it is killed (SIGTERM) and recorded as fail, exit code 143, never NULL
  gate_read_only_sessions: false
  rerun_failures: true        # T167, ADR-0030: rerun only the failed test files, once; false turns it off
  rerun_command: ""           # e.g. "npx vitest run {files}"; empty derives one from a node/tsx --test script

# Skills. No cap by default (ADR-0029): set max: N to load only the first N discovered
skills:
  enabled: true

# T217 (ADR-0045): output style name ("default", "minimal", etc.)
output_style: "default"

# T168 (ADR-0031): one editor, exact text replacement, and `read` numbers every line. A `read` whose
# `limit` is under 150 lines reads 150 from the same offset (Boxie's READ_MIN_LINES). `edit.mode` was
# removed; a config that still sets it fails to load, naming the key. The one key left:
edit:
  require_read: false         # true: `edit` and `write` to an existing file are rejected unless this
                              # session has read it (a partial read counts) and it has not changed since
                              # that read or since the session's own last edit/write of it. A new file is
                              # exempt. Rejected before the approval gate, with nothing written. Must be
                              # a boolean. No specialist key: specialists inherit it.

# Web search provider (P10.7, ticket 24). Shipped as `auto`, which needs no key:
#   1. brave       — only if BRAVE_SEARCH_API_KEY is set
#   2. perplexity  — only if a Perplexity key is in the credential pool or PERPLEXITY_API_KEY
#   3. exa         — Exa's hosted MCP endpoint, https://mcp.exa.ai/mcp; keyless,
#                    or with EXA_API_KEY if that is set
#   4. duckduckgo  — DuckDuckGo's no-JS results page, https://html.duckduckgo.com/html/
# A backend that fails (network error, timeout, non-2xx, a challenge page, zero
# usable results, or a gate denial) hands the query to the next; the result
# says which backend answered ("via exa"), and if all fail it lists each
# one's reason. Every host is put to the gate as a network read before it is
# contacted. Results are titles, URLs and snippets only — nothing is summarised.
# `auto` has no endpoint or key variable of its own; `endpoint` and `key_env`
# apply to an explicit provider — "brave", "perplexity", "exa" or "duckduckgo" —
# which uses only that backend. An explicit brave or perplexity with no key
# answers with a sentence naming these settings and sends nothing, as before.
# The key itself is never written here, only the name of the variable that holds it.
web:
  search:
    provider: "auto"          # "auto" | "brave" | "perplexity" | "exa" | "duckduckgo"
    endpoint: ""              # explicit provider only; e.g. "https://api.search.brave.com/res/v1/web/search"
    key_env: ""               # explicit provider only; e.g. "BRAVE_SEARCH_API_KEY"

# The context strategy (T150): what a session does as its window fills.
# Exactly one runs; Engine's own compaction stays underneath all three as the last
# resort (it fires at contextWindow - reserveTokens, Engine's own setting).
#   self-compact  the agent writes its own note to self and compacts (the
#                 default, and this repository's). Needs lykos-self-compact
#                 declared. Gauge (T151) and handoff (T152): past the cutoff
#                 only the self_compact tool runs; it saves the note, compacts
#                 once the turn ends, and returns the note word for word.
#                 `/self-compact` asks for it now. Below the smallest tier of
#                 self_compact.tiers it is off: `engine`, said.
#   continue      the lykos-continuation default extension stops the session at
#                 compaction.threshold; if the gate is not green, the task list
#                 has open items and the session moved, a fresh session
#                 continues from disk. Needs lykos-continuation declared, or
#                 it falls back to `engine` and says so.
#   engine            Engine's own compaction only.
# An unknown value also falls back to `engine` and says so.
context_strategy: "self-compact"

# self-compact's thresholds (T151), by the model's context-window tier: a
# window uses the largest tier at or below it; below the smallest, self-compact
# is off. Token counts are integers or decimal "64k" / "1M" strings. Validated
# at startup whatever the strategy: rows smallest window first, notice <
# warning < cutoff <= window in every row, and no larger tier compacting earlier
# than a smaller one — a wrong value refuses the session, naming itself.
# `tiers` replaces the whole table when a layer sets it; `models` (keyed
# "provider/model" or the bare id) and `specialists` (keyed by name) merge by
# key and each take a whole notice/warning/cutoff triple. A specialist's beats
# a model's, which beats the tier. Every shipped value is unmeasured.
# At the notice, warning and cutoff lines the next model call carries one
# message of guidance, dropped after that call; .lykos/prompts/self-compact/
# notice.md, warning.md and cutoff.md (project, then home) replace the shipped
# text, with {tokens} {window} {tier} {notice} {warning} {cutoff} filled in;
# command.md replaces what /self-compact sends ({request} is what was typed
# after it). The agent's `context_usage` tool reports tokens, window, tier and
# thresholds. Past the cutoff every tool but `self_compact` is refused with a
# reason naming it. A failed compaction is retried (3 attempts in a row); a
# cancelled one, or one that failed every attempt, keeps the note and is tried
# again at the next idle moment. Each attempt is a row in the ledger's
# `compactions` table (telemetry.md §2.1).
self_compact:
  tiers:
    - { window: 64k,  notice: 24k,  warning: 32k,  cutoff: 44k }
    - { window: 128k, notice: 30k,  warning: 60k,  cutoff: 90k }
    - { window: 200k, notice: 50k,  warning: 100k, cutoff: 135k }
    - { window: 256k, notice: 60k,  warning: 120k, cutoff: 160k }
    - { window: 400k, notice: 90k,  warning: 180k, cutoff: 240k }
    - { window: 500k, notice: 120k, warning: 240k, cutoff: 310k }
    - { window: 1M,   notice: 120k, warning: 240k, cutoff: 320k }
    - { window: 2M,   notice: 120k, warning: 240k, cutoff: 320k }
  models: {}
  specialists: {}
  # How much recent context every compaction keeps behind the summary and the
  # note, in tokens (a positive count, "20k" allowed). 20000 is Engine's
  # default. Passed to Engine's compaction settings for the session as
  # an override — nothing is written under .lykos/. Only while self-compact is the
  # active strategy.
  keep_recent_tokens: 20000

# The cap for context_strategy: continue — successor sessions per task. (The
# old `continuation.enabled` switch is gone; `context_strategy` chooses.)
continuation:
  max: 1

# The setting of the lykos-reviewer default extension (T149): one read-only
# child session after the gate, on a session that edited files. Off by
# default; model "" means the reviewed session's own model. Its runs, model and
# findings are in the ledger (extension_counters + the child session) and in
# `lykos show`.
reviewer:
  enabled: false
  model: ""

# Path rules (T210, issue #66, ADR-0042): unified access table across host and container.
# Access categories are `read` and `write`. Decisions are `allow`, `ask`, or `deny`.
# Precedence: deny > ask > allow, independent of declaration order.
# Secret paths are denied for both read and write everywhere:
#   - In workspace: `*.env`, `*.env.*` (except `*.env.example`), `.npmrc`, `*.pem`, `*.key`, `id_*`
#   - In home: `~/.ssh/**`, `~/.aws/**`, `~/.gnupg/**`, `~/.netrc`, `~/.docker/config.json`, `~/.config/gh/**`, `~/.lykos/credentials.db*`
# Protected writes (e.g. `.git/**`, `.config/git/**`, `.vscode/**`, `.idea/**`, `.husky/**`,
# `.cargo/**`, `.devcontainer/**`, `.yarn/**`, `.mvn/**`, `.lykos/**`, `.pi/**`,
# `.github/workflows/**`, `~/.lykos/**`) always prompt for human approval (offering only
# session allow) and cannot be pre-approved by `allow` rules, extra directories, or remembered approvals.
# Exceptions to protected writes: Lykos worktrees (`~/.lykos/worktrees/**`) and memory files
# (`~/.lykos/memory/**`, `.lykos/memory/**`).
# Negations (!pattern) cancel a rule from the same file/source only.
# An untrusted project's allow rules are ignored, but its ask and deny rules apply.
# Outside the workspace, reads and writes default to `ask` unless configured.
# Shape: `path_rules: { read: { "<pattern>": allow|ask|deny }, write: { ... }, remove: [...] }`.
# Layers are read global (`~/.lykos/config.yaml`) then project (`.lykos/config.yaml`); a rule
# from either layer applies, and a deny in any of them wins. Project `allow` rules are read only
# when the project is trusted in the user's store. Shipped default rules can be removed only via `remove: [...]` in
# global config (`~/.lykos/config.yaml`); if specified in project config, `remove` is ignored and
# a warning is printed to stderr.
# Containment uses the same unified path rules: secret patterns are shadowed as empty files/tmpfs,
# and protected directories are mounted read-only.
# Patterns are gitignore-style globs, matched against the requested path and its
# realpath (so a symlink into a denied path is denied); `~` is home; Windows and POSIX paths both
# match. Every file tool (read, write, edit, the search tools, ast_edit, lsp) consults these rules.
# A denied call returns a result naming the rule, e.g. "denied: secret path `~/.ssh/**`", and
# retrying is pointless. A path outside the project directory asks through the approval gate; on
# the prompt, `[f]` ("allow this folder") adds the folder to the project's extra directories
# (`~/.lykos/permissions.json`, per project), so the next access there does not ask.
# A path ask reaches a person in every permission mode (Auto and remembered command approvals do
# not answer it); with no one to ask (`--yes`, a read-only child) it is a denial that names the rule.
# Path rules also reach recognized file commands in `bash` and `powershell` (T212, ADR-0042):
# operands of `cat`, `head`, `tail`, `sed` (read; `sed -i` writes), `tee` (write), and PowerShell
# aliases `Get-Content`/`gc`/`type` (read) and `Set-Content`/`sc`/`Add-Content`/`ac`/`Out-File` (write),
# as well as `>`, `>>` (write), and `<` (read) redirect targets across all shell segments.
# Heredocs (`<<`, `<<-`) have their bodies ignored as commands; here-strings (`<<<`) and fd redirects
# (`2>&1`, `>&2`) are not paths; commands Lykos cannot inspect into (`grep -r`, `node script.js`) contribute nothing.
# Shell comments name nothing, and `<<` inside `$((...))` is arithmetic, not a heredoc. A segment containing a
# backslash is read twice, as bash and with the backslash literal (PowerShell and Windows paths), and both readings
# are checked. A write cmdlet's path is its first positional operand (or `-Path`/`-FilePath`); the data is not a path.
# A bash write into `.git` is a protected ask like the file tools', no longer a hard deny.
# Paths follow `cd`: after `cd ~/.aws && cat credentials` the file is `~/.aws/credentials`, and the folder itself is read.
# After a `cd` that may have failed or ran in a subshell, a path is judged from both folders. A folder, or a path to
# write, that the text does not settle (`cd $X`, a glob, an unknown long option of `cp`) asks. On Windows `/c/x` is `C:/x`.
# Strictest named path wins (deny > ask > allow): a command naming a denied path refuses with that rule;
# a command naming an ask path prompts the human with allow once and deny only (no "always", no "allow folder").
# Containment guarantees full enforcement (`enforced`), while host execution runs best-effort scanning (`best effort`);
# `/permissions` reports `path rules: enforced for file tools; commands <enforced|best effort>`.
path_rules:
  read:
    "secrets/**": "deny"
    "docs/**": "allow"
  write:
    "dist/**": "deny"
    "build/**": "ask"
  # remove:
  #   - "*.pem"
  #   - "~/.docker/config.json"

# Containment (T173, spec #22, ADR-0036): where the session's commands run. The
# session itself stays on this machine; `bash`, `powershell`, `eval`, background
# jobs, the post-edit check, the gate's test command and shell hooks run in one
# long-lived Docker or Podman container with the project mounted at /work. The
# file tools, checkpoints, `lsp`, `gh` and `commit` stay on the host. `commit` (T179) is the
# one way a contained session records a commit: `.git` is read-only in the container, so
# the host commits, through the protected git helper (hooks and fsmonitor off), asking the
# way `edit` asks. It is offered only in a git repository; a folder without one, or a machine
# without git, has no `commit` and the session's one notice says so.
# With no paths it commits the workspace's changes (not the repository above it) and never
# `.lykos/` or `.pi/`; it is absent from a surface without `edit` or `write`.
#   level: off       commands run here (default)
#          auto      contained when a runtime or the OS sandbox works; otherwise run here and say so
#          required  refuse to start when no runtime answers
#   minimum: a floor on level (off < auto < required), T180. Read from ~/.lykos/config.yaml and
#     .lykos/config.yaml only; the higher of the two applies, so a project cannot lower the user's.
#     A specialist, an environment variable or a flag cannot set it. A request below it, from
#     `--containment`, a specialist or a config level, is refused before boot, naming the floor and
#     the file. An `auto` that finds no runtime counts as `off`, so under a floor of `auto` or
#     `required` it refuses too. Unset or `off` is no floor.
#   A delegated session whose project the user store does not trust (#49) ignores a project
#     `level` below what the user's layers give (`off` when none names one), its `runtime: sandbox`, and the project's
#     `hooks[].command`, `feedback.command`, `gate.command`, `gate.rerun_command`, `lsp.servers.*`,
#     `mcp_servers.*` and `eval.python`; it lists each in `skipped_extensions`. `--containment` and ~/.lykos/config.yaml
#     can still choose `off`. Trusting the project (the trust prompt) restores them.
#   runtime: auto takes Podman, then Docker, then the OS sandbox, whichever works first; docker, podman
#     or sandbox forces one.
#   network: none is the runtime's no-network mode.
# The OS sandbox (`sandbox`, ADR-0071) needs no image and no daemon: Seatbelt on macOS, bubblewrap with a
# seccomp filter on Linux and WSL2 (install `bubblewrap`, `socat` and `ripgrep`; Ubuntu 24.04 and
# later also block it: `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`, and where
# /etc/apparmor.d/bwrap-userns-restrict exists, `sudo apparmor_parser -R` with that file. Both loosen a system-wide
# protection and last until a restart). Native Windows has none: use Docker or Podman, or run
# Lykos in WSL2. `lykos doctor` says whether it works here. It is a weaker boundary than a container:
#   - A command sees this machine's files and tools, at their own paths. It writes only in the project and in a
#     home and temporary folder of its own, removed when the session ends. `.git`, `.lykos` and the other
#     protected folders stay read-only, and the read denies of path_rules are hidden.
#   - `network: open` goes through a proxy: a program that ignores HTTP_PROXY / ALL_PROXY reaches nothing. This machine's
#     own addresses are refused, except on macOS, where a command may start a server and so reaches local ones. All the
#     sandboxed sessions of one process share one `network` value; a second one that differs is refused.
#   - `memory`, `cpus` and the project's devcontainer do not apply, and a config with `image` needs a container.
#   - For a project the user store does not trust, a delegated session's own gate command stays withheld and a
#     claim check does not run, as on this machine.
# The first contained session builds a toolchain image (Node, git, Python,
# common Unix tools) from the Dockerfile Lykos ships, tagged by a hash of that
# file; a changed Dockerfile is a new tag and a rebuild. Each session records
# the level asked and used, runtime and version, image, network and mount in the
# ledger (sessions.containment_*, container_*), and `lykos show` prints them.
# The model names host paths; they reach the container as /work paths, and /work
# paths in a command's output come back as host paths.
# T174b: a Windows host path in quotes cannot be told from text by its letters,
# so the command around it decides. The target of a redirection and a quoted
# argument of a file command (the FILE_COMMANDS set in
# lykos/containment/paths.ts) is a path, even through a one-letter folder
# (`"C:\ws\new dir\a"`). Every quoted string after printf or echo -e, and the
# message after -m, -am or --message of git, is text and is left whole, with or
# without a space and wherever a path sits in it. Plain echo, and any other
# command, is not text: a quoted string with a space there is a path unless it
# holds a lone escape letter (`\n`, `\t`) and no folder below the workspace
# exists on the host, and then only its start is translated. -m is a message
# only where git's subcommand (the first word that is not an option of git's own
# or the value of one in GIT_VALUE_OPTIONS in lykos/containment/paths.ts) is
# commit, tag, merge or stash. It still goes wrong where: free text
# after plain echo or an unlisted command is translated when its escape is not a
# lone letter (`echo "C:\ws\out.txt done\nnext"` becomes
# `"/work/out.txt done/nnext"`); a path in an unquoted word of a text line; a
# path is quoted for a command not in the list and holds a new folder named a,
# b, f, n, r, t, v or 0 (read as an escape); a message flag of another tool (gh,
# hg) or `git commit -F` is not text; a command built by `eval`, a variable or
# a function shows no name; the quote scan does not know here-documents or
# `$(...)`, and a stray apostrophe in unquoted text can shift which strings it
# pairs.
# T211: callers that parse container output directly and never show it to the
# model (e.g. the sealed test runner) request untranslated output (`containerPaths: true`)
# so that host path translation (such as Windows backslashes) does not break JSON strings.
# T176: a container is labelled lykos.owner (the pid), lykos.session and
# lykos.version, and every start removes containers whose owning process is gone.
# A container that stops under a session is replaced before the next command,
# which carries one note saying so. A command killed by a signal reports it and
# a non-zero code, and the gate records it as a failure. A start that takes more
# than two minutes is abandoned and its container removed.
containment:
  level: off
  minimum: off
  runtime: auto
  network: open
  memory: 4g
  cpus: "2"
  # T175: a command gets a small fixed environment, never this machine's. Name
  # the variables it may also receive. Secret paths from path_rules (shipped defaults:
  # *.env, *.env.* except *.env.example, .npmrc, *.pem, *.key, id_*) always read as empty
  # inside the container; secret_paths adds additional secret patterns into the unified table.
  # Setting env_allowlist replaces its list.
  env_allowlist: []
  secret_paths: []
  # T177: the image the commands run in. Unset, the project's
  # .devcontainer/devcontainer.json names it (an "image", or a build.dockerfile
  # with its context, built through the runtime on each start so its layer
  # cache decides what changed), then the global config's image, and without
  # any the toolchain image above runs. A project's containment.image beats
  # the devcontainer; a specialist's beats that. A devcontainer.json that is
  # not valid JSON, or a Dockerfile or context outside the project, stops the
  # session with an error rather than falling back.
  # Cost of building on each start: the whole build context is sent every time
  # (add a .dockerignore, especially with "context": ".."); a build that needs
  # the network can fail where a cached image would have run; and when the
  # Dockerfile changes, the old lykos/devcontainer:<hash> image is left behind
  # (remove it with `docker rmi` or `podman rmi`).
  # image: ""
  # containment.global_image is reserved for the loader (it holds the global
  # config's image); a file that sets it fails to load.
  # Also: `.git`, `.lykos` and `.pi` are read-only inside the container in every mode.

# Interception hooks: a policy as a command. A list, empty by default. One entry:
#   - event: pre_tool           # session_start | turn_start | pre_tool | post_tool | session_end
#     tools: [write, edit]      # pre_tool and post_tool only; left out: every tool
#     command: test "$LYKOS_HOOK_PATH" != "package-lock.json"
#     timeout_seconds: 30       # the default
#     blocking: true            # the default; false: a non-zero exit is told to the model and denies nothing
# A non-zero exit denies the call on pre_tool and is a note to the model on the others, with what the command
# printed, at most 4000 bytes of it. session_start and session_end run once, for the session a person started and not
# for its subagents. A session_end note is shown to the person: no model is left to read it. A tool reached through
# tool_call goes by its own name. The command reads LYKOS_HOOK_EVENT, LYKOS_HOOK_TOOL and LYKOS_HOOK_PATH (the path the call names, if any)
# from its environment. Esc stops a hook that is running, and the call it was asked about.
hooks: []

# Mistake memory policy
memory:
  enabled: true
  scope: ["project", "global"]
  max_inject_tokens: 500

# Sealed TDD (T195, T198)
seal:
  base: "master"              # target base branch (defaults to repository default branch)
  test_command: "node --import tsx --test {files}" # command template with {files} placeholder (vitest: "npx vitest run --reporter=json {files}")
  test_globs:                 # test file patterns included in seal
    - "**/*.test.*"
    - "**/*.spec.*"
    - "test/**"
    - "tests/**"
    - "**/__tests__/**"
  run_globs:                  # test file patterns executed by runner
    - "**/*.test.*"
    - "**/*.spec.*"
    - "**/*_test.*"
    - "**/test_*.*"
  always_sealed:              # auxiliary patterns always sealed with tests
    - "vitest.config.*"
    - "vitest.setup.*"
    - "jest.config.*"
    - ".mocharc*"
    - "**/fixtures/**"
    - "**/__fixtures__/**"
    - "**/__snapshots__/**"
  writers:                    # specialists permitted to create seals and write sealed tests
    - "test-writer"
  enforce_for: []             # deprecated (T232): extra specialist names to enforce; every writable specialist except `writers` already is
  weakening_patterns:         # additional literal substrings scanned for test weakening outside seal
    - "FORCE_PASS"
  resolver: "test-writer"     # specialist resolving test disputes ("test-writer" in standalone, caller/orchestrator in delegated mode)
  escalate_after: 1           # cycles before escalating dispute to orchestrator

# External MCP servers a session may use (ADR-0070, §3.0). Not to be confused with `mcp:` below, which is Lykos as a
# server. An entry has the shape other MCP clients use under `mcpServers`.
mcp_servers:
  docs:
    command: npx              # a program on stdio: command, args, env, cwd
    args: ["-y", "@example/docs-mcp@1.2.3"]
    env: { DOCS_TOKEN: "${DOCS_TOKEN}" }
    description: "Product docs: search and read"  # the model reads this; say what the server is for
    enabled: false            # default: true
  tracker:
    url: https://mcp.example.com/mcp   # streamable HTTP: url, headers, oauth
    headers: { Authorization: "Bearer ${TRACKER_TOKEN}" }
    enabled: false

# MCP worker server settings (T223, T224, T226)
mcp:
  max_sessions: 8             # Maximum concurrent live sessions served by `lykos mcp` (default: no cap)
  ask_timeout: 600            # Seconds before a waiting question times out and decides alone (default: 600)
  warm_pool: 2                # Pre-spawned session-child processes per workspace and trust source (default: 2; 0 disables; costs K idle node processes per workspace and trust source)
                              # Measured 2026-10-26, Windows host, built dist, Node 24.11.1, 30 s idle, 6 children: 126.5-127.6 MB working set, 94.9-96.4 MB private each

# Driving Lykos on a task from a coordinator (P18)
delegation:
  test_command: ""            # T231: a task's filtered test command when its task file names no `test:`.
                              # {files} = the task's sealed files and the test files among `files`;
                              # {tests} = Gradle `--tests` filters of its Java tests; {dirs} = their directories.
                              # e.g. "./gradlew :app:test {tests}". Empty: a task without `test:` has no command;
                              # one is never guessed from file names or the project's layout (R10).
  shell_path: ""              # T247: the bash every delegated host shell runs in, before Engine's order (Git Bash,
                              # then bash on PATH). `lykos doctor` names the one that resolves; `lykos run`
                              # refuses with the fix when none does.
  powershell: false           # T247: give a delegated session the `powershell` tool. Off: one shell.
  max_sessions: 16            # T243: delegated sessions and subagents this project runs at once (owners not `dead`);
                              # `mcp.max_sessions` caps one server too; the smallest wins. Default: no cap.
  subagent_depth: 2           # ADR-0067: levels of subagents under a session. 2: a subagent may start its own.
                              # 1: only the session itself starts them. 0: none.
  spec_check: true            # T259 (ADR-0061): a writable delegated session records `spec_checked` before its first
                              # edit, write or shell write, and asks the points it cannot decide; the harness refuses
                              # them until it has. false: no gate and no `spec_checked` tool.
  cycle_max_rounds: 5         # T236 (G11): the reviews one `lykos cycle` makes (round 1 and every recheck).
  cycle_max_fixes: 3          # T236: the fixer runs one cycle makes. A fix that failed on the environment is not counted.
  cycle_stall_after: 2        # T236: rounds in a row with no fewer items open that stop the cycle with `decide`.
                              # The three caps are read here and nowhere else; `lykos cycle` has no flag for them.
  review_engine: session      # ADR-0062: who reads the change in `lykos review` and `lykos cycle`. `session`: a
                              # delegated reviewer session. `ocr`: open-code-review (installed with Lykos as an optional
                              # dependency), run on base..head with the reviewer role's model and key, resolved by
                              # Lykos and handed in by environment. Its comments are findings without a check.

# Background jobs and automatic wake turns (P24 T319, D13)
jobs:
  max_automatic_turns: 5      # int >= 0 (default: 5). Maximum consecutive automatic turns started when
                              # background jobs (`bash` or `script`) finish while an interactive session is
                              # idle. Once reached, completed job notices wait for the next human prompt.
                              # Headless runs (`lykos run`) are not capped by this key (D15).

# Terminal user interface
ui:
  theme: "sky"                # "sky" | "mono" | "rose-pine" | "nord" | ...
  color: "auto"               # "auto" | "always" | "never"
  glyphs: "unicode"           # "unicode" | "ascii"
  hud:
    format: "{status} {tokens} | {context} | {cost}"
  statusline:
    format: "{model} {context} | {cost} | {rate_limits}"
    delegate_line: true
  watch:
    panels: ["now", "cost", "tokens", "context", "health", "session"]
    refresh_hz: 4

# The engine server (P5 #35, engine-server.md §4): how long `lykos serve` stays up
# with no client connected and no session starting, running or waiting. It waits at
# least 30 s for its first client whatever this says.
tui:
  server_idle_seconds: 60   # read from the global file only: one server runs every project
  # Rebinds the TUI's actions (ui.md §5, #39): an action id, then a key list ("a,b"), a list of
  # keys, "none" or false. `leader` is the leader key. The last layer to name an action wins.
  keybinds: {}
  # Sets a colour role over every theme (ui.md §5, #58): background, surface, overlay, muted,
  # subtle, text, error, warning, success, accent, selection, keybind; each "#rrggbb" or "#rgb".
  colors: {}
```

### 3.0 External MCP servers (ADR-0070)

`mcp_servers:` names the MCP servers a session may use, in `~/.lykos/config.yaml` or the project's
`.lykos/config.yaml`. An entry has a `command` (a program on stdio) or a `url` (streamable HTTP). `env` and `headers` may
name variables as `${NAME}`. An unknown key is refused when the config loads.

- **Layers.** An entry with a `command` or `url` replaces a lower layer's entry of the same name whole. One that sets
  only `enabled`, `description` or `timeout` changes that much of it, and is ignored when no layer below declares
  the server.
- **Finding a tool.** Tools are named `mcp__<server>__<tool>`. They are not part of the request: the model finds them
  with `tool_search` and calls them with `tool_call` or from a Code Mode script. The system prompt holds one line for
  each enabled server, with its `description`, so the cached prefix does not depend on which servers answer.
- **When they start.** At the session's first prompt, or at `/mcp`, in the background. A search waits up to 10 s for a
  server that still connects, then answers and names it. They stop when the session ends.
- **Permission.** Each call goes through the session's gate (§2.2), which shows the arguments. A read-only session
  starts no server.
- **Trust.** A server is a program with your rights, and containment does not hold it. A project's own entries count
  only when you trusted the project through the trust prompt: `--trust-workspace` and `LYKOS_TRUST_WORKSPACE` do not
  start them. What was left out is said on stderr, and in `skipped_extensions` of a delegated session.
- **Subagents** use their session's connections and add none of their own.
- **Taking tools away.** `tools_remove` takes `mcp__docs__search`, `mcp__docs__*` or `mcp__*`. A server's resources go with `mcp__docs__*`.
- **Sign-in.** `/mcp login <server>` opens the browser for a server that asks for OAuth. Tokens are kept in
  `~/.lykos/mcp-auth.json`. Log messages a server sends go to `~/.lykos/mcp.log`; what it writes to stderr is shown
  by `/mcp` when it fails to connect.

`lykos prompt` prints the block an interactive session gets.

---

### 3.1 The gate's rerun of failed test files (T167, ADR-0030)

When the session gate's command exits non-zero, the gate reads its output for failed test files and
reruns **only those**, **once**. It happens at the session gate only: the post-edit loop, per-item
`verify` and `lykos verify` do not rerun.

| Rerun result | Verdict |
|---|---|
| Exits 0, and no flaky test is in a file the session edited | `success`; the flaky tests are named |
| Exits 0, and a flaky test is in a file the session edited | `fail`; the flaky tests are named, marked edited |
| Fails again, or could not start | `fail`; the first verdict stands |
| Not run (below) | the first verdict stands |

**No rerun happens when:** `gate.rerun_failures` is `false`; the output names no failed test file; a
failed test's file is not in the project; the reporter's summary (`ℹ fail N`, `ℹ cancelled N`; tap:
`# fail N`, `# cancelled N`) is unreadable or counts more failed and cancelled tests than were parsed
(a test that failed only because a `t.test` subtest did is counted but not listed, so it is
refused); or there is no command to rerun with.

**A rerun clears the failure only if its own summary shows it:** `tests >= 1`, `fail 0`,
`cancelled 0` and at least as many passes as failed tests. A rerun that exits 0 but ran nothing is
a failed rerun: `fail`, no flaky rows.

**What is parsed.** The failed tests of node:test's *spec* reporter (what `npm test` prints off a
terminal on Node 24): the `failing tests:` section's `test at <path>:<line>:<col>` line followed by
`✖ <name> (<ms>)`, with `\` or `/` separators, absolute or relative to the project. A file that
crashed before running a test is listed with its own path as the name. The *tap* reporter is read too
(`not ok N - name` with `location:`; a parent that failed only because a subtest did is skipped). Any
other reporter reruns nothing.

**The rerun command**, in order:

1. `gate.rerun_command`, with `{files}` replaced by the failed files (each quoted if it needs it). It
   must contain `{files}`; a config without it fails to load.
2. Derived from the gate command's script. `npm test` and `npm run test` mean `package.json`'s `test`
   script, and any other gate command is its own script. It is derivable only when it is **one plain
   `node --test` or `tsx --test` invocation** (optionally `npx tsx --test`). The runner and every flag,
   with its value (`--import tsx`, `--test-concurrency=4`, `--test-reporter spec`), are kept in order;
   every other argument (the script's file globs and directories) is dropped; the failed files are
   appended. `tsx` runs as `npx --no-install tsx`. This repository's
   `tsx --test --test-timeout=600000 --test-force-exit "lykos/**/*.test.ts"` becomes
   `npx --no-install tsx --test --test-timeout=600000 --test-force-exit lykos/tools/lsp.test.ts`. Refused: `&&`, `;`, pipes, redirects,
   an environment prefix, `--watch`, `--eval`, a runner other than node and tsx, and a script with no
   `--test`.
3. Neither: no rerun.

The on-screen line says when a rerun happened and names the flaky tests. A flaky test counts as
"edited" when its file is among the paths the session's trace edited (the paths `edited_files` is
written from, a directory covering every file under it); an edit made through `bash` is not in them.

---

### 3.1a Task files (T231)

A coordinator hands Lykos a task as Boxie's task file, unchanged: Markdown with optional YAML
frontmatter. The body is the brief.

| Key | Type | |
| --- | --- | --- |
| `files` | list | Paths the task is about. A new file beside one of them, or a test of one, counts as in scope. |
| `areas` | list | Boxie's context-map areas. Parsed and kept; Lykos does not use them yet. |
| `sealed` | list | Test files the session may not edit. |
| `test` | string | The exact verification command the session may run. |
| `scope` | list | More globs the session may change; a changed file outside them is flagged `OUT-OF-SCOPE`. |
| `red` | boolean | `false` skips the check that sealed tests fail on the base. Default `true`. |
| `steps` | positive integer | The step cap. |
| `issue` | `N`, `#N`, `owner/repo#N`, or a list | Fetched on the host with `gh issue view`: the issue with its comments (newest kept, up to 12,000 characters), the issue its `Spec: #N` (or `Parent: #N`, `Parent issue: #N`, or `## Parent` heading) line names **whole**, never cut (R17), and up to six other issues it cites, each cut to 1,500 characters. A failed fetch of the issue or its spec stops the task. |

A key of the wrong type, or frontmatter that is not a YAML mapping, is an error. An unknown key is a
warning and is ignored, as in Boxie. The verification command is the task's `test:`, else
`delegation.test_command` filled with the task's test files, else none (R10).

**Context pack (T248, spec decision 9).** A task with `files:` (or a verification command) gives its
new session a context pack after the brief, built by the session child once its worktree exists. It reads
the base commit (`--base`, else the caller's `HEAD`), never a working tree (F3): `AGENTS.md`'s rules, code
quality rules and traps; the `GLOSSARY.md` entries whose term the task or its files use (at most 12); each
file's line count at the base, or `new` when the base lacks it; the docs under `docs/` that name a file
(at most 8 each); each file's last three commits; the test files beside a file that carry its name, and
the task's own test files; and the verification command. Every path is absolute and rooted at the
session's own tree, its worktree (W8). A rule file whose text at the base is the one the session's head
already carries is named, not quoted again; one that differs is quoted. Each quotation is cut at 3,000 characters and the pack at 24,000.
After them, outside that cap, the task's files are pasted whole as the base has them, in the order the task
names them: a file over 24,000 characters, a binary one, or one past 48,000 in all is not pasted (Boxie's
`PASTE_MAX` and `PASTE_TOTAL`; a pasted file saves the session a read).
The pack is recorded in `context_packs` (telemetry §2) before the model runs, and `lykos status` shows it
as `context_pack` (`base`, `root`, `bytes`, and one `{kind, path}` per entry). A continuation keeps the
pack it began with. No config key sets it: the task decides.

**Baseline of known failures (T249, spec decision 9).** A new session whose task has a verification command
gets the command's run on its base commit (`--base`, else the caller's `HEAD`), run in a temporary worktree of
the base, never the session's tree. The run is keyed by the base sha, the command, the hash of the base's
lockfiles (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `Cargo.lock`, `go.sum` and the like, by path and
content; `none` when it has none, followed by `+installed-` and a hash of the checkout's `node_modules/.package-lock.json` (or the yarn or pnpm equivalent) when it has an install, since the run uses that install) and the platform. A second session on the same key reuses the recorded run
and does not run the command; a changed lockfile, command or platform is a new key and so a new run. The run
is recorded before the model runs (`baselines` and `session_baselines`, telemetry §2), and `lykos status`
shows it as `baseline`: `status`, `reused`, the key (`base`, `command`, `lockfile_hash`, `platform`) and, when
`measured`, `kind`, `exit_code`, `failing` and `tests_total`. For `node --test` and `cargo test` commands
`failing` lists the failing tests by name (`file > describe > name`); for any other command `kind` is
`exit-only` and `failing` is empty because the runner reports no tests, so read `kind` before reading an
empty list as "nothing failed". A test file that cannot be loaded is one failing entry, the file's path. A run that could not happen (no such command, no bash to run it in, a timeout of 15 minutes that kills the whole process tree, no base
commit to check out) is `unmeasured` with a `reason` and no `failing` at all; the next session retries it. The
run delays the first session on a key until the command ends. No config key sets it: the verification command
decides.

**The spec check (T259, ADR-0061, Boxie lesson `spec_vague`).** A writable delegated session starts with the `spec_checked`
tool ([mcp.md](mcp.md#delegated-session-tools-t224) has its contract), not with a separate spec-check session: it lists the
points it cannot decide alone (`[]` when none), each is asked of the coordinator as a question, and the answers are
rulings. Until it has recorded the check the harness refuses every edit, write and shell write with the reason, and any
subagent that can write; reading and searching run. The check is filed in the ledger under the session's id, so
`lykos continue` is not gated again, and the result and `lykos status` show it as `spec_check`. A ruling binds the
session and every later reviewer:
`lykos run --rulings-from <implementer id>` (or `rulings_from` on an MCP start) puts them after the new session's brief.
`delegation.spec_check: false` (default `true`) turns the gate and the tool off, for the project or for the user.

**Claims (T234, ADR-0059, ADR-0061).** Every delegated session, read-only reviewers included, has the `claim` tool
beside `ask_coordinator` and `give_up` ([mcp.md](mcp.md#delegated-session-tools-t224) has its checks). When the session
ends, the harness runs each claim's check in a temporary worktree at the final head (a reproduction also at the base
commit) and the result carries the verdicts as `claims`; a `failed` one raises `MISREPORT`. No config key turns it on.
Three settings decide how a check that runs project code (`command`, `reproduction`) runs: `containment.level` above
`off` runs it in the container; with `containment.level: off` it runs on this machine, marked `uncontained`, on a
project in the user's trust store (`stored`, or answered at the prompt), and is `unchecked` on any other project
(`--trust-workspace` for one run is not the store); `seal.test_command` (section 3.2) is the command a reproduction
runs through, with `{files}`. The limit on one check is the verification timeout, 15 minutes. `lykos run` prints
the same result as the MCP tools.

### 3.2 Sealed TDD configuration (T195)

Configured under the `seal:` key in `config.yaml`:

- `base`: Base branch for calculating `merge-base(HEAD, base)`. If omitted or empty, dynamically resolves in order: `refs/remotes/origin/HEAD`, git config `init.defaultBranch`, local `master`, local `main`, or fallback `"master"`.
- `test_command`: Shell command template used to execute sealed tests during `lykos seal create`. `{files}` stands for the sealed test files; every adapter but `cargo` needs it. Default: `node --import tsx --test {files}`. Adapters are detected from the command template: `cargo` (for `cargo test`, `cargo +<toolchain> test`, or cargo flags before `test`; libtest's `test <path> ... ok|FAILED|ignored` lines are parsed, each test attributed to the target cargo announced, `src/lib.rs` or `tests/<name>.rs`, its module path as `describe`; a panic whose message starts with `assertion` is an assertion failure, any other panic an error; `{files}` is substituted only when present, so a template such as `cargo test --no-fail-fast --test api` works), `node:test` (for templates running `node ... --test`, `tsx --test`, or `node --import tsx --test`), `vitest` (for vitest templates, e.g. `npx vitest run --reporter=json {files}`), or exit-code fallback (`exit`) for unsupported runners. In exit-code mode the failure is identified by the exit code plus a sha256 of the normalised output (colour codes, line endings, path separators, the run's directory, temporary directories, durations, timestamps, hex ids and thread ids taken out; lines trimmed and sorted), recorded in the seal as `red_signature: { exit, hash }`, so two runs of the same failure compare equal (T251). When contained, structured adapters (`node:test`, `vitest`) request untranslated output (`containerPaths: true`) from the executor because translating `/work` paths to Windows host paths injects raw backslashes into JSON strings and breaks parsing (T211, issue #79); exit-code mode keeps output translated because its text reaches the model.
- `test_globs`: List of glob patterns matching test files (defaults: `**/*.test.*`, `**/*.spec.*`, `test/**`, `tests/**`, `**/__tests__/**`).
- `run_globs`: List of glob patterns matching test files to execute in runner during red checks and gate green runs (defaults: `**/*.test.*`, `**/*.spec.*`, `**/*_test.*`, `**/test_*.*`). Sealed files not matching `run_globs` (such as fixtures, helpers, and snapshots) stay sealed but are not executed as test suites.
- `always_sealed`: List of glob patterns for non-test files that are sealed alongside tests whenever present (defaults: `vitest.config.*`, `vitest.setup.*`, `jest.config.*`, `.mocharc*`, `**/fixtures/**`, `**/__fixtures__/**`, `**/__snapshots__/**`).
- `writers`: List of specialist names permitted to create seals and author sealed tests (defaults: `["test-writer"]`). When no active seal exists, specialists in `writers` are allowed the resolved `test_command` template on test files without asking.
- `enforce_for`: Deprecated (T232). Every writable specialist except those in `writers` is enforced against editing sealed paths; a read-only session has nothing to guard. A name in `enforce_for` is still honoured as an extra enforced name (a read-only specialist, or a `writers` name you want guarded), and a session that loads a non-empty `enforce_for` prints a deprecation warning once (default: `[]`). Enforced specialists are allowed `dispute_test` from `lykos-seal` without asking in all non-plan permission modes.
- `weakening_patterns`: List of additional literal substrings scanned for test weakening in non-sealed files modified outside the seal (in diff from seal commit). The scan always checks the shipped defaults (`.skip(`, `.only(`, `xit(`, `process.env.VITEST`, `process.env.NODE_TEST_CONTEXT`, and `NODE_ENV === "test"`, `NODE_ENV === 'test'`, `NODE_ENV == "test"`, `NODE_ENV == 'test'`) plus whatever `weakening_patterns` resolves to. Config keeps list-replace semantics across layers, and the shipped default patterns cannot be removed through config (removing the `lykos-seal` extension is the off switch).
- `resolver`: Specialist or role tasked with resolving test disputes (defaults to `"test-writer"` in standalone mode, caller/orchestrator in delegated mode; explicit config overrides either mode).
- `escalate_after`: Number of dispute cycles before escalating to human or parent orchestrator (defaults: `1`).

Sealing also supports hook enforcement and history pruning (T200, T212):
- `lykos seal hook install`: Installs or updates a Git `pre-push` hook (`git rev-parse --git-path hooks`) running `lykos seal verify`. The hook reads pushed ref lines from stdin (`<local ref> <local sha> <remote ref> <remote sha>`), skips deletions, and verifies every pushed ref by its local SHA (via `lykos seal verify --commit <sha>`) rather than only the checked-out HEAD. If a custom pre-push hook already exists, Lykos prepends/appends its block delimited by markers (`# --- lykos seal hook begin ---`), preserving existing hook behaviour and ensuring idempotence.
- Explicit paths (T254): `lykos seal create [<commit>] --path <file>...` seals exactly the named files (each must be tracked at the writer commit) instead of the writer commit's changed files matching `test_globs`; they are the red check's test files whatever `run_globs` says. `--no-red` skips the red check and the seal records `red_check: "skipped"`.
- Red outcomes (T254): the red check runs at the writer commit in a temporary worktree and ends in one of `failing` (the named tests fail on assertions), `failing-exit-only` (exit-code mode: the weaker guarantee), `passing` (a sealed test already passes: no seal, WEAK-SPEC) or `error` (the tests could not run: no seal, the output is shown). The outcome is in the `created` event's `detail.red`.
- Seal from a task file (T254): `lykos run task.md` with `sealed:` commits those files, as they are in the caller's tree, on the session's branch directly over the base (the writer commit) and seals them before any model runs. `passing` ends the run with `outcome needs_answer`, flag `WEAK-SPEC` and `next answer_spec`; `error` ends it with `next fix_environment`. `red: false` skips the check.
- Worktree removal (T254, G7): removing the red check's temporary worktree, or a session's, first unlinks every symbolic link and junction under it without following any (the `node_modules` junction and any a test made); a link that will not go leaves the worktree in place.
- Merged seal pruning: `lykos seal create` deletes the seal files (`.lykos/seals/<branch>.json`) of branches whose seal commit is reachable from the target branch's base (`isAncestor(sealCommit, base)`), while keeping unmerged and active seals. Pruned seal deletions are staged and included in the same signed seal commit created for the new branch.
- Reseal and superseding (T212): A seal made on a branch of its own supersedes the active seals it was made from when tests they pin were modified, keeping every path they sealed. Their seal files are pruned in the new seal commit so only the new seal remains active; an active seal whose tests were not changed stays active.

### 3.2a The seal guard and its verification order (T232, spec decision 11)

- **Who is enforced**: every writable specialist except `seal.writers`, whatever its name. `seal.enforce_for` only adds names.
- **Veto**: an `edit`, `write` or `ast_edit` on a sealed path, and a shell write the command parser sees (a redirect, `tee`, `sed -i`, PowerShell `Set-Content`/`Add-Content`/`Out-File`), is refused before it runs and recorded as `vetoed`; the refusal names `dispute_test`.
- **Restore**: after every tool call (the `tool_result` extension event) and at every background job's end (`job_end`), the explicit sealed paths of each active seal (globs and the seal's own record are not compared) are compared with the seal commit in the working tree and in the index (an assume-unchanged or skip-worktree bit on a sealed path, which hides an edit from that comparison, is cleared first; a seal record whose `sealed_paths` is not a list of paths fails the restore). What differs, including a deleted file and an edit that was only staged, is put back in both, a `restored` event is recorded, and the tool result gets a note that names the paths and `dispute_test`. Untracked files beside a sealed path do not count. The guard commits nothing: a restored file that differs from HEAD is committed with the rest of the session's work at its end, and that includes an edit the session committed itself (`... && git commit -am x`): the tree is restored, the verification order validates the tree, and the end commit undoes the edit in history. The guard never fails silently: a comparison git cannot make, or a restore that fails, is raised like a restore (the note says which paths are not known to be intact), and a restore the ledger refuses to record is kept, said so in the note, and written at the next call. A job's note waits for the model's next tool result. The seals are re-read whenever HEAD moves, so a seal the coordinator advanced with `continue --reseal` is the one compared against and raises nothing (R22).
- **Verification order**: for a session with an active seal it is enforced against, the harness (1) closes the session's job registry so no new writer starts, (2) confirms the session's processes stopped (`confirmQuiescence`, T256; the session's own process and its container, which still serves the command, are not counted), (3) checks and restores the sealed paths, (4) validates the seal record with the working-tree comparison, (5) runs the verification command, and (6) rechecks integrity before the verdict is written. A refusal at 2 or 4 records a failed verdict and the command does not run; so does a restore at 3 that failed or that could not be recorded for the coordinator (`SEALED-EDIT` in the verdict's output). A restore at 6 means a sealed file changed while the command ran: the command is rerun once on the restored tree and the verdict is `fail` with `SEALED-EDIT` in its output.
- **Result**: every veto and every restore raises the `SEALED-EDIT` flag on the delegated result, lists the attempt in `seal.attempts`, and sets `next` to `inspect_seal`.

### 3.3 Delegated seal allowance (T199, T208)

In delegated and standalone sessions, `SealAllowanceGate` allows test execution and dispute operations without human confirmation when `lykos-seal` is active:
- **Test command allowance**: In every permission mode except plan (`manual`, `accept-edits`, `auto`), specialists in `seal.writers` and every enforced specialist (T232: every other writable specialist, and any name in `seal.enforce_for`) may execute test commands matching the seal template. When active seals exist, the allowance matches any active seal's recorded `test_command` template filled with test files matching `test_globs`. When no active seal exists, specialists in `seal.writers` are allowed the resolved `seal.test_command` template from configuration (enforced non-writers still require an active seal).
- **Single-command PowerShell support**: Shell requests with `shell: "powershell"` are matched under the same token rules as `bash`. The line must be a single command: compound separators, pipelines, redirects, backticks, dollar signs, and newlines (`/[;|>&<`$\r\n]/`) outside matched tokens are forbidden.
- **Dispute tool allowance**: Enforced specialists are allowed the `dispute_test` tool from `lykos-seal` without asking in every permission mode except plan. No other extension tool gains an allowance.

## 4. Environment Variables

### 4.1 Config Layer Overrides (`envLayer`)
These environment variables participate in the standard config precedence hierarchy. A number that is not one, or a
switch that is not `1`, `0`, `true`, `false`, `yes`, `no`, `on` or `off`, stops the start with the variable named:
- `LYKOS_MODEL_DEFAULT`: Sets `models.default`, the model of a session whose specialist names none and has no role in
  `models.roles` (a `models.roles.worker` you set comes first).
- `LYKOS_BUDGET_PER_RUN_USD`: Sets `budget.per_run_usd`.
- `LYKOS_BUDGET_PER_DAY_USD`: Sets `budget.per_day_usd`.
- `LYKOS_LEDGER_PATH`: Sets `telemetry.ledger`.
- `LYKOS_HUD`: Enables/disables live HUD boolean.
- `LYKOS_UI_THEME`: Overrides `ui.theme`.
- `NO_COLOR`: Disables color rendering (`ui.color = "never"`).
- `LYKOS_COMPACTION_THRESHOLD`: Overrides `compaction.threshold`.

### 4.2 Runtime & Boundary Environment Variables
- `LYKOS_IO_MODE`: Forces IO mode (`standalone`, `mcp`, `piped`).
- `LYKOS_TRUST_SOURCE`: Set by `lykos mcp` for each `session-child` it starts: how the server established trust (`stored`, `flag` or `prompt`). A claim only: the child checks the user trust store itself, so it can pass the gate as `flag` and never upgrades to `stored` ([mcp.md](mcp.md#trust)).
- `LYKOS_SESSION_PROGRESS_MS`: The heartbeat interval, in milliseconds, of an MCP call's progress notifications (default 15000).
- `LYKOS_TRUST_WORKSPACE`: If `1`, a headless run passes the trust gate for this run without writing the store. It never authorises running a workspace's own binaries, loading its own extensions in a delegated session or reading its `path_rules` allows: only the user-level trust store does (see [lsp.md](lsp.md#trust-and-workspace-binaries-t171)). A project already in the store reports `stored` even with this set.
- `LYKOS_TUI_DIR`: lykos-tui's own state directory (default `~/.lykos/tui`): its prompt stash and `state.json`. Tests point it at a temporary directory.
- `LYKOS_ENGINE_DIR`: The engine server's run directory (default `~/.lykos/run`): its key, its log, and on Linux its socket. A second directory is a second server ([engine-server.md](engine-server.md) §5).
- `LYKOS_SERVE_CMD`: The command the Rust client starts a server with, as a JSON array. `lykos` sets it to itself when unset.
- `LYKOS_TUI_BIN`: The `lykos-tui` binary `lykos` runs, over a source build and the fetched one.
- `LYKOS_TUI_RELEASE_URL`: Where `npm install` fetches `lykos-tui` and `SHA256SUMS` from (default the GitHub release `tui-v<version>`).
- `LYKOS_TUI_SKIP_DOWNLOAD`: If `1`, `npm install` fetches no `lykos-tui`.
- `LYKOS_ENGINE_CHILD`, `LYKOS_RECORD_EVENTS`: Tests only (engine-server.md §5).
- `LYKOS_HOME_DIR`: Everything Lykos keeps for the user (default `~/.lykos`): settings, engine packages, agent definitions, the project registry and its trust, credentials, memory, seal keys, worktrees, the engine server's `run` and lykos-tui's `tui`. The CLI sets `LYKOS_CODING_AGENT_DIR` to this directory for the engine.
- `LYKOS_BASH_TIMEOUT`: The limit, in seconds, of a `bash` call that names none (default 300). `0` means no limit.
- `LYKOS_TOOL_RESULT_MAX_BYTES`: How much of one tool result the model is sent (default 32768). The archive keeps it whole.
- `LYKOS_ASCII`: If `1`, the line session, `hud`, `watch` and `theme` draw with ASCII characters only.
- `LYKOS_CREDENTIALS_DB`: The credential store's file (default `credentials.db` under `~/.lykos`).
- `LYKOS_DEBUG`: If set (and not `0`), an error no command handled prints its whole message and stack trace after `lykos:`. Without it, only the message's first line is printed.
- `DEEPSEEK_API_KEY`: API credential for DeepSeek provider.
- `ANTHROPIC_API_KEY`: API credential for Anthropic provider.
- `TERM`: Terminal capability detection.

---

## 5. Engine Settings in `config.yaml` (ADR-0065, #66)

`config.yaml` (`~/.lykos/config.yaml` global, `<cwd>/.lykos/config.yaml` project) is the **only** runtime settings file. Lykos feeds the engine through `SettingsManager.fromStorage(new ConfigYamlSettingsStorage(...))`. Where Lykos already owns a key, Lykos's key is the only one and maps bidirectionally to the engine.

| `config.yaml` key | Engine setting | Notes |
| --- | --- | --- |
| `models.default` (`provider/model`) | `defaultProvider`, `defaultModel` | Lykos key wins |
| `compaction.enabled` | `compaction.enabled` | Lykos key wins |
| `compaction.reserve_tokens` | `compaction.reserveTokens` | Reserve tokens for compaction |
| `compaction.keep_recent_tokens` | `compaction.keepRecentTokens` | Lykos key wins |
| `compaction.model_overrides.<provider/model>` | `compaction.modelOverrides` | `{ reserve_tokens?, keep_recent_tokens? }` |
| `retry.enabled` | `retry.enabled` | Transient-failure retry toggle |
| `retry.max_retries` | `retry.maxRetries` | Maximum agent retry attempts |
| `retry.base_delay_ms` | `retry.baseDelayMs` | Exponential backoff base delay (ms) |
| `retry.max_agent_delay_ms` | `retry.maxAgentDelayMs` | Maximum agent backoff delay (ms) |
| `retry.provider.{timeout_ms, max_retries, max_retry_delay_ms}` | `retry.provider.*` | Provider-level retry limits |
| `engine.thinking_level` | `defaultThinkingLevel` | `off \| minimal \| low \| medium \| high \| xhigh` |
| `engine.model_thinking_levels` | `modelThinkingLevels` | Per-model thinking level map |
| `engine.thinking_budgets.{minimal, low, medium, high}` | `thinkingBudgets.*` | Token budgets per thinking level |
| `engine.transport` | `transport` | `sse \| websocket \| auto` |
| `engine.enabled_models` | `enabledModels` | Model cycling allowlist |
| `engine.shell_path` | `shellPath` | Custom shell executable |
| `engine.shell_command_prefix` | `shellCommandPrefix` | Prefix prepended to shell commands |
| `engine.steering_mode` | `steeringMode` | `all \| one-at-a-time` |
| `engine.follow_up_mode` | `followUpMode` | `all \| one-at-a-time` |
| `engine.cache_warming` | `cacheWarming` | `off \| streaming \| idle` |
| `engine.http_idle_timeout_ms` | `httpIdleTimeoutMs` | Idle socket timeout (ms) or `"disabled"` |
| `engine.branch_summary.{reserve_tokens, skip_prompt}` | `branchSummary.*` | Branch summarization settings |
| `engine.images.{auto_resize, block_images}` | `images.*` | Image handling settings |
| `engine.terminal.{show_images, image_width_cells, clear_on_shrink, show_terminal_progress, hyperlinks, images, true_color}` | `terminal.*` | Terminal rendering capabilities |
| `engine.markdown.{code_block_indent, mermaid}` | `markdown.*` | Markdown rendering settings |
| `engine.notices.{cache_misses, cache_warming, compaction_costs, reasoning_drops}` | `notices.*` | Runtime notice toggles |
| `engine.codemode.{mode, inline_budget}` | `codemode.*` | Code Mode (P24, ADR-0066): `mode` (default `"on"`) is `"on"` (direct tools stay declared, each with a `tools.x(args)` line) or `"only"` (only `codemode` is declared); `inline_budget` (int >= 0, default engine's `3000`) is the engine's inline output budget. Read once at boot |
| `engine.codemode.{enabled, background_after_ms, max_background, breaker_failures, ask}` | Lykos only | `enabled` (bool, default `true`, D5) loads the `codemode` tool at boot; a specialist's `codemode: on\|only\|off` overrides it. `background_after_ms` (int >= 0, default `600000`, D7; `0` keeps scripts in the foreground) moves long scripts to `JobRegistry`; `max_background` (int >= 0, default `4`, D14) caps concurrent background scripts; `breaker_failures` (int >= 1, default `3`, D3/D9) trips the per-session breaker after consecutive script failures; `ask` (bool, default `false`, S8) requires one approval of the whole script before running. Unknown keys, a mode other than `on`/`only`, and numbers below their minimum are refused with the key's path and file. `/codemode` and `lykos config codemode` show each value and the layer that set it; `/codemode on\|off\|only [--project\|--global]` writes the project config (else the global one) and takes effect from the next session |
| `jobs.max_automatic_turns` | Lykos only | int >= 0, default `5` (P24 T319, D13). Maximum consecutive automatic turns started in an interactive session when background jobs (`bash` or `script`) finish while idle; headless runs are not capped by this setting (D15) |

### Upgrading an existing Lykos home (#69)

Before the first session or engine server starts, Lykos copies the legacy host's `auth.json`,
`models-store.json`, `bin/`, and `npm/` into `~/.lykos/`. It imports usable credentials into the Lykos
credential pool and translates supported settings into `config.yaml`. Existing YAML values, provider
pools, and installed packages take precedence. Installed packages still load through the user's
`extensions:` declarations, with any old package installation settings kept in the backup.
Sessions use an existing project model catalog in `.lykos/cache/` first. Providers missing from it
use the user-level catalog.

Lykos renames the entire original directory to `~/.lykos/legacy-host-backup/` after migration succeeds.
Files and settings that cannot be merged remain in that backup. `lykos doctor` reports pending or
completed migration, preserved conflicts, and each legacy project file's destination when there is one.
Doctor lists the project names without opening the files. The one-time migration reads settings only
from the old user directory. The engine uses `config.yaml` during sessions.
