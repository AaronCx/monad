"""Harbor's adapter for monad's native loop.

Harbor (pinned in bench/pyproject.toml) creates this class from the job config
and calls install(), run() and populate_context_post_run() in that order. One
trial is one `monad exec` inside the task container.
"""

import json
import re
import shlex
from pathlib import Path
from typing import Any, override

from pydantic import Field

from harbor.agents.installed.base import (
    BaseInstalledAgent,
    NonZeroAgentExitCodeError,
    with_prompt_template,
)
from harbor.agents.options import InstalledAgentOptions
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

BINARY = "/installed-agent/monad"
INSTRUCTION = "/installed-agent/instruction.txt"
SUMMARY = "monad-summary.json"
TRANSCRIPT = "monad.txt"

PROBE = (
    "if ls /lib/ld-musl-* >/dev/null 2>&1; then libc=musl; else libc=glibc; fi; "
    'echo "monad-probe:$(uname -m):$libc"'
)

# Bun's musl build needs the C++ runtime, which Alpine leaves out. Asked only
# when it is missing, so that an image without network that has it still works.
MUSL_LIBRARIES = (
    "apk info -e libstdc++ libgcc >/dev/null 2>&1 || apk add --no-cache libstdc++ libgcc"
)

# monad stops itself this long before Harbor's agent timeout, so that the run
# ends with a full summary and no model request is left in flight.
MARGIN_SEC = 60

# `monad exec` exit codes. 3 means a limit stopped the loop, which is a normal
# end: the task may still be solved. 2 means monad refused its own arguments.
# 126 and 127 are the shell's: the binary could not be run at all.
EXIT_NORMAL = (0, 3)
EXIT_USAGE = 2
EXIT_CANNOT_START = (126, 127)


class MonadRefusedError(RuntimeError):
    """monad exec rejected its command line, so nothing ran.

    This is a fault in the bench tooling. Its own type keeps it from being
    graded as a run that merely failed the task.
    """


class MonadCannotStartError(RuntimeError):
    """The binary could not be run: exit 126 or 127, and no summary.

    The container lost a library or the binary itself, so the agent never
    worked on the task. Its own type keeps this from becoming a score.
    """


class MonadOptions(InstalledAgentOptions):
    model: str = Field(description="Model name, as the server knows it.")
    endpoint: str = Field(
        description="Base URL of an OpenAI-compatible server, seen from the container."
    )
    context_window: int = Field(gt=0, description="The model's window in tokens.")
    max_output_tokens: int = Field(gt=0, description="Output limit of one request.")
    dist_dir: str = Field(
        description="Host directory with the monad-linux-* binaries of one commit."
    )
    agent_timeout_sec: float = Field(
        gt=0,
        description="The timeout Harbor applies to this trial. Harbor does not tell the agent.",
    )
    max_steps: int | None = Field(default=None, ge=1, le=1000)


def monad_timeout_sec(agent_timeout_sec: float) -> int:
    """The --timeout for a Harbor timeout. Short ones keep at least half."""
    return int(max(agent_timeout_sec - MARGIN_SEC, agent_timeout_sec / 2))


def binary_name(machine: str, libc: str) -> str:
    """The file bench/build.ts writes for a `uname -m` and a libc name."""
    arch = {"x86_64": "x64", "amd64": "x64", "aarch64": "arm64", "arm64": "arm64"}.get(
        machine
    )
    if arch is None:
        raise RuntimeError(f"no monad binary for machine type {machine!r}")
    return f"monad-linux-{arch}{'-musl' if libc == 'musl' else ''}"


def read_probe(output: str) -> tuple[str, str]:
    """Machine type and libc from the output of PROBE.

    Harbor mixes stderr into it, and bash warns at every start in an image that
    asks for a locale it does not have, so the answer is one marked line.
    """
    found = re.search(r"^monad-probe:(\S+):(musl|glibc)\s*$", output, re.MULTILINE)
    if found is None:
        raise RuntimeError(f"the container did not say what machine it is: {output!r}")
    return found[1], found[2]


def providers_file(model: str, context_window: int, max_output_tokens: int) -> str:
    """monad's providers.json, with the limits every other harness is told too.

    The proxy hides which server it is, so monad is told what it would know of a
    llama.cpp: that it goes on from an answer that was begun for the model.
    """
    entry = {
        "contextWindow": context_window,
        "maxOutputTokens": max_output_tokens,
        "continuesAnswers": True,
    }
    return json.dumps({"models": {f"openai-compatible/{model}": entry}})


