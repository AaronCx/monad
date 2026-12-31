"""Tests for the Harbor adapter. They need Harbor, so `bun test` does not run them:

    cd bench && uv run --frozen python -m unittest discover -s test
"""

import json
import platform
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from harbor.agents.installed.base import NonZeroAgentExitCodeError
from harbor.models.agent.context import AgentContext

from harbor_monad.agent import (
    MUSL_LIBRARIES,
    PROBE,
    MonadAgent,
    MonadCannotStartError,
    MonadRefusedError,
    binary_name,
    monad_timeout_sec,
    read_probe,
)


class FakeEnvironment:
    """Records what the adapter does and answers with canned results."""

    default_user = None

    def __init__(
        self, probe: str = "monad-probe:x86_64:glibc\n", exit_code: int = 0
    ):
        self.probe = probe
        self.exit_code = exit_code
        self.commands: list[str] = []
        self.envs: list[dict[str, str] | None] = []
        self.uploads: dict[str, str] = {}

    async def exec(self, command, env=None, **_):
        self.commands.append(command)
        self.envs.append(env)
        if "uname -m" in command:
            return SimpleNamespace(return_code=0, stdout=self.probe, stderr=None)
        code = self.exit_code if "monad exec" in command else 0
        return SimpleNamespace(return_code=code, stdout="", stderr=None)

    async def upload_file(self, source_path, target_path):
        self.uploads[target_path] = Path(source_path).read_text()


class AdapterTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.logs = Path(temp.name) / "agent"
        self.logs.mkdir()
        self.dist = Path(temp.name) / "dist"
        self.dist.mkdir()

    def agent(self, **options) -> MonadAgent:
        return MonadAgent(
            logs_dir=self.logs,
            **{
                "model": "org/model:9b",
                "endpoint": "http://host.docker.internal:8081/t/x/v1",
                "context_window": 32768,
                "max_output_tokens": 8192,
                "dist_dir": str(self.dist),
                "agent_timeout_sec": 900,
                "version": "abc",
                **options,
            },
        )

    def populate(self, agent: MonadAgent) -> AgentContext:
        context = AgentContext()
        self.assertTrue(context.is_empty())
        agent.populate_context_post_run(context)
        return context

    def write_summary(self, text: str) -> None:
        (self.logs / "monad-summary.json").write_text(text)

    def test_binary_name(self):
        self.assertEqual(binary_name("x86_64", "glibc"), "monad-linux-x64")
        self.assertEqual(binary_name("x86_64", "musl"), "monad-linux-x64-musl")
        self.assertEqual(binary_name("aarch64", "glibc"), "monad-linux-arm64")
        with self.assertRaisesRegex(RuntimeError, "riscv64"):
            binary_name("riscv64", "glibc")

    def test_timeout_leaves_a_margin(self):
        self.assertEqual(monad_timeout_sec(900), 840)
        self.assertEqual(monad_timeout_sec(120), 60)
        # A margin of 60 s would leave nothing here.
        self.assertEqual(monad_timeout_sec(20), 10)

    def test_unknown_option_is_an_error(self):
        with self.assertRaisesRegex(ValueError, "Unknown option 'temprature'"):
            self.agent(temprature=1)

    async def test_install_uploads_the_matching_binary(self):
        (self.dist / "monad-linux-arm64-musl").write_text("arm64 musl")
        environment = FakeEnvironment(probe="monad-probe:aarch64:musl\n")
        await self.agent().install(environment)
        self.assertEqual(environment.uploads, {"/installed-agent/monad": "arm64 musl"})
        self.assertIn("/installed-agent/monad --version", environment.commands[-1])
        # On musl the C++ runtime comes first, before the version check runs it.
        self.assertTrue(environment.commands[1].endswith(f"; {MUSL_LIBRARIES}"))

    async def test_install_adds_nothing_on_glibc(self):
        (self.dist / "monad-linux-x64").write_text("x64")
        environment = FakeEnvironment()
        await self.agent().install(environment)
        self.assertFalse(any("apk" in command for command in environment.commands))

    async def test_install_reads_past_what_the_shell_prints(self):
        (self.dist / "monad-linux-x64").write_text("x64")
        warning = (
            "bash: warning: setlocale: LC_ALL: cannot change locale (en_US.UTF-8)\n"
        )
        environment = FakeEnvironment(
            probe=f"{warning}monad-probe:x86_64:glibc\r\n{warning}"
        )
        await self.agent().install(environment)
        self.assertEqual(environment.uploads, {"/installed-agent/monad": "x64"})
        with self.assertRaisesRegex(RuntimeError, "cannot change locale"):
            await self.agent().install(FakeEnvironment(probe=warning))

    def test_the_probe_is_one_line_in_a_real_shell(self):
        output = subprocess.run(
            ["sh", "-c", PROBE], capture_output=True, text=True, check=True
        ).stdout
        self.assertEqual(read_probe(output)[0], platform.machine())

    async def test_install_names_a_missing_binary(self):
        with self.assertRaisesRegex(RuntimeError, "monad-linux-x64 is not built"):
            await self.agent().install(FakeEnvironment())

    async def test_run_command(self):
        environment = FakeEnvironment()
        await self.agent(max_steps=40).run("do $(it)\n", environment, AgentContext())
        self.assertEqual(
            environment.uploads, {"/installed-agent/instruction.txt": "do $(it)\n"}
        )
        command = environment.commands[-1]
        # The instruction stays out of argv, and the output out of Harbor's
        # error matching.
        self.assertNotIn("do $(it)", command)
        self.assertTrue(
            command.endswith(
                "- </installed-agent/instruction.txt >/logs/agent/monad.txt 2>&1"
            )
        )
        for part in (
            "--backend native:openai-compatible/org/model:9b@http://host.docker.internal:8081/t/x/v1 ",
            "--policy sandbox ",
            "--timeout 840s ",
            "--summary-file /logs/agent/monad-summary.json ",
            "--max-steps 40 ",
            '"openai-compatible/org/model:9b": {"contextWindow": 32768, "maxOutputTokens": 8192, "continuesAnswers": true}',
        ):
            self.assertIn(part, command)
        self.assertEqual(environment.envs[-1], {"MONAD_SANDBOX": "1"})

    async def test_a_limit_is_a_normal_end(self):
        agent = self.agent()
        await agent.run("x", FakeEnvironment(exit_code=3), AgentContext())
        self.assertEqual(self.populate(agent).metadata["monad"]["exit_code"], 3)

    async def test_failures_raise_without_transcript_text(self):
        with self.assertRaises(NonZeroAgentExitCodeError) as raised:
            await self.agent().run("x", FakeEnvironment(exit_code=1), AgentContext())
        # The exact class: a subclass would be a guess at the cause.
        self.assertIs(type(raised.exception), NonZeroAgentExitCodeError)
        with self.assertRaises(MonadRefusedError):
            await self.agent().run("x", FakeEnvironment(exit_code=2), AgentContext())

    async def test_a_binary_that_cannot_run_is_not_the_agents_failure(self):
        for code in (126, 127):
            with self.subTest(code=code):
                with self.assertRaises(MonadCannotStartError):
                    await self.agent().run(
                        "x", FakeEnvironment(exit_code=code), AgentContext()
                    )
        # With a summary, monad ran, and 127 is its own exit code.
        self.write_summary('{"status": "error"}')
        with self.assertRaises(NonZeroAgentExitCodeError) as raised:
            await self.agent().run("x", FakeEnvironment(exit_code=127), AgentContext())
        self.assertIs(type(raised.exception), NonZeroAgentExitCodeError)

    def test_summary_mapping(self):
        self.write_summary(
            json.dumps(
                {
                    "status": "end_turn",
                    "steps": 12,
                    "input_tokens": 48210,
                    "output_tokens": 3120,
                    "cache_tokens": 40960,
                    "cost_usd": None,
                    "wall_ms": 183422,
                    "scaffold_tokens": 1187,
                    "diagnostics": {"textToolCalls": 1},
                }
            )
        )
        context = self.populate(self.agent())
        self.assertEqual(context.n_input_tokens, 48210)
        self.assertEqual(context.n_cache_tokens, 40960)
        self.assertEqual(context.n_output_tokens, 3120)
        self.assertIsNone(context.cost_usd)
        self.assertEqual(
            context.metadata["monad"],
            {
                "exit_code": None,
                "summary_problem": None,
                "status": "end_turn",
                "steps": 12,
                "wall_ms": 183422,
                "scaffold_tokens": 1187,
                "diagnostics": {"textToolCalls": 1},
            },
        )

    def test_unusable_summaries_give_null_not_zero(self):
        cases = {
            None: "missing",
            "": "unreadable",
            '{"status":"running","inp': "unreadable",
            "[1]": "unreadable",
        }
        for text, problem in cases.items():
            with self.subTest(text=text):
                if text is not None:
                    self.write_summary(text)
                context = self.populate(self.agent())
                self.assertIsNone(context.n_input_tokens)
                self.assertIsNone(context.n_output_tokens)
                self.assertEqual(context.metadata["monad"]["summary_problem"], problem)

    def test_a_count_that_is_not_a_count_is_null(self):
        self.write_summary('{"input_tokens": "12", "output_tokens": -1, "steps": true}')
        context = self.populate(self.agent())
        self.assertIsNone(context.n_input_tokens)
        self.assertIsNone(context.n_output_tokens)
        self.assertIsNone(context.metadata["monad"]["steps"])


if __name__ == "__main__":
    unittest.main()
