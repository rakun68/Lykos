# A subagent that fails is an error, and a stopped script goes on

Decided on 2026-12-30, when the maintainer asked for every gap found against other agents' subagents to be closed.
**Extends [ADR-0066](0066-code-mode-loads-the-engine-runtime-under-lykos-guards.md)** (scripts) and
[ADR-0067](0067-subagents-are-on-by-default-two-levels-deep-and-uncapped.md) (subagents).

## The decision

**1. A failure is an error, never an answer.** An `agent` call that is refused, blocked, stopped or fails is an error
result, and throws inside a script. Before, it came back as text, and a script that did not check took the refusal for
the answer.

**2. An answer can have a shape.** With `schema`, the answer must be JSON that matches it. A wrong one goes back to the
same subagent, twice by default, and then the call fails. A script gets the value, not text.

**3. A script run by `lykos_script` keeps a journal.** Run again after its process died or it was stopped, a finished
subagent answers from the journal, one that was cut off goes on in its own session, and one that failed starts anew. An answer that does not fit its schema
counts as failed. One that cannot go on yet, because it still runs or no slot is free, is an error and is not started twice.
Calls are matched by their arguments and order. Other tool calls run again: their effects are in the tree, not in
the journal.

**4. A subagent's edit is held by its caller's spec check.** Until the caller has recorded `spec_checked`, a specialist
that can change files is not started.

**5. A cap that cannot hold says so.** The spend caps count known prices only. The first subagent on a model without one
gets a warning on stderr, once per model of a tree. Lykos does not guess a price, and does not refuse the run.

## What it rules out

- A script that uses `Promise.all` stops at the first refused agent. `Promise.allSettled` keeps the rest.
- A price taken from a gateway model's name: the name is not an endpoint, and a guessed figure would falsify the ledger.
