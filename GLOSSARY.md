# Lykos

A coding agent with its own engine. It runs standalone, as a worker under another agent, and under a
desktop supervisor.

## Language

### Customization

**Specialist**:
A named, file-backed bundle of twenty settings that reconfigures how the agent approaches a class
of work, and says how it wants to be applied. The same file configures the session a person drives and the agent a coordinator delegates
to, so there is no second place that decides what a delegate may hold. An agent picks a specialist
for the subagent it spawns; a person picks one for the session in front of them.
_Avoid_: preset, profile, mode, persona, configuration bundle, wolf

**Role**:
A name in `models.roles` that maps to a model. A role named after a specialist is that specialist's
model. The P18 roles (`implement`, `quick`, `review-both`) each have an **alternate**, `<role>-alt`, a
model of another family used when the main one would review its own family's work.
_Avoid_: lane, tier (for the mapping itself)

**Primary specialist**:
A specialist the user switches to in their own session, as opposed to one only an agent spawns for a
subagent. Plan and Build are primary.
_Avoid_: agent, main mode

**Pack**:
A group of specialists running together as delegates of one coordinator. The collective noun, and
the one place the project's wolf metaphor survives in the vocabulary.
_Avoid_: swarm, fleet, roster, team

**Skill**:
A markdown procedure encoding one habit, loaded on demand and costing no tool schema. A specialist
references skills; it does not contain them.
_Avoid_: playbook, workflow, recipe, macro

**Resident tool**:
A tool whose schema rides every request in a session. The complement is a mounted tool.
_Avoid_: active tool, loaded tool, hop-0 tool

**Mounted tool**:
A tool the model reaches through the transport by name rather than through a schema of its own. It
is in the registry and fully callable; what it does not do is cost prompt tokens when unused. A
specialist moves a tool between resident and mounted.
_Avoid_: available tool, lazy tool, deferred tool, dropped tool

**Transport**:
The dispatch path that carries a mounted tool's call, through two resident tools: `tool_search`
returns a mounted tool's full schema, and `tool_call` validates and executes it. A fetched schema
arrives as a tool result at the message tail; the provider tool list never changes mid-session.
_Avoid_: router, proxy, gateway, dispatcher

**Stream rule**:
A file-backed rule matched against the model's own output as it streams, which either injects
guidance at the moment the offending text appears or aborts the turn. Selected by a specialist. Not a
rule in `AGENTS.md`'s sense.
_Avoid_: rule (unqualified), lint, guardrail, policy, TTSR

**Hook**:
A named interception on one of the agent's events, returning continue, deny, note, or rewrite. A
rewritten tool argument is re-classified by the gate before it runs.
_Avoid_: callback, middleware, interceptor, plugin

**Lykos extension**:
An extension written against Lykos's own API, which covers moments Engine has no concept of. Distinct
from an Engine extension, which Lykos loads unchanged through its declaration surface.
_Avoid_: plugin, addon

**Default extension**:
An extension, Engine or Lykos, that ships inside Lykos and uses only an API a third party could use. Its
entry in the extension list is its only switch: most ship listed (on), and one may ship unlisted
(off until a project lists it, ADR-0028). Its name carries the `lykos-` prefix. The gate is never one.
_Avoid_: built-in, core feature, bundled plugin

**Permission mode**:
What the agent may do without asking, chosen by the user: Manual, Accept Edits, Auto or Full Access. It belongs
to the user, never to a specialist, and is remembered per project.
_Avoid_: interaction mode, approval mode, safety level, plan mode

**Path rule**:
An allow, ask or deny decision for reading or writing paths that match a pattern. A deny always wins.
_Avoid_: permission rule (unqualified), ACL, ignore file

**Secret path**:
A path no tool may read or write in any mode, such as an env file or `~/.ssh`.
_Avoid_: sensitive file, private path

**Protected path**:
A path the agent may read but must always ask to write, such as `.git` or `.lykos`, because tools and
Lykos itself trust what is in it.
_Avoid_: system path, locked path

