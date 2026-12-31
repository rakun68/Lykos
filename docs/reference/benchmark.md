# Lykos — Benchmark reference

**Companion to:** `docs/reference/telemetry.md`
**Status:** Living reference specification for running Lykos under the Harbor benchmark harness.

A benchmark task runs only when a person asks for it. Nothing here starts one.

## 1. Run Lykos as a Harbor agent

The adapter is [bench/harbor/lykos_harbor.py](../../bench/harbor/lykos_harbor.py), written against Harbor 0.32. Its test
runs it with a stand-in for Harbor and a scripted model, and CI also installs the archive on Linux. It has not run under
Harbor itself yet.

1. Pack this checkout. The archive holds the build, and its version names the commit (`.dirty` when it was not committed):

   ```sh
   node bench/harbor/pack.mjs
   ```

2. Put the model's key in the environment. Lykos reads it there, and no file holds it:

   ```sh
   export LYKOS_BENCH_API_KEY=...
   ```

3. Run the dataset:

   ```sh
   PYTHONPATH=bench/harbor harbor run -d <dataset> -a lykos_harbor:Lykos -m <provider>/<model> \
     --ak endpoint=<url> --ak context_window=<tokens>
   ```

The container calls the endpoint itself, so `localhost` on your machine does not work there. The container also needs the
npm registry and, on glibc images, nvm's download of Node 24. The adapter's `populate_context_post_run` runs
`node dist/cli.js` on your machine, so keep the build that made the archive.

## 2. Settings

| Option (`--ak`) | Default | Meaning |
| --- | --- | --- |
| `endpoint` | required | The model endpoint's base URL, as the container reaches it |
| `context_window` | required | What the model reads at most, from its provider's documentation. Lykos takes 128,000 for a model that declares none, compacts at that size and cuts the reply limit to fit it |
| `api` | `openai-completions` | The endpoint's protocol |
| `key_env` | `LYKOS_BENCH_API_KEY` | The variable that holds the key |
| `max_output_tokens` | `131072` | What one reply may use, reasoning included |
| `reasoning_effort` | `max` | The thinking effort |
| `disable_web_search` | `true` | Withholds `web_search`, `web_fetch` and `github`, from subagents too |
| `subagents` | `true` | Whether Lykos may start subagents |
| `finish_check` | `true` | `gate.finish_check` ([cli-and-config.md](cli-and-config.md) §3.1b) |
| `package` | `bench/harbor/out/lykos-bench.tar.gz` | The archive |

The container's config differs from Lykos's defaults only where a trial has no person in it:

- The session runs in the task's folder, in full-access mode. The container is the boundary.
- Subagents run on the model under test, and spend caps warn instead of stopping.
- The verification gate, the spec check, `ask_coordinator` and `give_up` are off: nobody answers during a trial.
- The declared cache extension is not installed, and stderr says so.

Lykos's state goes to the trial's logs folder. The task's folder holds a link to it, `.lykos`, while the session runs. A
trial killed by its time limit leaves the link behind.

## 3. What a run reports

`lykos bench report [<session>] --out <dir> [--ledger <path>]` reads one finished run from a ledger. The adapter runs it
after each trial.

- **`trajectory.json`**: the conversation in ATIF v1.8, each subagent's inside its caller's.
- **`report.json`**: tokens, cost, the same per model, and `network`.

Input tokens include cached ones. Cost is `null` when no call had a known price, and `unpriced_calls` says how many had
none. `ended: false` means the run was killed.

## 4. Lookups

Withholding the web tools does not stop `curl`. `network` lists every call that asked something of the network, or that
holds a URL:

| `kind` | Meaning |
| --- | --- |
| `web_tool` | A call to `web_search`, `web_fetch` or `github`. With `state: "error"` it was refused or failed |
| `lookup` | A command that reaches a host other than this machine or a package registry |
| `packages` | A package install, or a download from a package registry |
| `mention` | A URL in a file or a command that starts no known client |

The list is for a person to read. A `lookup` can be part of the task, and a program the session wrote can reach the
network without appearing here. To block the network outright, use the harness's own network policy.
