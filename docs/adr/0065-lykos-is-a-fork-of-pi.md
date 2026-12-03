# Lykos is a fork of Pi

Decided by the maintainer in the P23 grill of 2026-11-26 (Q1–Q14), spec #60. **Supersedes
[ADR-0027](0027-pis-agent-directory-is-generated-under-lykos.md).** The fork point is Pi
(`earendil-works/pi`) tag `v1.6.1`, commit `ef4a1cfcca62b77ad3558337ff3e1c7f6beeadfe`, 2026-11-25, MIT,
Copyright (c) 2025 Mario Zechner.

## The decisions

**1. Lykos is a fork of Pi, and says so once.** Pi's engine packages become Lykos source. `LICENSE-PI`
carries Pi's MIT notice, and one line of `README.md` says Lykos is a fork of Pi `v1.6.1`. Nothing else
names Pi: code, paths, environment variables, package names, settings and docs are Lykos's own.

**2. Upstream is tracked, and imported only on the maintainer's word (Q11, Q14).** An `upstream` branch
receives each imported Pi tag unmodified. A script in `scripts/upstream/` drops, renames and patches it,
and the result merges into Lykos. Nothing runs the script on a schedule or on a release: Lykos may sit
several Pi releases behind. No pull request is sent to Pi.

**3. Pi's layout, Lykos's names (Q1, Q2).** The fork keeps Pi's `packages/` layout as npm workspaces
named `@lykos/*`, so an import merges cleanly. The rename is mechanical and idempotent. No
`@earendil-works/*` dependency remains.

**4. Dropped on every import (Q6).** Self-update, the installer, the share viewer, Pi's CLI `main`, and
every `pi.dev` endpoint. No Lykos code calls a Pi server.

**5. The TUI library and interactive mode stay, unloaded (Q6b).** Removing them would mean Lykos-only
edits to about 40 core files and a conflict on most imports, and would change the extension API. A
small Lykos **patch series** makes their imports lazy instead.

**6. Pi community extensions keep working (Q5).** One module, `compat/pi-extensions.ts`, reads the `"pi"`
package manifest key beside `"lykos"` and keeps the `@earendil-works/pi-*` and `@mariozechner/pi-*`
import aliases. These are the only Pi strings left in code.

**7. One home per level (Q3, Q4, Q8).** The engine's project files live in `.lykos/` and its user files
in `~/.lykos/`. `~/.lykos/pi-host/` migrates there automatically, and `lykos doctor` reports what moved
and any leftover `.pi/`. Doctor lists the project's entry names without opening or changing its
files or `~/.pi/`. The migration renames the entire original host directory as a backup. The
`.pi/**` gate and commit guards stay, protecting a Pi install beside Lykos (Q7).

**8. `config.yaml` is the only settings file (Q13).** It feeds the engine through a custom settings
storage. The one-time import reads the old host's `settings.json`. The engine uses `config.yaml`
during sessions and leaves legacy settings files untouched.

**9. Overlaps are decided by measurement (Q14).** Where the engine and Lykos both have a feature, both
run on the same tasks and the stronger one runs. Until a measurement decides, Lykos's own runs. Engine
built-ins with no Lykos counterpart stay off. Nothing is deleted.

**10. Order and tests (Q9).** Lykos moves to Pi `1.6.1` on npm before the fork is imported, so an
upgrade break never mixes with a rename break. Pi's tests come with the fork and run as
`npm run test:engine`; both suites pass before an import lands.

## Overlap decisions (#68)

On 2026-11-28 the paired tool discovery fixture ran the implementations at `a3356e0` against the
same 26 mounted tool schemas with the same queries and a limit of one. The engine version runs in an
SDK session with those tools deferred and resets active tools between queries. The Lykos version
returns the first full schema from its mounted catalog. Reproduce with
`npx tsx --test --test-timeout=60000 lykos/tools/tool-search.test.ts`.

