"""Runs Lykos as an agent of the Harbor benchmark harness (docs/reference/benchmark.md).

    node bench/harbor/pack.mjs
    export LYKOS_BENCH_API_KEY=...
    PYTHONPATH=bench/harbor harbor run -d <dataset> -a lykos_harbor:Lykos -m <provider>/<model> \\
        --ak endpoint=<url> --ak context_window=<tokens>

The model's key is read from the environment and is written to no file. Written against Harbor 0.32.
"""

import json
import shlex
import subprocess
from pathlib import Path
from typing import Any, override

from harbor.agents.capabilities import AgentCapabilities
from harbor.agents.installed.base import BaseInstalledAgent, with_prompt_template
from harbor.agents.installed.node_install import nvm_node_install_snippet
from harbor.agents.options import InstalledAgentOptions
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext, ModelUsage
from pydantic import Field

REPO = Path(__file__).resolve().parents[2]
PACKAGE = REPO / "bench" / "harbor" / "out" / "lykos-bench.tar.gz"
NODE_MAJOR = 24
# ~/.nvm is absent on musl images, where Node comes from the system's packages.
LOAD_NODE = "[ -f ~/.nvm/nvm.sh ] && . ~/.nvm/nvm.sh; "
LYKOS = "node ~/.lykos-agent/dist/cli.js"
# The same names as BENCH_WEB_TOOLS in lykos/bench/swe-live.ts.
WEB_TOOLS = ["web_search", "web_fetch", "github"]
# Nobody answers a question during a trial.
COORDINATOR_TOOLS = ["ask_coordinator", "give_up"]


class LykosOptions(InstalledAgentOptions):
    # Not `base_url`: Harbor keeps that name for agents whose providers it knows.
    endpoint: str = Field(description="The model endpoint's base URL, as the container reaches it.")
    # Required: Lykos takes 128,000 for an undeclared model, compacts at that size and cuts the reply limit to fit it.
    context_window: int = Field(description="What the model reads at most, from its provider's documentation.")
    api: str = Field(default="openai-completions", description="The endpoint's protocol: a provider's `api` in Lykos's config.")
    key_env: str = Field(default="LYKOS_BENCH_API_KEY", description="The environment variable on this machine that holds the key.")
    max_output_tokens: int = Field(default=131_072, description="What one reply may use, reasoning included.")
    reasoning_effort: str | None = Field(default="max", description="off, minimal, low, medium, high, xhigh or max.")
    disable_web_search: bool = Field(default=True, description="Withhold web_search, web_fetch and github.")
    subagents: bool = Field(default=True, description="Whether Lykos may start subagents.")
    finish_check: bool = Field(default=True, description="Lykos's gate.finish_check.")
    package: str = Field(default=str(PACKAGE), description="The archive bench/harbor/pack.mjs wrote.")


def lykos_config(options: LykosOptions, model_name: str) -> dict[str, Any]:
    """The user config of the container. Only what a fair, unattended trial needs differs from Lykos's defaults."""
    provider, _, model_id = model_name.partition("/")
    if not provider or not model_id:
        raise ValueError(f"-m must be <provider>/<model>, got {model_name!r}")
    model = {"id": model_id, "maxTokens": options.max_output_tokens, "contextWindow": options.context_window}
    return {
        "providers": {
            provider: {
                "auth": "api_key",
                "api": options.api,
                "baseUrl": options.endpoint,
                "source": f"${options.key_env}",
                "models": [model],
            }
        },
        # Subagents and compaction run on the model under test.
        "models": {"default": model_name, "delegate": "parent"},
        # The trial's time limit is the only one.
        "budget": {"on_exceed": "warn"},
        # The gate runs after the session and tells the model nothing: here it would only spend the trial's time.
        "gate": {"enabled": False, "finish_check": options.finish_check},
        # The check asks a coordinator to rule on what the task leaves open.
        "delegation": {"spec_check": False},
        "tools_remove": COORDINATOR_TOOLS + (WEB_TOOLS if options.disable_web_search else []),
    }


