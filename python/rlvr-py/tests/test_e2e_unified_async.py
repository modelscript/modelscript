# SPDX-License-Identifier: AGPL-3.0-or-later
"""End-to-end async integration tests against a live Node `rlvr-serve` daemon."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
import shutil
import sys
import unittest
from typing import Any

_PKG_ROOT = Path(__file__).resolve().parents[1]
if str(_PKG_ROOT) not in sys.path:
    sys.path.insert(0, str(_PKG_ROOT))

from modelscript_rlvr import (  # noqa: E402
    AsyncRlvrClient,
    DaemonManager,
    ModelScriptMultiTurnVerifiersEnv,
    RlvrApiError,
    VerlAgentLoopAdapter,
)

REPO_ROOT = Path(__file__).resolve().parents[3]
CLI_SRC_ENTRY = REPO_ROOT / "apps" / "cli" / "src" / "main.ts"
CLI_DIST_ENTRY = REPO_ROOT / "apps" / "cli" / "dist" / "main.js"
TSX_BIN = REPO_ROOT / "node_modules" / ".bin" / "tsx"
NODE_BIN = shutil.which("node") or "node"

_HAS_DAEMON_BIN = (TSX_BIN.is_file() and CLI_SRC_ENTRY.is_file()) or CLI_DIST_ENTRY.is_file()

_EXPECTED_TOOLS = {
    "read_file",
    "edit_file",
    "apply_patch",
    "check_diagnostics",
    "run_public_sim",
    "submit",
}


@unittest.skipUnless(
    _HAS_DAEMON_BIN,
    f"CLI entry not found at {CLI_SRC_ENTRY} or {CLI_DIST_ENTRY}",
)
class TestUnifiedAsyncE2E(unittest.TestCase):
    daemon: DaemonManager
    base_url: str

    @classmethod
    def _server_cmd(cls) -> list[str]:
        if TSX_BIN.is_file() and CLI_SRC_ENTRY.is_file():
            return [str(TSX_BIN), str(CLI_SRC_ENTRY), "rlvr-serve", "--workers", "1"]
        return [NODE_BIN, str(CLI_DIST_ENTRY), "rlvr-serve", "--workers", "1"]

    @classmethod
    def setUpClass(cls) -> None:
        cls.daemon = DaemonManager(
            command=cls._server_cmd(),
            host="127.0.0.1",
            port=None,  # picks a free ephemeral port via socket bind(0)
            startup_timeout=25.0,
        )
        cls.base_url = cls.daemon.start()

    @classmethod
    def tearDownClass(cls) -> None:
        if getattr(cls, "daemon", None) is not None:
            cls.daemon.close()

    def test_01_get_tools_returns_all_six_openai_schemas(self) -> None:
        async def _run() -> None:
            async with AsyncRlvrClient(base_url=self.base_url, timeout=20.0) as client:
                tools = await client.get_tools("modelscript/modelica-pid-control@1.0.0")
                self.assertEqual(len(tools), 6)
                names: set[str] = set()
                for tool in tools:
                    self.assertEqual(tool.get("type"), "function")
                    fn = tool.get("function")
                    self.assertIsInstance(fn, dict)
                    names.add(str(fn["name"]))
                    self.assertIsInstance(fn.get("parameters"), dict)
                    self.assertTrue(fn.get("description"))
                self.assertEqual(names, _EXPECTED_TOOLS)

                with self.assertRaises(RlvrApiError) as ctx:
                    await client.get_tools("modelscript/does-not-exist@1.0.0")
                self.assertEqual(ctx.exception.status_code, 404)

        asyncio.run(_run())

    def test_02_list_benchmarks_sealed_spice(self) -> None:
        async def _run() -> None:
            async with AsyncRlvrClient(base_url=self.base_url, timeout=20.0) as client:
                all_tasks = await client.list_benchmarks()
                self.assertEqual(len(all_tasks), 250)

                tasks = await client.list_benchmarks(
                    split="sealed_test",
                    dialect="spice",
                    limit=5,
                )
                self.assertEqual(len(tasks), 5)
                for task in tasks:
                    self.assertEqual(task.get("split"), "sealed_test")
                    self.assertEqual(task.get("dialect"), "spice")

        asyncio.run(_run())

    def test_03_episode_read_fork_apply_patch_submit_delete(self) -> None:
        async def _run() -> None:
            async with AsyncRlvrClient(base_url=self.base_url, timeout=20.0) as client:
                ep = await client.create_episode(
                    "modelscript/modelica-pid-control@1.0.0",
                    seed=7,
                    max_steps=8,
                )
                parent_id = str(ep["episode_id"])
                fork_id: str | None = None

                try:
                    # 1. read_file on public Controller.mo succeeds
                    pub_res = await client.step(
                        parent_id,
                        {"type": "read_file", "path": "Controller.mo"},
                    )
                    self.assertTrue(pub_res["observation"]["ok"])
                    self.assertIn("parameter Real kp = 0.25;", pub_res["observation"]["message"])

                    # 2. read_file on hidden HiddenPlant.mo fails without leaking
                    hid_res = await client.step(
                        parent_id,
                        {"type": "read_file", "path": "HiddenPlant.mo"},
                    )
                    self.assertFalse(hid_res["observation"]["ok"])
                    self.assertNotIn("ClosedLoopSystem", hid_res["observation"]["message"])

                    # 3. fork_episode creates an isolated branch
                    fork_res = await client.fork_episode(parent_id)
                    fork_id = str(fork_res["episode_id"])
                    self.assertNotEqual(fork_id, parent_id)
                    self.assertEqual(fork_res.get("parent_episode_id"), parent_id)
                    self.assertTrue(fork_res["observation"]["ok"])

                    # 4. apply_patch on fork modifies Controller.mo
                    patch_res = await client.step(
                        fork_id,
                        {
                            "type": "apply_patch",
                            "path": "Controller.mo",
                            "search": (
                                "  parameter Real kp = 0.25;\n"
                                "  parameter Real ki = 0.0;\n"
                                "  parameter Real kd = 0.0;"
                            ),
                            "replace": (
                                "  parameter Real kp = 4.5;\n"
                                "  parameter Real ki = 5.5;\n"
                                "  parameter Real kd = 1.2;"
                            ),
                        },
                    )
                    self.assertTrue(patch_res["observation"]["ok"])
                    forked_ctrl = patch_res["observation"]["files"]["Controller.mo"]
                    self.assertIn("parameter Real kp = 4.5;", forked_ctrl)

                    # Parent episode remains untouched
                    parent_check = await client.step(
                        parent_id,
                        {"type": "read_file", "path": "Controller.mo"},
                    )
                    self.assertTrue(parent_check["observation"]["ok"])
                    self.assertIn(
                        "parameter Real kp = 0.25;",
                        parent_check["observation"]["message"],
                    )

                    # 5. submit on fork returns real verifier verdict
                    submit_res = await client.step(fork_id, {"type": "submit"})
                    self.assertTrue(submit_res["terminated"])
                    verdict = submit_res["info"]["verdict"]
                    self.assertIsInstance(verdict, dict)
                    self.assertIn("passed", verdict)
                    self.assertIn("reward", verdict)
                    self.assertIn("gateResults", verdict)
                    self.assertTrue(verdict["passed"])
                    self.assertGreater(float(verdict["reward"]), 0.6)
                    self.assertGreaterEqual(len(verdict["gateResults"]), 1)
                finally:
                    # 6. delete_episode cleans up both
                    if fork_id is not None:
                        del_fork = await client.delete_episode(fork_id)
                        self.assertTrue(del_fork.get("deleted"))
                    del_parent = await client.delete_episode(parent_id)
                    self.assertTrue(del_parent.get("deleted"))

                with self.assertRaises(RlvrApiError) as ctx:
                    await client.step(parent_id, {"type": "check_diagnostics"})
                self.assertEqual(ctx.exception.status_code, 404)

        asyncio.run(_run())

    def test_04_verifiers_env_and_verl_agent_loop_multiturn(self) -> None:
        async def _run() -> None:
            async with AsyncRlvrClient(base_url=self.base_url, timeout=25.0) as client:
                # ── Part A: ModelScriptMultiTurnVerifiersEnv ──────────────────
                async with ModelScriptMultiTurnVerifiersEnv(
                    "modelscript/modelica-pid-control@1.0.0",
                    client=client,
                    max_turns=6,
                    process_weight=0.2,
                    terminal_weight=0.8,
                ) as env:
                    async def _verifiers_policy(
                        _msgs: list[dict[str, Any]],
                        tools: list[dict[str, Any]],
                        state: dict[str, Any],
                    ) -> dict[str, Any]:
                        self.assertEqual(len(tools), 6)
                        turn = state["turn"]
                        if turn == 0:
                            return {
                                "role": "assistant",
                                "content": "Inspect Controller.mo first.",
                                "tool_calls": [
                                    {
                                        "id": "call_read",
                                        "type": "function",
                                        "function": {
                                            "name": "read_file",
                                            "arguments": json.dumps({"path": "Controller.mo"}),
                                        },
                                    }
                                ],
                            }
                        if turn == 1:
                            return {
                                "role": "assistant",
                                "content": "Tune PID gains and check diagnostics.",
                                "tool_calls": [
                                    {
                                        "id": "call_patch",
                                        "type": "function",
                                        "function": {
                                            "name": "apply_patch",
                                            "arguments": json.dumps(
                                                {
                                                    "path": "Controller.mo",
                                                    "search": (
                                                        "  parameter Real kp = 0.25;\n"
                                                        "  parameter Real ki = 0.0;\n"
                                                        "  parameter Real kd = 0.0;"
                                                    ),
                                                    "replace": (
                                                        "  parameter Real kp = 4.5;\n"
                                                        "  parameter Real ki = 5.5;\n"
                                                        "  parameter Real kd = 1.2;"
                                                    ),
                                                }
                                            ),
                                        },
                                    },
                                    {
                                        "id": "call_diag",
                                        "type": "function",
                                        "function": {"name": "check_diagnostics", "arguments": "{}"},
                                    },
                                ],
                            }
                        if turn == 2:
                            return {
                                "role": "assistant",
                                "content": "Run public simulation.",
                                "tool_calls": [
                                    {
                                        "id": "call_sim",
                                        "type": "function",
                                        "function": {"name": "run_public_sim", "arguments": "{}"},
                                    }
                                ],
                            }
                        return {
                            "role": "assistant",
                            "content": "Submit tuned controller.",
                            "tool_calls": [
                                {
                                    "id": "call_submit",
                                    "type": "function",
                                    "function": {"name": "submit", "arguments": "{}"},
                                }
                            ],
                        }

                    rollout = await env.rollout(
                        "Tune PidController in Controller.mo",
                        _verifiers_policy,
                        seed=1,
                    )
                    self.assertTrue(rollout["passed"])
                    self.assertGreater(rollout["terminal_reward"], 0.6)
                    self.assertGreater(rollout["reward"], 0.0)
                    self.assertEqual(rollout["turns"], 4)
                    self.assertEqual(len(rollout["state"]["steps"]), 5)

                # ── Part B: VerlAgentLoopAdapter ──────────────────────────────
                async with VerlAgentLoopAdapter(
                    "modelscript/modelica-pid-control@1.0.0",
                    client=client,
                    group_size=2,
                    max_turns=4,
                    max_concurrency=2,
                    advantage_variant="dapo",
                ) as adapter:
                    async def _verl_policy(
                        _msgs: list[dict[str, Any]],
                        _tools: list[dict[str, Any]],
                        state: dict[str, Any],
                    ) -> dict[str, Any]:
                        seed = int(state["seed"])
                        turn = int(state["turn"])
                        # Prompt 0 (seeds 0, 1): seed 0 passes, seed 1 fails -> non-zero variance
                        # Prompt 1 (seeds 2, 3): both fail -> zero variance (DAPO filtered)
                        if turn == 0:
                            if seed == 0:
                                return {
                                    "role": "assistant",
                                    "content": "Patching PID gains",
                                    "tool_calls": [
                                        {
                                            "id": f"patch_{seed}",
                                            "type": "function",
                                            "function": {
                                                "name": "apply_patch",
                                                "arguments": json.dumps(
                                                    {
                                                        "path": "Controller.mo",
                                                        "search": (
                                                            "  parameter Real kp = 0.25;\n"
                                                            "  parameter Real ki = 0.0;\n"
                                                            "  parameter Real kd = 0.0;"
                                                        ),
                                                        "replace": (
                                                            "  parameter Real kp = 4.5;\n"
                                                            "  parameter Real ki = 5.5;\n"
                                                            "  parameter Real kd = 1.2;"
                                                        ),
                                                    }
                                                ),
                                            },
                                        }
                                    ],
                                }
                            return {
                                "role": "assistant",
                                "content": "Writing empty stub",
                                "tool_calls": [
                                    {
                                        "id": f"edit_{seed}",
                                        "type": "function",
                                        "function": {
                                            "name": "edit_file",
                                            "arguments": json.dumps(
                                                {
                                                    "path": "Controller.mo",
                                                    "content": "block PidController\nend PidController;\n",
                                                }
                                            ),
                                        },
                                    }
                                ],
                            }
                        if turn == 1:
                            return {
                                "role": "assistant",
                                "content": "Checking diagnostics",
                                "tool_calls": [
                                    {
                                        "id": f"diag_{seed}",
                                        "type": "function",
                                        "function": {"name": "check_diagnostics", "arguments": "{}"},
                                    }
                                ],
                            }
                        return {
                            "role": "assistant",
                            "content": "Submitting final workspace",
                            "tool_calls": [
                                {
                                    "id": f"sub_{seed}",
                                    "type": "function",
                                    "function": {"name": "submit", "arguments": "{}"},
                                }
                            ],
                        }

                    batch = await adapter.run_group_rollouts(
                        ["Prompt 0: Tune PID", "Prompt 1: Broken baseline"],
                        _verl_policy,
                    )
                    self.assertEqual(len(batch["trajectories"]), 4)
                    self.assertEqual(batch["group_mask"], [True, False])
                    self.assertEqual(batch["kept_group_indices"], [0])
                    self.assertEqual(batch["dropped_group_indices"], [1])
                    self.assertEqual(batch["sample_mask"], [True, True, False, False])

                    # Prompt 0 has opposing non-zero advantages; Prompt 1 has zero advantages
                    self.assertGreater(batch["advantages"][0][0], 0.0)
                    self.assertLess(batch["advantages"][0][1], 0.0)
                    self.assertAlmostEqual(sum(batch["advantages"][0]), 0.0, places=5)
                    self.assertEqual(batch["advantages"][1], [0.0, 0.0])

                    # Verify exact byte-aligned token_ids and loss_mask per message role
                    for traj in batch["trajectories"]:
                        token_ids = traj["token_ids"]
                        loss_mask = traj["loss_mask"]
                        self.assertEqual(len(token_ids), len(loss_mask))
                        self.assertGreater(len(token_ids), 0)

                        cursor = 0
                        saw_tool_obs = False
                        saw_assistant_tc = False
                        for msg in traj["messages"]:
                            role = str(msg["role"]).lower()
                            expected_val = 1 if role == "assistant" else 0
                            content = msg.get("content")
                            if content is not None and content != "":
                                text = content if isinstance(content, str) else json.dumps(content)
                                n_bytes = len(text.encode("utf-8"))
                                span = loss_mask[cursor : cursor + n_bytes]
                                self.assertEqual(span, [expected_val] * n_bytes)
                                cursor += n_bytes
                            tool_calls = msg.get("tool_calls")
                            if tool_calls:
                                tc_bytes = len(json.dumps(tool_calls, sort_keys=True).encode("utf-8"))
                                span = loss_mask[cursor : cursor + tc_bytes]
                                self.assertEqual(span, [expected_val] * tc_bytes)
                                cursor += tc_bytes
                                if role == "assistant":
                                    saw_assistant_tc = True
                            if role == "tool":
                                saw_tool_obs = True

                        self.assertEqual(cursor, len(token_ids))
                        self.assertTrue(saw_tool_obs)
                        self.assertTrue(saw_assistant_tc)

        asyncio.run(_run())


if __name__ == "__main__":
    unittest.main()