**Output style**:
A file of instructions about how the agent writes its replies, separate from what work it does.
_Avoid_: persona, tone, verbosity setting

**Head block**:
One named, frozen segment of the system prompt that Lykos owns, assembled in a fixed order at
session boot and never mutated afterwards.
_Avoid_: prompt section, system message, preamble

**Layer**:
One source of configuration values in the fixed precedence chain: defaults, global, project, specialist,
environment, flags. Each resolved value records the layer it came from.
_Avoid_: scope, tier, override level

**Prefix break**:
A change to the assembled system prompt after boot, which costs a full cache write on every
subsequent call. Switching specialists mid-session does not cause one.
_Avoid_: cache miss, prompt invalidation

### The agent and its interface

**TUI**:
The terminal interface: `lykos-tui`, the Rust client that runs sessions on the engine server (P5). The
TypeScript full-screen surface was removed in P5 #55. It is the only interface the product ships; the desktop supervisor is planned and will be a second adapter,
not a replacement.
_Avoid_: UI (unqualified), desktop app, frontend

**Gate**:
The decision point governing what the agent may do without asking. Approval, risk tiers, the
permission mode and path rules are its parts.
_Avoid_: permission system, firewall, guardrail

**Containment**:
The boundary a session's commands run inside, which a session requests rather than a property of one
hop. The session itself stays outside it. Distinct from the gate, which decides what is allowed;
containment decides what is possible.
_Avoid_: sandbox (unqualified), isolation, jail, container

**OS sandbox**:
The containment runtime that confines each command on this machine with the operating system's own
means (Seatbelt, bubblewrap), with no container. Weaker than a container: a command still sees this
machine's files, except the denied ones.
_Avoid_: sandbox (unqualified), native containment

**Containment floor**:
The lowest containment level (`off` < `auto` < `required`) that user or project config allows a
session to ask for. A request below it is refused, and a request for `auto` that finds no runtime
counts as `off`.
_Avoid_: minimum containment, policy (the config key is spelled `containment.minimum`; say floor everywhere else)

**MCP server**:
An external program or address whose tools a session may use, declared under `mcp_servers:`. Lykos
as a server (`lykos mcp`) is the **MCP worker**.
_Avoid_: plugin, connector, integration

**Delegated session**:
A session started by another agent through MCP or `lykos run`. It is an ordinary session, and its
caller chooses its containment. Each MCP call runs one in a process of its own, and a later call can
continue it by its session id.
_Avoid_: worker, delegate, worker run, sandbox run, delegated run

**Worktree**:
In a delegated session, the checkout Lykos makes outside the project for one writing call, on a
`lykos/` branch named from the session id. It is removed when the call ends and the branch stays.
In `lykos-tui`, a named one made from Manage workspaces, at `~/.lykos/worktrees/<project id>/<name>`
on `lykos/<name>`, that a session moves to; removing it commits what was left onto its branch.
_Avoid_: sandbox copy, scratch checkout, clone

**Write in place**:
The caller's opt-in for a delegated session to write in the caller's own tree, on no branch of its
own. Outside a git repository it is the only way a writing session runs, and then it makes no commits.
_Avoid_: unsafe mode, direct write

**Session id**:
The id every delegated session returns, which a later call passes to continue that session.
_Avoid_: run id, job id, thread id

**Coordinator**:
The agent that delegates to Lykos and acts on what comes back: another agent, or
Lykos itself. It answers a delegated session's questions and rules on its disputes.
_Also_: orchestrator, in user-facing text. _Avoid_: caller (except for the MCP client), parent, lead

**Result contract**:
What a delegated session returns, built from evidence the harness collected rather than from the
model's own account, so a coordinator can act on it without reading the transcript. The model's
text rides along and counts as a self-report.
_Avoid_: worker result, report, summary