class Lykos(BaseInstalledAgent):
    capabilities = AgentCapabilities(atif=True, reasoning_effort=True, native_web_tools=True)
    options_model = LykosOptions
    options: LykosOptions

    @staticmethod
    @override
    def name() -> str:
        return "lykos"

    @override
    def get_version_command(self) -> str | None:
        return f"{LOAD_NODE}{LYKOS} --version"

    @property
    def _home(self) -> str:
        """Lykos's user folder."""
        return (self.environment_logs_dir / "lykos").as_posix()

    @property
    def _state(self) -> str:
        """The project's `.lykos` goes beside the logs, so Harbor copies the ledger and the transcripts out."""
        return (self.environment_logs_dir / "lykos-project").as_posix()

    @property
    def _env(self) -> dict[str, str]:
        key = self._get_env(self.options.key_env)
        if not key:
            raise ValueError(f"{self.options.key_env} is not set: it must hold the model endpoint's key")
        return {self.options.key_env: key, "LYKOS_HOME_DIR": self._home}

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        package = Path(self.options.package)
        if not package.is_file():
            raise FileNotFoundError(f"{package} is missing: run `node bench/harbor/pack.mjs` first")
        await self.ensure_system_dependencies(environment, ("ca_certificates", "curl", "bash", "git", "tar"))
        remote = "/tmp/lykos-bench.tar.gz"
        await environment.upload_file(package, remote)
        node = nvm_node_install_snippet(NODE_MAJOR)
        await self.exec_as_agent(
            environment,
            command=(
                "set -euo pipefail; "
                "if [ -f /etc/alpine-release ] || ldd --version 2>&1 | grep -qi musl; then node --version; "
                f"else {node}; fi && "
                f"mkdir -p ~/.lykos-agent && tar -xzf {remote} -C ~/.lykos-agent && "
                # No install scripts: the SQLite binary ships in its package, and npm 10 would compile it anew.
                "cd ~/.lykos-agent && npm ci --omit=dev --ignore-scripts --no-audit --no-fund && node dist/cli.js --version"
            ),
        )

    @override
    async def configure(self, environment: BaseEnvironment) -> None:
        await self._write_config(environment)

    @override
    async def _refresh_web_tool_config(self, environment: BaseEnvironment) -> None:
        await self._write_config(environment)

    async def _write_config(self, environment: BaseEnvironment) -> None:
        config = lykos_config(self.options, self.model_name or "")
        await self.exec_as_agent(environment, command=f"mkdir -p {shlex.quote(self._home)} {shlex.quote(self._state)}")
        # JSON is YAML.
        await self._upload_config_text(
            environment, content=json.dumps(config, indent=2), remote_path=f"{self._home}/config.yaml", filename="config.yaml"
        )

    @with_prompt_template
    @override
    async def run(self, instruction: str, environment: BaseEnvironment, context: AgentContext) -> None:
        # The task goes through stdin: Linux caps one argument at 128 KiB.
        task = "/tmp/lykos-task.md"
        await self._upload_config_text(environment, content=instruction, remote_path=task, filename="task.md")
        flags = ["--in-place", "--mode", "full-access", "--trust-workspace", "--events", "--model", self.model_name or ""]
        if self.options.reasoning_effort:
            flags += ["--effort", self.options.reasoning_effort]
        if not self.options.subagents:
            flags.append("--no-subagents")
        logs = self.environment_logs_dir.as_posix()
        await self.exec_as_agent(
            environment,
            command=(
                # A link, so the task's folder keeps nothing of Lykos's for a grader to trip on.
                f"ln -s {shlex.quote(self._state)} .lykos; "
                f"{LOAD_NODE}{LYKOS} run {shlex.join(flags)} - <{task} "
                f">{shlex.quote(logs + '/lykos.jsonl')} 2>{shlex.quote(logs + '/lykos.stderr.txt')}; "
                f"code=$?; [ -L .lykos ] && rm .lykos; "
                f"[ $code -eq 0 ] || tail -c 2000 {shlex.quote(logs + '/lykos.jsonl')} {shlex.quote(logs + '/lykos.stderr.txt')}; exit $code"
            ),
            env=self._env,
        )

    @override
    def populate_context_post_run(self, context: AgentContext) -> None:
        """Runs on this machine once the logs are copied out, after a time limit too."""
        ledger = self.logs_dir / "lykos-project" / "ledger.db"
        if not ledger.is_file():
            self.logger.error("lykos: no ledger at %s, so the trial's tokens are unknown", ledger)
            return
        command = ["node", str(REPO / "dist" / "cli.js"), "bench", "report", "--ledger", str(ledger), "--out", str(self.logs_dir)]
        try:
            subprocess.run(command, check=True, capture_output=True, text=True, encoding="utf-8", timeout=180)
            report = json.loads((self.logs_dir / "report.json").read_text(encoding="utf-8"))
        except (OSError, subprocess.SubprocessError, ValueError) as error:
            self.logger.error("lykos: bench report failed: %s %s", error, getattr(error, "stderr", ""))
            return
        total = report["total"]
        context.n_input_tokens = total["input_tokens"]
        context.n_cache_tokens = total["cached_tokens"]
        context.n_output_tokens = total["output_tokens"]
        context.cost_usd = total["cost_usd"]
        context.model_usage = {
            name: ModelUsage(
                n_input_tokens=usage["input_tokens"],
                n_cache_tokens=usage["cached_tokens"],
                n_output_tokens=usage["output_tokens"],
                cost_usd=usage["cost_usd"],
            )
            for name, usage in report["models"].items()
        }
        found = [entry["kind"] for entry in report["network"]]
        context.metadata = {
            "ended": report["ended"],
            "subagents": report["subagents"],
            "unpriced_calls": total["unpriced_calls"],
            "network": {kind: found.count(kind) for kind in sorted(set(found))},
        }
