# An OS sandbox contains commands where no container runtime answers

Decided on 2027-01-01. Amends [ADR-0048](0048-a-sandbox-for-every-subagent-is-a-feature-and-off-by-default.md), which left a native tier for later.
Until then containment needed Docker or Podman: an image to build, a daemon or a virtual machine, and a container per session.

## The decision

**1. `containment.runtime` gains `sandbox`.** It is Seatbelt on macOS and bubblewrap with a seccomp filter on Linux and
WSL2, the same means Codex and Claude Code use. Containment stays off by default.

**2. `auto` tries it last.** Podman, then Docker, then the sandbox. The container is the stronger boundary, so nobody
who has one gets less than before.

**3. `@anthropic-ai/sandbox-runtime` does the confining, pinned to an exact version.** It builds the profiles and runs
the network proxy. Lykos decides what is allowed: the workspace and a private home are writable, the protected folders
are not, and the read denies of the path rules are hidden. It is loaded only when a session asks for it.

**4. A start proves itself.** The sandbox counts as available only after a command has run in it. Ubuntu 24.04 installs
bubblewrap and then refuses it the namespaces it needs.

**5. It does not count as a container for an untrusted project.** A command in it reads this machine's files and, by
default, reaches the network. A delegated session's own gate command stays withheld and a claim check does not run.

**6. Its processes are this machine's.** A delegated session starts them behind its recorded guard, so they are proven
stopped as uncontained ones are.

## What it rules out

- Native Windows. The library's Windows support needs an administrator install and a separate account. Use Docker or
  Podman, or run Lykos in WSL2.
- Two sandboxed sessions with different `containment.network` values in one process: the library keeps one policy.
- Memory and CPU limits, and images.
