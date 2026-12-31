# A headless session tests its work once before it finishes

Decided on 2027-01-01, when the maintainer asked for the changes a benchmark run needs. **Extends**
[ADR-0055](0055-a-delegated-session-gets-a-lean-head.md): the check is a message at the end, and the head stays as it was.

## The decision

**1. The session is asked once.** When a headless session has given its answer and its background jobs are done, it gets
one more message: the task in full, and the request to list each requirement, run something that would fail if the
requirement were not met, and fix what fails. The answer it then gives is the session's answer.

**2. Only a session that changed something is asked.** An edit that landed, a command that does more than read, or a git
tree that differs from the start. A read-only session, one that gave up on a question and one that was stopped are not.

**3. A person's session and a subagent are not asked.** A person reads the answer and replies. A subagent's caller checks
its work, and the caller is asked for the whole.

**4. It is on by default, with one switch.** `gate.finish_check: false`, or `LYKOS_FINISH_CHECK=off` for one run.

**5. The check proves nothing.** What the session says after it is still its own report. The outcome comes from the
verification command or a person, as before.

**6. It is built in.** An extension cannot hold a session open after its last answer, so
[ADR-0035](0035-core-for-primitives-and-boundaries-extensions-for-policy.md)'s test for core is met: it works only from a
built-in position.

## What it rules out

- A second round. A check that asks until the session finds nothing has no end.
- A check that asks for an opinion ("is this correct?"). It asks for a test.
- A fast finish: a run that changed something takes at least one more model call. What that costs and gains is unmeasured.