| Query | Expected | Lykos | Engine |
| --- | --- | --- | --- |
| `find` | `find` | `find` | `find` |
| `steer_subagent` | `steer_subagent` | `steer_subagent` | `steer_subagent` |
| search for files by glob pattern | `find` | `find` | `find` |
| list directory contents alphabetically | `ls` | `ls` | `ls` |
| rename a symbol across files | `lsp` | `lsp` | `lsp` |
| check repository for vulnerabilities | `security_scan` | `github` | `github` |
| retrieve stored memories | `recall` | `get_subagent_result` | `retain` |
| label the latest checkpoint | `checkpoint` | `rewind` | `checkpoint` |
| label the current checkpoint before changing the working tree | `checkpoint` | `checkpoint` | `checkpoint` |
| `xyzzynotatoolnameqqq` | no match | no match | no match |

The engine selects the expected result in 8 of 10 queries. Lykos selects it in 7 of 10. End-to-end
task success remains unmeasured. The rank fixture exercises neither a model choosing and calling a
tool nor a full session’s cache behavior. Engine discovery changes the advertised tool set, whereas
Lykos discovery returns a schema and dispatches through the existing `tool_call` gate with a frozen
tool set. Keep the Lykos path until a paired session comparison covers task success, gate behavior,
and the cost of changing declarations.

| Candidate | Evidence and decision |
| --- | --- |
| Compaction | Unmeasured. A scripted summary cannot prove that either strategy preserves facts a model needs to finish the same long task. Keep `context_strategy: self-compact` with engine compaction available as the existing fallback. |
| Transient-provider retries | Unmeasured as an overlap. Lykos observes the engine retry and can switch to a configured model when that retry is exhausted. Keep the shared engine retry under `retry.*` and the separate `models.fallback` policy. |
| Tool-call recovery | Unmeasured as an overlap. The engine closes unmatched tool calls when adapting a transcript for the provider. Lykos recovers an interrupted session from its durable tool records, labels unknown outcomes, and leaves those actions for the model or operator to resolve. Keep both at their respective boundaries. |
| Script execution (`codemode` and `eval`) | Loaded from config ([ADR-0066](0066-code-mode-loads-the-engine-runtime-under-lykos-guards.md)). `eval` stays separate for standalone computation; `codemode` loads through Lykos's own extension wrapper (`engine.codemode.enabled`) under Lykos's gate, seal, specialist guard, breaker, and job registry rather than `builtin:codemode`. |
| Local inference (`llama.cpp` and configured local providers) | Unmeasured. Engine supplies a built-in provider for the local runtime. Lykos connects to separately configured endpoints. Keep the configured provider and leave `llama.cpp` unloaded. |
| MCP client | No general model-facing Lykos counterpart to compare. Leave the engine extension unloaded. |
| Idle cache warming | No Lykos warming implementation. Keep the warm veto while the effect on cost and latency is unmeasured. |
| Anthropic message threads | No Lykos message-threads implementation. Keep existing provider behavior. Cache and cost effects remain unmeasured and require requests against a thread-capable endpoint. |

The Lykos session omits the engine's built-in extension factories and configures the loader with
`noExtensions: true` to disable ordinary discovery. `lykos/session/engine-builtins-off.test.ts` boots
that configuration through the real SDK, checks the registered tools and their origin, and tests
the warm veto. Both search implementations remain available in source.

## Why

ADR-0027 kept Pi as a dependency for its extension community and moved Pi's user state under
`~/.lykos/pi-host/`. That left Lykos reading a project's `.pi/` through Pi's loader, running an engine it
could not change, and translating at a boundary whose adapters were a large share of its config code.
The maintainer wants Lykos to own its runtime and to run beside an installed Pi without either touching
the other.

**Rejected: rename the config folder through Pi's own `piConfig` and `PI_PACKAGE_DIR`.** It removes `.pi`
without forking, but leaves every other Pi name and the dependency in place.

**Rejected: a hard fork with no upstream.** Lykos would maintain every provider and model update alone.
Pi shipped 25 releases between `0.84.3` and `1.6.1`.

## Consequences

`AGENTS.md` rules 2, 3, 7 and 8 and the line "Not a fork of Pi" change in this repository and in the
maintainers' folder. The rule that other projects' source never enters this repository gains one
exception: the fork, under `LICENSE-PI`.

Every Pi import changes Lykos's code only through the script and the patch series. A patch that no
longer applies stops the import and is fixed by hand.
