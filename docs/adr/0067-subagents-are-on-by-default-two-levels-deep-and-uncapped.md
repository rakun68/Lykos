# Subagents are on by default, two levels deep, with no cap

Decided by the maintainer on 2026-12-30. **Amends ADR-0060** (the default of `delegation.max_sessions`),
which is not published here, and [ADR-0066](0066-code-mode-loads-the-engine-runtime-under-lykos-guards.md) decision 4.

## The decision

**1. On by default.** Every session can start subagents. `--no-subagents`, `tools_remove: [agent]` and
`delegation.subagent_depth: 0` switch them off. A session given an exact tool list that leaves `agent` out has none.

**2. Two levels.** `delegation.subagent_depth` counts the levels under a session, default 2: a subagent may start its
own, and those may not. `agent` called at the limit answers with the limit's name. The level is kept across a resume.

**3. No cap.** `mcp.max_sessions` and `delegation.max_sessions` limit nothing unless they are set. What still bounds a
tree is its budget: `budget.per_run_usd` counts the calls of every level against the session at its root. It counts known
prices only, so nothing bounds a tree on a model without one
([ADR-0068](0068-a-subagent-that-fails-is-an-error-and-a-stopped-script-goes-on.md) decision 5).

**4. A set cap never hangs.** A subagent over the cap waits its turn, first come first served. When every running
subagent waits for one of its own, no turn can come, so the first of those is refused and says why.

**5. Read-only stays read-only.** A read-only session may start subagents of read-only specialists only.

## Why

A coordinator that hands out a hunt or a migration needs its workers to split their part without asking for a flag,
and a cap of four makes a fan-out of sixteen run in turns. Two levels allow a lead and its workers. Whether deeper
trees help is unmeasured; one line of config allows them.