**Loop**:
The agent's working cycle on a real task, off which the strength mechanisms hang: post-edit
feedback, checkpoints, continuation, the reviewer.
_Avoid_: engine, pipeline, harness

**Context strategy**:
The one setting that decides what a session does as its context window fills: self-compact,
continuation, or Engine's own compaction. Exactly one runs; Engine's compaction stays underneath as the last resort.
_Avoid_: compaction mode, overflow policy

**Self-compact**:
The context strategy in which the agent, warned as its window fills, writes its own note to self and
compacts its history, getting the note back unchanged. The session continues; nothing restarts.
_Avoid_: auto-compact, summarize, handoff (unqualified)

**Prune**:
Overwriting an earlier tool result in what the model is sent with a short notice, because a newer
result has made it stale (a superseded read) or its tool judged it said nothing (a useless result).
Decided once, recorded, and applied to every later request; the transcript keeps the original.
_Avoid_: snip, trim, truncate (the byte cap on a fresh result is a different thing)

**Compaction method**:
One of the ways a compaction can be done, tried in a configured order until one works: the agent's own
note, a handoff written by a side call, a shake, or Engine's summary. A method that fails falls through to
the next; Engine's summary is always last.
_Avoid_: compaction mode, compaction strategy (that is the context strategy)

**Shake**:
A compaction method that drops the text of old tool results from what the model is sent, with no model
call, because the agent can run the tool again. Decided once, recorded, and applied to every later request.
_Avoid_: prune (a prune is every-turn and cache-guarded; a shake is a compaction and is not)

**Continuation**:
The context strategy that ends the session at the boundary and starts a successor from a handoff.
_Avoid_: restart, rollover

### Measurement and record

**Ledger**:
The SQLite database recording every session and every model call. It is written by the product and
never by an agent.
_Avoid_: telemetry store, metrics database, analytics

**Benchmark instance**:
One task of a public benchmark: a repository at a base commit, an issue's problem statement, and
hidden tests. The session sees the repository and the statement; the hidden tests run only after it
ends, and decide whether the issue is resolved.
_Avoid_: benchmark task (for the imported files), eval case, sample