def read_summary(path: Path) -> tuple[dict[str, Any], str | None]:
    """The summary and why it is unusable, if it is. Never raises."""
    try:
        summary = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}, "missing"
    except (OSError, ValueError):
        return {}, "unreadable"
    return (summary, None) if isinstance(summary, dict) else ({}, "unreadable")


def _count(value: object) -> int | None:
    # bool is an int in Python, and a true/false here would be a monad bug.
    return value if type(value) is int and value >= 0 else None


class MonadAgent(BaseInstalledAgent):
    options_model = MonadOptions
    options: MonadOptions

    _exit_code: int | None = None

    @staticmethod
    @override
    def name() -> str:
        return "monad-native"

    @override
    def get_version_command(self) -> str | None:
        return f"{BINARY} --version"

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        """Copies the binary in. Needs no network and no package manager."""
        probe = await self.exec_as_root(environment, PROBE)
        machine, libc = read_probe(probe.stdout or "")
        source = Path(self.options.dist_dir) / binary_name(machine, libc)
        if not source.is_file():
            raise RuntimeError(f"{source.name} is not built; run bun bench/build.ts")
        if libc == "musl":
            await self.exec_as_root(environment, MUSL_LIBRARIES)
        await environment.upload_file(source, BINARY)
        # Running it here turns a wrong libc into a setup error, not a failed task.
        await self.exec_as_root(environment, f"chmod 755 {BINARY} && {BINARY} --version")

    @override
    @with_prompt_template
    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        # A file, because an argument has a size limit and shows up in `ps`,
        # where a task's own `pkill -f` could match it and kill the agent.
        await self._upload_config_text(
            environment,
            content=instruction,
            remote_path=INSTRUCTION,
            filename="instruction.txt",
        )
        options = self.options
        backend = f"native:openai-compatible/{options.model}@{options.endpoint}"
        providers = providers_file(
            options.model, options.context_window, options.max_output_tokens
        )
        flags = [
            f"--backend {shlex.quote(backend)}",
            "--policy sandbox",
            f"--timeout {monad_timeout_sec(options.agent_timeout_sec)}s",
            f"--summary-file /logs/agent/{SUMMARY}",
        ]
        if options.max_steps is not None:
            flags.append(f"--max-steps {options.max_steps}")
        # environment.exec, not exec_as_agent, and the output goes to a file:
        # Harbor matches the output of a failed command against phrases such as
        # "connection refused" and would blame the network for what the model
        # or a tool printed.
        result = await environment.exec(
            command=(
                # The agent user writes this file itself, because monad refuses
                # a providers.json that another user owns.
                "MONAD_HOME=$(mktemp -d) && export MONAD_HOME && "
                f"(umask 077; printf %s {shlex.quote(providers)} "
                '>"$MONAD_HOME/providers.json") && '
                f"{BINARY} exec {' '.join(flags)} - "
                f"<{INSTRUCTION} >/logs/agent/{TRANSCRIPT} 2>&1"
            ),
            env={"MONAD_SANDBOX": "1"},
        )
        self._exit_code = result.return_code
        if result.return_code == EXIT_USAGE:
            raise MonadRefusedError(
                f"monad exec exited 2 before it ran anything; see agent/{TRANSCRIPT}"
            )
        # monad writes its summary before it does anything else.
        if (
            result.return_code in EXIT_CANNOT_START
            and not (self.logs_dir / SUMMARY).exists()
        ):
            raise MonadCannotStartError(
                f"monad exec could not be run (exit {result.return_code}); see agent/{TRANSCRIPT}"
            )
        if result.return_code not in EXIT_NORMAL:
            raise NonZeroAgentExitCodeError(
                f"monad exec exited {result.return_code}; see agent/{TRANSCRIPT}"
            )

    @override
    def populate_context_post_run(self, context: AgentContext) -> None:
        """Maps the summary file. Harbor calls this after a timeout as well.

        monad rewrites the file after every step, so a killed run still reports
        the steps it finished, with status "running".
        """
        summary, problem = read_summary(self.logs_dir / SUMMARY)
        # Both sides count cached tokens inside the input tokens.
        context.n_input_tokens = _count(summary.get("input_tokens"))
        context.n_cache_tokens = _count(summary.get("cache_tokens"))
        context.n_output_tokens = _count(summary.get("output_tokens"))
        cost = summary.get("cost_usd")
        context.cost_usd = float(cost) if type(cost) in (int, float) else None
        context.metadata = {
            "monad": {
                "exit_code": self._exit_code,
                "summary_problem": problem,
                "status": summary.get("status"),
                "steps": _count(summary.get("steps")),
                "wall_ms": _count(summary.get("wall_ms")),
                "scaffold_tokens": _count(summary.get("scaffold_tokens")),
                "diagnostics": summary.get("diagnostics"),
            }
        }