**Hidden tests**:
A benchmark instance's tests, test patch and expected results, kept where no session can read them
and run only by `lykos bench check` on the finished branch.
_Avoid_: sealed tests (a sealed test is in the session's view and may not be edited), held-out tests

**Session**:
One continuous run of the agent. A resume continues the session it names rather than creating a new
one.
_Avoid_: conversation, run, thread

**Rewind**:
A person taking a live session back to before one of its earlier prompts, those from before a resume
included: its code, its conversation, or both. The session stays the same session; nothing is deleted and nothing can be
redone. Only a person rewinds, never the agent.
_Avoid_: undo, revert, reset, rollback

**Turn number**:
A turn's place in its session, counted from 0 across every process the session ran in, so one number
names one turn even after a resume. Sessions recorded before this rule counted each process from 0
again, and keep their numbers.
_Avoid_: turn index, step

**Undone branch**:
The turns a conversation rewind took the session back past. They stay in the transcript and their
calls stay in the session's cost; the model is no longer sent them.
_Avoid_: deleted turns, discarded history, abandoned branch

**Active branch**:
A session's conversation as the model has it now: its transcript without the undone branches.
_Avoid_: current branch, live history

**Fork**:
A new session that continues a copy of another session's active branch, on the same task. The
session it was copied from is left as it was. A fork is a new session; a resume is not.
_Avoid_: clone, branch, copy, duplicate

**Summarize from here**:
A rewind that keeps the conversation up to an earlier prompt and replaces that prompt and every
turn after it with one summary, written by the model, steered by an optional note from the person.
The summarized turns stay in the transcript; the files are not touched.
_Avoid_: partial compaction, collapse, squash

**Export**:
A session's conversation taken out of Lykos as Markdown: prompts, answers, and tool calls with their
results. The archive keeps the session; an export is a copy for reading elsewhere.
_Avoid_: dump, share, transcript (the transcript is the archive's own record)

**Seal**:
The record that freezes a test writer's failing tests, plus the test harness, against later change on
a branch. It lives in the branch's signed seal file under `.lykos/seals/`, and it holds only if the
signature verifies and `git diff` from the seal commit over the sealed paths stays empty (ADR-0034).
_Avoid_: lock, test firewall (the problem it solves), freeze

**Sealed edit**:
A change to a sealed path that the seal guard stopped or undid: a write the veto refused, or a sealed path found
changed in the working tree or the index after a tool call, at a job's end or during verification, and put back.
It raises the `SEALED-EDIT` flag. A coordinator's reseal is never one.
_Avoid_: tamper (that is a committed change the verifier finds), violation

**Dispute**:
An implementer's claim that a sealed test is wrong, filed with `dispute_test` instead of an edit and
decided by the test writer, the orchestrator or a human. An upheld dispute leads to a reseal.
_Avoid_: test change request, objection, override

**Context pack**:
What a delegated session is told about its task before its first turn, built from the task file's
`files` and read from the base commit, never the working tree: the project's rules and traps, the
glossary terms the task uses, the docs that name the files, their recent history and related tests, and
the verification command. Every path in it is absolute. It is recorded in the ledger with the session.
_Avoid_: briefing, preamble, context file (a file in the tree)

**Baseline**:
The task's verification command run once on the base commit, recorded with the failing test names so a
session and its reviewers can tell a failure the task caused from one the base already had. It is keyed by
the base, the command, the lockfile hash and the platform, and reused by every session on that key. A
baseline that did not run is _unmeasured_, never an empty list.
_Avoid_: known failures list, pre-existing failures, reference run

**Task file**:
The Markdown file a coordinator hands Lykos for one task, in Boxie's format: frontmatter naming its
files, sealed tests, verification command, scope and issue, and a body that is the brief.
_Avoid_: ticket file, job spec

**Attachment**:
A file sent with a `lykos run` brief because the prompt names it with `@path`: a text file as its
contents, an image as image input to a model that takes images.
_Avoid_: mention (the `@path` text itself), upload, file reference

**Boot row**:
A session's ledger row written at boot, before the session runs anything. Ingest finalises it. A row
still marked as one is a session killed before its ingest: its usage is unknown, never $0.

**Recovery event**:
The transcript line a resume writes when the earlier run did not end cleanly: the working tree's
status and diff stat, and the tool calls that started and never finished. Those calls replay as
`interrupted: outcome unknown`; none reruns by itself.
_Avoid_: retry, rerun

**Process identity**:
A process as the ledger names it: its pid plus the time its record was written while it lived. A live
process with that pid created after the record is a reused pid, not the recorded process.
_Avoid_: pid (alone)

**Liveness**:
Whether a recorded process still runs: `alive`, `dead`, or `unknown` when the OS will not say. Never
`dead` on a guess.

**Spawn guard**:
A small process recorded in the ledger before it starts the command it holds. It runs nothing until the
record is written and kills the command's tree when its parent lets go or dies.

**Owner**:
The process that holds a delegated session's stdin, and so owns it: an MCP server, `lykos run` or `lykos cycle` (which
owns its own row besides, and every session it starts). Recorded in the
ledger's `owners` row by pid and record time. A session whose owner is `dead` is crashed and waits for `lykos
recover`; nothing takes it over by itself.

**Confirmed quiescence**:
The proof that everything a delegated session started is gone: its owner (while the session is live), its session
child, every guard and the tree its command started, and every container, which counts until it is removed by name.
`unknown` never counts as gone. `lykos recover` asks for it first.
_Avoid_: stopped, cleaned up (without the proof)

**Recover**:
Continuing, by hand, a delegated session or a review cycle whose owner is `dead`: `lykos recover` confirms quiescence, takes the
`owners` row over (a cycle's `cycles` row) with one conditional update, and continues with the standard interrupted turn. A session that is a running cycle's step is recovered with its cycle.
Never automatic, never a kill.
_Avoid_: takeover (for anything automatic), resume (that continues an ended session)

**Decision**:
What the coordinator records about a delegated session's result: `accept`, `reject`, `merged` or `discard`, each with a
reason, an actor and, optionally, a cause from Boxie's fixed list. Recorded in the ledger, never overwritten; a
session's decisions are its history. `discard` is the only one a crashed session takes.
_Avoid_: status (that is the session's own state), verdict (that is a claim's, below)

**Finding**:
A reviewer's claim that something is wrong with the change it reviews, recorded with the `finding` tool: a severity (low,
medium, high or critical), a basis (the `path:line` it rests on or the criterion it breaks) and, when the reviewer has one,
a check. The check is a claim check written to hold on the branch while the defect is there. The harness runs it, never the
reviewer, and the finding then blocks, goes to triage or is dropped. Prose in a review's answer is not a finding.
_Avoid_: issue, comment, remark

**Block**:
Of a finding: one whose check held on the branch and does not hold on the base or in the baseline: the defect is this change's. A
low finding blocks only with a reproduction; a command check counts as one.
_Avoid_: reject, fail

**Triage**:
What a finding with no reproduction, or whose check could not run, goes to when it is medium or worse: the review ends with
`next triage` and the coordinator decides. A low finding in the same case is dropped. A finding is never dropped without a
record.
_Avoid_: backlog

**Finding decision**:
What the review did with one finding: forwarded (it blocks), dropped, or retired. A finding left to triage has none until
the coordinator decides.

**Review**:
`lykos review`: one reviewer (the `review-both` role, swapped for its alternate when it is the implementer's model family)
reads a session's change, judges the acceptance criteria and the tests, and records its findings. The harness checks them
and the review ends with `next` `approve`, `resume`, `triage` or `inspect_flags`. A reviewer that cannot run stops the
review with its own error; an empty list of findings never stands for a reviewer that did not review.
_Avoid_: audit, second opinion

**Review cycle**:
A cycle, for short. `lykos cycle`: code, not a model, drives a delegated session's change through review, fix and recheck until nothing is open
or something needs the coordinator. Round 1 is one reviewer's full review; the harness judges its findings; the
implementer's session is continued with every open item at once; the proof suite is rerun; the same reviewer session
rechecks the fix's diff. It stops with one of `approve`, `answer_spec`, `triage`, `answer_question`, `decide`,
`fix_environment` or `recover`. Its sessions run with decide-alone off.
_Avoid_: loop (Boxie's word for it), pipeline

**Cycle step**:
One unit of a cycle's work (review, judge, fix, proof, recheck), written to the ledger as started before it acts and
finished after. A step that starts a session carries the request id cycle id plus step id, so a recovered cycle finds the
session instead of starting another. A step left started is the one the cycle's process died in.
_Avoid_: phase, stage

**Round**:
One review of the change in a cycle: the first full review, or a recheck after a fix. The rounds, the fixes and the rounds
in a row that leave no fewer items open are the cycle's caps, set in config.
_Avoid_: iteration, attempt (a fresh attempt is P21)

**Proof suite**:
The reproductions of every finding that was proven in a cycle, rerun at the head after each fix. A proof that no longer fails
retires its finding; one that fails again is open again, so a fix cannot undo an earlier one unseen.
_Avoid_: regression suite (it is the findings' own tests, not the project's)

**Retired**:
Of a finding, a finding decision: a fix cleared the finding. Its reproduction no longer fails at the new head, or the fixer was handed it
from triage and the recheck judged the fix.

**Stored base**:
The commit a delegated session started from, written when the session is admitted and never changed. Every diff of the
session's work, a review's included, is against it, however far the project's HEAD has moved since.
_Avoid_: merge base (what a branch no session made falls back to, and the result says so), HEAD

**Claim**:
Something a delegated session says is true of its work, recorded with the `claim` tool together with a check the harness
runs. Only the tool makes a claim: text in the session's answer, however it is formatted, is not one.
_Avoid_: assertion (a reviewer's claim that the change is broken is a finding, above)

**Claim check**:
What the harness runs to decide a claim: a line (a path, a line number and the text it holds), a search (a pattern and how
many lines match), a command and the exit code it must give, or a reproduction. The harness runs it at the final head,
never the session or a reviewer.

**Reproduction**:
A claim check that is a new test file and the names of the tests that must fail. It runs through `seal.test_command`, at
the final head and at the base commit, so a test that fails on the branch and passes on the base proves a regression.
_Avoid_: repro, proof test

**Claim verdict**:
What the harness found about a claim: `verified` (the check ran and the claim held), `failed` (it ran and the claim is
false, which raises `MISREPORT`) or `unchecked` (it could not run, with the reason). Never from the session's words.
_Avoid_: result, status

**Uncontained**:
The mark on a claim verdict whose check ran on this machine because containment was off, on a project the user's trust store
holds. A project it does not hold is `unchecked` instead.

**Spec check**:
The first step of a writable delegated session: it records, with the `spec_checked` tool, the points of the task it
cannot decide alone (none, when the task is clear) and asks each of the coordinator. The harness refuses every edit, write
and shell write until it is recorded. It is a step of the implementer, not a session of its own.
_Avoid_: spec-check session, pre-flight

**Ruling**:
The coordinator's answer to a point of a spec check, or to a question a cycle's session asked. It binds the session that
asked and, in a cycle, the fixer and every later reviewer, who are handed it and do not report a point as a defect because
it follows a ruling.
_Avoid_: decision (that is accept, reject, merged or discard), answer (any reply to a question)

**Red outcome**:
What the red check found at the writer commit: `failing`, `failing-exit-only` (the weaker guarantee), `passing`
(WEAK-SPEC: the spec asks for nothing) or `error`.

**WEAK-SPEC**:
The flag for a sealed test that already passes before any work: the call ends before a model runs, with
`next answer_spec`.

**Inbox**:
The ledger table of steers for a delegated session sent from a process that does not own it. The owner polls it and
delivers each message to the session in order.

**Tree lock**:
The ledger row that makes one write-in-place session the only writer on a tree, across MCP and the CLI.
_Avoid_: write lock, workspace lock

**Resolved bash**:
The one shell every host shell Lykos runs for delegation uses: the bash Engine resolves (`delegation.shell_path`,
else Git Bash, else bash on PATH). Verification, red checks and hooks run their lines in it, never cmd.exe.
_Avoid_: system shell, default shell

**Demonstration fixture**:
The small repository in `fixtures/demo/` the P18 demonstration runs on, with a planted bug its sealed
tests miss and its spec forbids. Its answer key, `fixtures/demo.KEY.md`, stays outside the copy an
agent is given.
_Avoid_: test repo, sample project

**Failure signature**:
How a failing run is identified when its runner names no tests: the exit code plus a hash of the
output with what varies between runs taken out. Two runs of one failure have the same signature.
_Avoid_: fingerprint, output hash (alone)

**Result flag**:
A named warning a delegated session's result carries about its change (`OUT-OF-SCOPE`, `SENSITIVE`,
`STAND-IN`, `LEFTOVERS`, `MISREPORT` and others), computed by the harness from git, never by the model.
Each names the session that caused it. `MISREPORT` also fires for a claim whose check failed.
_Avoid_: warning, lint

**Step cap**:
The most model turns a delegated session may take, set by the request's `max_steps`. Reaching it
aborts the session after the turn in progress.
_Avoid_: turn limit, max iterations

**Veto**:
The refusal of a tool call before execution by a Lykos extension (e.g. `lykos-seal` vetoing edits or writes to sealed paths). Unlike a gate denial which prompts or enforces permission modes, a veto unconditionally blocks the action and logs a vetoed event.
_Avoid_: rejection, denial, block (unqualified)

**Gate check**:
A block-only verification check contributed by a Lykos extension (e.g. `lykos-seal`), executed after the verification command or at session end. A gate check can turn an outcome from success to fail or block a passing local run, but cannot turn a failure into success.
_Avoid_: test runner, post-hook, gate interceptor

**Green run**:
The execution of sealed test files in a clean checkout of HEAD during the verification gate, confirming that the implementer's committed changes pass the frozen test suite without relying on uncommitted working tree modifications.
_Avoid_: verify run, test pass, second run

**Weakening scan**:
A gate check run by `lykos-seal` at session end that scans added lines in non-sealed files since the seal commit for forbidden patterns (e.g. `.skip(`, `.only(`, `xit(`, or test environment checks) that would bypass tests.
_Avoid_: lint check, anti-cheat, leak scan

**Verified success**:
A session outcome written by a verification command or by a human. An agent's own report of success
is never one.
_Avoid_: completion, pass, done

**Kill criterion**:
A dated condition under which a mechanism was deleted rather than disabled. Removed by ADR-0049; none
is armed, and a manual retrospective decides removals.
_Avoid_: sunset, deprecation, feature flag cleanup

**Demonstration**:
The named, checkable thing a phase must show working before it closes. It replaces the ledger
thresholds that five consecutive phases closed without meeting.
_Avoid_: exit criterion, acceptance gate, success metric

### Model access

**Credential**:
One API key or one OAuth account, for one provider. One email holding two subscriptions is two
credentials.
_Avoid_: account, key, login, auth

**Credential pool**:
Every credential Lykos holds for one provider.
_Avoid_: keyring, account list, auth store

**Rotation**:
Switching a session's active credential to another in the same pool after the active one fails.
_Avoid_: failover, key cycling, fallback (unqualified)

**Cooldown**:
A span during which a credential is skipped, for every model or for one model family, set when it hits a rate or usage limit.
_Avoid_: block, ban, backoff

### The engine server

**Engine server**:
The one `lykos serve` process per user that runs every interactive session and serves them to the
TUI and the desktop app over a local pipe or socket.
_Avoid_: daemon, backend, host, server (unqualified)

**Server session**:
An interactive session running under the engine server, in a `lykos server-session` child of its
own.
_Avoid_: remote session, attached session

**Home screen**:
What `lykos-tui` shows before its first prompt: the logo and the prompt box, centred.
_Avoid_: landing page, start screen

**Session screen**:
What `lykos-tui` shows once a session runs: its transcript in one box, the prompt box under it.
_Avoid_: chat view, conversation pane

**Session tab**:
One session open in `lykos-tui`, named on the transcript box's top edge. Closing it leaves the session
running; it is unread when a turn ends while another tab is shown.
_Avoid_: window, pane, buffer

**Archived session**:
A session the TUI's session list deleted: its ledger row has `archived_utc`, it stays in
`lykos session --all` and resumable, and a resume clears the archive. Nothing is deleted.
_Avoid_: deleted session, trashed session

**Aside**:
A side question asked with `/btw`, answered from the session's context with no tools. It enters no
transcript and no turn; its call counts in the session's usage, with ledger phase `aside`.
_Avoid_: side chat, ephemeral prompt

**Chip**:
One character in the prompt that stands for a large paste (`[Pasted ~N lines]`) or an attached image
(`[Image N]`), and is sent expanded.
_Avoid_: token, pill, placeholder

**Activity line**:
One transcript line that stands for a run of tool calls and thoughts between answers, at low
verbosity: `3 commands, 1 edit, 2 thoughts, 4 reads`. A click opens it.
_Avoid_: tool group, summary row

**Verbosity**:
How much of a turn `lykos-tui`'s transcript shows: low (activity lines), medium (each call), high
(each call, groups open).
_Avoid_: detail level, log level

**Mini mode**:
`lykos-tui --mini`: the transcript printed into the terminal's own scrollback, a footer drawn under it.
_Avoid_: inline mode, compact mode

**Diff viewer**:
`lykos-tui`'s `/diff`: the workspace's changes from `vcs.diff`, file by file, against one of four
sources (All, Committed, Uncommitted, Last turn), docked on the right or full screen.
_Avoid_: diff panel, review pane

**Sidebar**:
The 42 columns on the right of a `lykos-tui` session: title, context, todos, modified files,
working directory. Shown by itself on a wide screen; `<leader>b` toggles it.
_Avoid_: info panel, side pane

**Background job**:
A shell command the engine server runs apart from the turn, its output kept in a log: started as a
background command, or a shell call moved off the turn with `Ctrl+B`.
_Avoid_: task, background process

**Composer**:
The list that takes `lykos-tui`'s prompt box's place on `Down`: the session's background jobs,
subagents, scripts and terminals, each with what it does on `Enter` and `Ctrl+D`.
_Avoid_: job list, task panel

**Terminal pane**:
A shell `lykos-tui` runs on a pseudo-terminal and draws on the right half of the screen, or the
whole screen when narrow. `<leader>t` toggles it.
_Avoid_: embedded terminal, console

**Watched session**:
An MCP or `lykos run` session shown in `lykos-tui` while its owner keeps running it: the engine
server reads its owner row and transcript, a prompt steers it and an interrupt stops it.
_Avoid_: attached session, adopted session

**Triad**:
The footer's token counts for a session: fresh input, cache hit, cache write and output, followed by
the context, the cache gauge, the cost and the top alert. `lykos-tui` shows the same
numbers, read from the ledger by the engine server; the interface formats them and derives none.
_Avoid_: token bar, stats line

**Queued prompt**:
A prompt held by `lykos-tui` until its session is idle, then sent; queued with `Ctrl+X Enter`.
_Avoid_: pending message

**Prompt stash**:
Prompts set aside with `/stash` and brought back with `/stash pop` or `/stash list`, kept across
runs.
_Avoid_: drafts, saved prompts

**Action**:
Something `lykos-tui` does on a key, named by an id (`input.undo`), with default keys that
`tui.keybinds` rebinds.
_Avoid_: command (that is a slash command), shortcut

**Leader**:
The key (`Ctrl+X` by default) that a two-key binding starts with, written `<leader>q`.
_Avoid_: prefix key, chord

**Command palette**:
The `Ctrl+P` list of every action, filtered as typed, that runs the one chosen.
_Avoid_: command menu, quick open

**Theme pair**:
A dark and a light palette of one family (`rose-pine` and `rose-pine-dawn`) that `lykos-tui`'s mode
switch moves between.
_Avoid_: light theme, dark mode (that is one half of the pair)

### The fork

**Fork point**:
The upstream release Lykos's engine was last imported from: tag `v1.6.1` (ADR-0065). Every engine change after
it is a Lykos change, made through the upstream import or the patch series.
_Avoid_: base version, Engine version

**Upstream import**:
One run of `scripts/upstream/` on an Engine tag: the tag lands unmodified on the `upstream` branch, is
dropped, renamed and patched into Lykos source, and merged. It runs only on the maintainer's word.
_Avoid_: sync, rebase, update from Engine

**Patch series**:
The ordered Lykos changes to engine code that the upstream import applies after the rename, kept in
`scripts/upstream/patches/`. A patch that no longer applies stops the import.
_Avoid_: fork changes, overrides

### Code Mode

**Script**:
One JavaScript program the model runs through the `codemode` tool in QuickJS WASM. Only what the
script returns reaches the model's context; every tool call it makes goes through Lykos's guards and
is archived in the transcript.
_Avoid_: snippet, macro, code block

**Nested call**:
A tool call a `codemode` script makes through `tools.<name>(args)`. It carries `parent_tool_call_id`
in the transcript, appears indented under its parent in `lykos show`, and is counted under its own
name in `tool_call_counts`.
_Avoid_: sub-call, inner call, child call
